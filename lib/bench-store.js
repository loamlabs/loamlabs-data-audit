// My Component Bench: the two thin clients for the NEW Supabase project (auth + PostgREST). Plain fetch, the fetch function is passed in so tests use a fake.
// Items are read and written with the PERSON'S OWN token, so row-level security is the real wall. The service key is used only to create the profile row,
// read the plan, and delete everything for "delete all my data".
const enc = encodeURIComponent;

function createSupabase({ url, anonKey, serviceKey, fetchImpl = globalThis.fetch }) {
  if (!url || !anonKey) throw new Error('bench supabase not configured');
  const base = String(url).replace(/\/+$/, '');
  const hdr = (jwt, extra = {}) => ({ apikey: anonKey, Authorization: 'Bearer ' + (jwt || anonKey), 'Content-Type': 'application/json', ...extra });
  const svc = (extra = {}) => { if (!serviceKey) throw new Error('bench service key not configured'); return { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json', ...extra }; };
  async function call(path, init, okStatuses = [200, 201, 204]) {
    const r = await fetchImpl(base + path, init);
    if (!okStatuses.includes(r.status)) { const e = new Error('supabase ' + r.status); e.status = r.status; throw e; }
    return r;
  }
  const json = async (r) => { const t = await r.text(); return t ? JSON.parse(t) : null; };

  const auth = {
    async sendLink(email, redirectTo) {
      await call('/auth/v1/otp?redirect_to=' + enc(redirectTo), { method: 'POST', headers: hdr(null), body: JSON.stringify({ email, create_user: true }) });
    },
    async refresh(refreshToken) {
      const r = await fetchImpl(base + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: hdr(null), body: JSON.stringify({ refresh_token: refreshToken }) });
      if (r.status === 400 || r.status === 401) return null;       // a bad or used refresh token
      if (r.status !== 200) { const e = new Error('supabase ' + r.status); e.status = r.status; throw e; }
      const j = await json(r);
      return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresIn: j.expires_in };
    },
    async getUser(jwt) {
      const r = await fetchImpl(base + '/auth/v1/user', { headers: hdr(jwt) });
      if (r.status === 401 || r.status === 403) return null;
      if (r.status !== 200) { const e = new Error('supabase ' + r.status); e.status = r.status; throw e; }
      const j = await json(r);
      return j && j.id ? { id: j.id, email: j.email || null } : null;
    },
    async deleteUser(userId) { await call('/auth/v1/admin/users/' + enc(userId), { method: 'DELETE', headers: svc() }); },
  };

  const items = '/rest/v1/bench_items';
  const live = (userId) => 'user_id=eq.' + enc(userId) + '&deleted_at=is.null';
  const store = {
    async ensurePlan(userId) {
      await call('/rest/v1/bench_profiles?on_conflict=user_id', { method: 'POST', headers: svc({ Prefer: 'resolution=ignore-duplicates,return=minimal' }), body: JSON.stringify({ user_id: userId }) });
      const rows = await json(await call('/rest/v1/bench_profiles?select=plan&user_id=eq.' + enc(userId), { headers: svc() }));
      return rows && rows[0] ? rows[0].plan : null;
    },
    // Bench Plus grants (service role only), keyed by lower-case email. Each row's until is the end AFTER that grant, so the latest end is the max.
    async latestUntil(emailLower) {
      const rows = await json(await call('/rest/v1/bench_entitlements?select=until&email_lower=eq.' + enc(emailLower) + '&order=until.desc&limit=1', { headers: svc() }));
      return rows && rows[0] ? rows[0].until : null;
    },
    async findGrantByOrder(orderRef) {
      const rows = await json(await call('/rest/v1/bench_entitlements?select=*&order_ref=eq.' + enc(orderRef) + '&limit=1', { headers: svc() }));
      return rows && rows[0] || null;
    },
    // Returns the new row, or null when that order_ref already exists (the unique index decides, so a repeated webhook adds nothing).
    async insertGrant(row) {
      const rows = await json(await call('/rest/v1/bench_entitlements?on_conflict=order_ref', { method: 'POST', headers: svc({ Prefer: 'resolution=ignore-duplicates,return=representation' }), body: JSON.stringify(row) }));
      return rows && rows[0] || null;
    },
    // Admin read (service role): saved builds of accounts whose plan is 'unlimited' ONLY. No user id comes from the caller.
    async listAdminBuilds({ limit, before }) {
      const profs = await json(await call('/rest/v1/bench_profiles?select=user_id&plan=eq.unlimited&limit=20', { headers: svc() }));
      const ids = (profs || []).map((p) => p.user_id); if (!ids.length) return [];
      const rows = await json(await call(items + '?select=id,created_at,data&deleted_at=is.null&kind=eq.spoke_result&user_id=in.(' + ids.map(enc).join(',') + ')' + (before ? '&created_at=lt.' + enc(before) : '') + '&order=created_at.desc&limit=' + limit, { headers: svc() }));
      return rows || [];
    },
    async countLive(jwt, userId, kinds) {
      const r = await call(items + '?select=id&' + live(userId) + '&kind=in.(' + kinds.map(enc).join(',') + ')', { headers: hdr(jwt, { Prefer: 'count=exact', Range: '0-0' }) }, [200, 206]);
      const m = String(r.headers.get('content-range') || '').match(/\/(\d+)$/);
      return m ? Number(m[1]) : 0;
    },
    async findLive(jwt, userId, kind, ref) {
      const rows = await json(await call(items + '?select=*&' + live(userId) + '&kind=eq.' + enc(kind) + '&ref=eq.' + enc(ref) + '&limit=1', { headers: hdr(jwt) }));
      return rows && rows[0] || null;
    },
    async insert(jwt, row) {
      const rows = await json(await call(items, { method: 'POST', headers: hdr(jwt, { Prefer: 'return=representation' }), body: JSON.stringify(row) }));
      return rows[0];
    },
    async list(jwt, userId, { kind, limit, before }) {
      const rows = await json(await call(items + '?select=*&' + live(userId) + (kind ? '&kind=eq.' + enc(kind) : '') + (before ? '&created_at=lt.' + enc(before) : '') + '&order=created_at.desc&limit=' + limit, { headers: hdr(jwt) }));
      return rows || [];
    },
    async updateNote(jwt, userId, id, note, nowIso) {
      const rows = await json(await call(items + '?id=eq.' + enc(id) + '&' + live(userId), { method: 'PATCH', headers: hdr(jwt, { Prefer: 'return=representation' }), body: JSON.stringify({ note, updated_at: nowIso }) }));
      return rows && rows[0] || null;
    },
    async softDelete(jwt, userId, id, nowIso) {
      const rows = await json(await call(items + '?id=eq.' + enc(id) + '&' + live(userId), { method: 'PATCH', headers: hdr(jwt, { Prefer: 'return=representation' }), body: JSON.stringify({ deleted_at: nowIso, updated_at: nowIso }) }));
      return !!(rows && rows[0]);
    },
    async retireOldest(jwt, userId, kinds, nowIso) {
      const rows = await json(await call(items + '?select=id&' + live(userId) + '&kind=in.(' + kinds.map(enc).join(',') + ')&order=created_at.asc&limit=1', { headers: hdr(jwt) }));
      if (!rows || !rows[0]) return false;
      return this.softDelete(jwt, userId, rows[0].id, nowIso);
    },
    async exportAll(jwt, userId, { after, limit = 800 } = {}) {
      return (await json(await call(items + '?select=*&user_id=eq.' + enc(userId) + (after ? '&created_at=gt.' + enc(after) : '') + '&order=created_at.asc&limit=' + limit, { headers: hdr(jwt) }))) || [];
    },
    // Hard delete: every item row, the profile row, then the sign-in account itself. Returns the number of item rows removed.
    async deleteEverything(userId) {
      const removed = await json(await call(items + '?user_id=eq.' + enc(userId) + '&select=id', { method: 'DELETE', headers: svc({ Prefer: 'return=representation' }) }));
      await call('/rest/v1/bench_profiles?user_id=eq.' + enc(userId), { method: 'DELETE', headers: svc() });
      await auth.deleteUser(userId);
      return removed ? removed.length : 0;
    },
  };
  return { auth, store };
}

module.exports = { createSupabase };
