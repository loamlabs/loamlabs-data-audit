// Test fakes for the bench: an in-memory Supabase (auth + items) that behaves like the real one where it matters (each person sees only their own rows), and a fake Redis.
const crypto = require('crypto');
function fakeRedis({ broken = false } = {}) {
  const store = new Map();
  return { store, async incr(k) { if (broken) throw new Error('redis down'); const n = (store.get(k) || 0) + 1; store.set(k, n); return n; }, async expire() { return 1; } };
}
function fakeSupabase() {
  const sent = []; const users = new Map(); const tokens = new Map(); const rows = []; const plans = new Map(); const deletedUsers = []; const grants = [];
  const addUser = (email) => { const id = crypto.randomUUID(); users.set(id, { id, email }); const t = 'tok_' + id.replace(/-/g, '') + 'xxxxxxxxxxxx'; tokens.set(t, id); return { id, email, token: t }; };
  const auth = {
    async sendLink(email, redirectTo) { sent.push({ email, redirectTo }); },
    async refresh(rt) { if (rt === 'good-refresh') return { accessToken: 'new-access-token-0000000000', refreshToken: 'new-refresh', expiresIn: 3600 }; return null; },
    async getUser(jwt) { const id = tokens.get(jwt); return id && users.has(id) ? { id, email: users.get(id).email } : null; },
    async deleteUser(id) { deletedUsers.push(id); users.delete(id); },
  };
  const mine = (userId) => rows.filter((r) => r.user_id === userId);
  const live = (userId) => mine(userId).filter((r) => !r.deleted_at);
  const store = {
    async ensurePlan(userId) { if (!plans.has(userId)) plans.set(userId, 'free'); return plans.get(userId); },
    async latestUntil(email) { return grants.filter((g) => g.email_lower === email).map((g) => g.until).sort().pop() || null; },
    async findGrantByOrder(ref) { return grants.find((g) => g.order_ref === ref) || null; },
    async insertGrant(row) { if (grants.some((g) => g.order_ref === row.order_ref)) return null; const g = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...row }; grants.push(g); return g; },
    async listAdminBuilds({ limit, before }) { const ids = new Set([...plans].filter(([, p]) => p === 'unlimited').map(([id]) => id)); return rows.filter((r) => ids.has(r.user_id) && !r.deleted_at && r.kind === 'spoke_result' && (!before || r.created_at < before)).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit).map((r) => ({ id: r.id, created_at: r.created_at, data: r.data })); },
    async countLive(jwt, userId, kinds) { return live(userId).filter((r) => kinds.includes(r.kind)).length; },
    async findLive(jwt, userId, kind, ref) { return live(userId).find((r) => r.kind === kind && r.ref === ref) || null; },
    async insert(jwt, row) { const r = { id: crypto.randomUUID(), note: null, data: null, ...row, created_at: new Date(Date.now() + rows.length).toISOString(), updated_at: new Date().toISOString(), deleted_at: null }; rows.push(r); return r; },
    async list(jwt, userId, { kind, limit, before }) { return live(userId).filter((r) => (!kind || r.kind === kind) && (!before || r.created_at < before)).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit); },
    async updateNote(jwt, userId, id, note, at) { const r = live(userId).find((x) => x.id === id); if (!r) return null; r.note = note; r.updated_at = at; return r; },
    async softDelete(jwt, userId, id, at) { const r = live(userId).find((x) => x.id === id); if (!r) return false; r.deleted_at = at; return true; },
    async retireOldest(jwt, userId, kinds, at) { const r = live(userId).filter((x) => kinds.includes(x.kind)).sort((a, b) => a.created_at.localeCompare(b.created_at))[0]; if (!r) return false; r.deleted_at = at; return true; },
    async exportAll(jwt, userId, { after, limit = 800 } = {}) { return mine(userId).filter((r) => !after || r.created_at > after).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, limit); },
    async deleteEverything(userId) { let n = 0; for (let i = rows.length - 1; i >= 0; i--) if (rows[i].user_id === userId) { rows.splice(i, 1); n++; } plans.delete(userId); await auth.deleteUser(userId); return n; },
  };
  return { supabase: { auth, store }, sent, rows, plans, grants, addUser, deletedUsers, users };
}
function res() { const r = { code: 200, headers: {}, body: undefined }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; r.setHeader = (k, v) => { r.headers[k] = v; }; return r; }
const LIVE = 'https://loamlabsusa.com';
const req = (body, { token, origin = LIVE, ip = '9.9.9.9', method = 'POST' } = {}) => ({ method, headers: { origin, 'x-forwarded-for': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) }, body });
module.exports = { fakeRedis, fakeSupabase, res, req, LIVE };
