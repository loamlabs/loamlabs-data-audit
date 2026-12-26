// My Component Bench: ONE endpoint, POST /api/bench, body { action, ... }. One function keeps the project far below Vercel Hobby's 12-function limit.
// Replies: success  { ok:true, ... }   failure  { ok:false, error:{ code, message, ... } } with the matching HTTP status.
// Auth: the person's Supabase access token in  Authorization: Bearer <token>  (every action except request-link and refresh).
const crypto = require('crypto');
const C = require('./bench-config');
const { isPlain } = require('./share-build');

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHARE_RE = /^[A-Z0-9]{6,10}$/;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class Fail extends Error { constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; } }

function allowedOrigins(env) { return [...C.ALLOWED_ORIGINS, ...String(env.BENCH_EXTRA_ORIGINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)]; }
const emailKey = (email) => crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);   // the address itself is never put in a rate-limit key
function clientIp(req) { const h = req.headers || {}; return String(h['x-forwarded-for'] || h['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0, 64); }

// Counts a hit; returns true when over the limit. Redis trouble: failClosed decides (sending emails fails closed, everything else lets the person through).
async function over(redis, key, { max, windowSeconds }, now, failClosed) {
  try {
    const k = 'rl:bench:' + key + ':' + Math.floor(now / (windowSeconds * 1000));
    const n = await redis.incr(k);
    if (n === 1) await redis.expire(k, windowSeconds + 60);
    return n > max;
  } catch (e) { if (failClosed) throw new Fail(503, 'service_unavailable', 'Sign-in is not available right now. Please try again later.'); return false; }
}

function cleanText(v, max, what, { required = false } = {}) {
  if (v == null || v === '') { if (required) throw new Fail(400, 'bad_request', what + ' is required.'); return null; }
  if (typeof v !== 'string') throw new Fail(400, 'bad_request', what + ' must be text.');
  const t = v.trim();
  if (required && !t) throw new Fail(400, 'bad_request', what + ' is required.');
  if (t.length > max) throw new Fail(400, 'too_large', what + ' is too long (most ' + max + ' characters).');
  if (CTRL_RE.test(t)) throw new Fail(400, 'bad_request', what + ' has characters that are not allowed.');
  return t || null;
}

// A saved spoke result: strict field list (config), single wheel or wheelset. Returns the cleaned object.
function cleanResult(v) {
  if (v == null) throw new Fail(400, 'bad_request', 'data is required for this kind.');
  if (!isPlain(v)) throw new Fail(400, 'bad_request', 'data must be an object.');
  const bytes = (o) => Buffer.byteLength(JSON.stringify(o));
  const text = (x, max, what, { noHtml = false } = {}) => {
    if (typeof x !== 'string') throw new Fail(400, 'bad_request', what + ' must be text.');
    const t = x.trim();
    if (t.length > max) throw new Fail(400, 'too_large', what + ' is too long (most ' + max + ' characters).');
    if (CTRL_RE.test(t) || (noHtml && /[<>]/.test(t))) throw new Fail(400, 'bad_request', what + ' has characters that are not allowed.');
    return t;
  };
  const field = (spec, x, what) => {
    if (spec.t === 'num') { if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 1e6) throw new Fail(400, 'bad_request', what + ' must be a number.'); return x; }
    if (spec.t === 'bool') { if (typeof x !== 'boolean') throw new Fail(400, 'bad_request', what + ' must be true or false.'); return x; }
    if (spec.t === 'enum') { if (!spec.v.includes(x)) throw new Fail(400, 'bad_request', what + ' is not one of: ' + spec.v.join(', ') + '.'); return x; }
    return text(x, spec.n, what, { noHtml: true });
  };
  const wheel = (o, what, requireLengths) => {
    if (!isPlain(o)) throw new Fail(400, 'bad_request', what + ' must be an object.');
    const out = {};
    for (const k of Object.keys(o)) {
      if (BAD_KEYS.has(k) || !Object.prototype.hasOwnProperty.call(C.WHEEL_FIELDS, k)) throw new Fail(400, 'bad_request', what + ' has a field that is not allowed: ' + String(k).slice(0, 40) + '.');
      if (o[k] === null || o[k] === '') continue;           // empty means not given
      out[k] = field(C.WHEEL_FIELDS[k], o[k], what + '.' + k);
    }
    if (requireLengths && !(Number.isFinite(out.leftMm) && Number.isFinite(out.rightMm))) throw new Fail(400, 'bad_request', what + ' needs leftMm and rightMm.');
    return out;
  };
  const out = {};
  const both = v.wheel === 'Both';
  for (const k of Object.keys(v)) {
    if (BAD_KEYS.has(k)) throw new Fail(400, 'bad_request', 'data has a key that is not allowed.');
    if (both && (k === 'front' || k === 'rear')) continue;
    if (Object.prototype.hasOwnProperty.call(C.RESULT_TOP, k)) continue;
    if (!both && Object.prototype.hasOwnProperty.call(C.WHEEL_FIELDS, k)) continue;
    throw new Fail(400, 'bad_request', 'data has a field that is not allowed: ' + String(k).slice(0, 40) + '.');
  }
  if (v.wheel != null) out.wheel = field(C.RESULT_TOP.wheel, v.wheel, 'wheel');
  if (v.job != null && v.job !== '') { const j = text(v.job, C.LIMITS.jobChars, 'job', { noHtml: true }); if (j) out.job = j; }
  if (v.name != null && v.name !== '') { const n = text(v.name, C.RESULT_TOP.name.n, 'name', { noHtml: true }); if (n) out.name = n; }
  if (both) {
    if (!isPlain(v.front) || !isPlain(v.rear)) throw new Fail(400, 'bad_request', 'A wheelset needs both a front and a rear.');
    out.front = wheel(v.front, 'front', true); out.rear = wheel(v.rear, 'rear', true);
    if (bytes(out) > C.LIMITS.wheelsetBytes) throw new Fail(413, 'too_large', 'data is too large (most ' + C.LIMITS.wheelsetBytes + ' bytes for a wheelset).');
  } else {
    Object.assign(out, wheel(Object.fromEntries(Object.entries(v).filter(([k]) => !Object.prototype.hasOwnProperty.call(C.RESULT_TOP, k))), 'data', false));
    if (bytes(out) > C.LIMITS.resultBytes) throw new Fail(413, 'too_large', 'data is too large (most ' + C.LIMITS.resultBytes + ' bytes).');
  }
  return out;
}

function cleanData(v, mode) {
  if (mode === 'spoke_result') return cleanResult(v);
  if (v == null) { if (mode === 'required') throw new Fail(400, 'bad_request', 'data is required for this kind.'); return null; }
  if (mode === 'none') throw new Fail(400, 'bad_request', 'This kind does not take data.');
  if (!isPlain(v)) throw new Fail(400, 'bad_request', 'data must be an object.');
  const walk = (x, d) => {
    if (d > C.LIMITS.dataDepth) throw new Fail(400, 'bad_request', 'data is nested too deeply.');
    if (x === null || typeof x === 'boolean') return;
    if (typeof x === 'number') { if (!Number.isFinite(x)) throw new Fail(400, 'bad_request', 'data has a number that is not valid.'); return; }
    if (typeof x === 'string') { if (x.length > C.LIMITS.dataStringChars || CTRL_RE.test(x)) throw new Fail(400, 'bad_request', 'data has text that is too long or not allowed.'); return; }
    if (Array.isArray(x)) { if (x.length > C.LIMITS.dataKeys) throw new Fail(400, 'bad_request', 'data has too many entries.'); x.forEach((y) => walk(y, d + 1)); return; }
    if (isPlain(x)) { const ks = Object.keys(x); if (ks.length > C.LIMITS.dataKeys) throw new Fail(400, 'bad_request', 'data has too many entries.'); for (const k of ks) { if (BAD_KEYS.has(k)) throw new Fail(400, 'bad_request', 'data has a key that is not allowed.'); walk(x[k], d + 1); } return; }
    throw new Fail(400, 'bad_request', 'data has a value that is not allowed.');
  };
  walk(v, 0);
  if (Buffer.byteLength(JSON.stringify(v)) > C.LIMITS.dataBytes) throw new Fail(413, 'too_large', 'data is too large (most ' + C.LIMITS.dataBytes + ' bytes).');
  if (mode === 'name') { // saved rims, hubs and builds: the readable name only, under the same data limits as every other kind
    const ks = Object.keys(v);
    if (ks.length !== 1 || ks[0] !== 'name') throw new Fail(400, 'bad_request', 'This kind only takes data.name.');
    if (typeof v.name !== 'string' || !v.name.trim()) throw new Fail(400, 'bad_request', 'data.name must be text.');
    return { name: v.name.trim() };
  }
  return v;
}

function isoOrNull(v, what) { if (v == null || v === '') return null; if (typeof v !== 'string' || v.length > 40 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/.test(v) || Number.isNaN(Date.parse(v))) throw new Fail(400, 'bad_request', what + ' must be a date from an earlier answer.'); return v; }
const pub = (r) => ({ id: r.id, kind: r.kind, ref: r.ref, note: r.note == null ? null : r.note, data: r.data == null ? null : r.data, createdAt: r.created_at, updatedAt: r.updated_at, ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}) });
const kindsOfGroup = (g) => Object.keys(C.KINDS).filter((k) => C.KINDS[k].group === g);

function createBenchHandler({ supabase, redis, now = () => Date.now(), env = {} }) {
  const { auth, store } = supabase;
  const origins = allowedOrigins(env);
  const originOk = (o) => !!o && origins.includes(String(o).trim().toLowerCase());

  async function who(req) {
    const m = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').match(/^Bearer\s+([A-Za-z0-9._~+/=-]{20,4096})$/);
    if (!m) throw new Fail(401, 'auth_required', 'Sign in to use the bench.');
    const user = await auth.getUser(m[1]);
    if (!user) throw new Fail(401, 'invalid_token', 'Your sign-in has expired. Please sign in again.');
    return { jwt: m[1], userId: user.id, email: user.email };
  }
  // The plan is: 'unlimited' if the profile says so, else 'plus' while a grant for the signed-in address (lower case) runs past now, else the profile plan or free.
  // Grants are keyed by email, so a person who paid before ever signing in gets Plus at first sign-in.
  async function planInfo(u) {
    const p = await store.ensurePlan(u.userId);
    const profile = C.PLANS[p] ? p : C.DEFAULT_PLAN;       // an unknown plan name is treated as free
    if (profile === 'unlimited' || !u.email) return { plan: profile, until: null };
    const until = await store.latestUntil(String(u.email).toLowerCase());
    if (until && Date.parse(until) > now()) return { plan: 'plus', until };
    return { plan: profile, until: null };
  }
  const planOf = async (u) => (await planInfo(u)).plan;
  async function counts(jwt, userId) {
    const groups = [...new Set(Object.values(C.KINDS).map((k) => k.group))]; const out = {};
    for (const g of groups) out[g] = await store.countLive(jwt, userId, kindsOfGroup(g));
    return out;
  }

  const actions = {
    async 'request-link'(req, body) {
      const email = cleanText(body.email, 254, 'email', { required: true }).toLowerCase();
      if (!EMAIL_RE.test(email)) throw new Fail(400, 'bad_request', 'That does not look like an email address.');
      if (!env.BENCH_REDIRECT_URL) throw new Fail(503, 'service_unavailable', 'Sign-in is not available right now. Please try again later.');
      const t = now(), ek = emailKey(email), ip = clientIp(req), L = C.LIMITS;
      if (await over(redis, 'link:ip:' + ip, { max: L.linkPerIpHour, windowSeconds: 3600 }, t, true)) throw new Fail(429, 'rate_limited', 'Too many sign-in emails from this network. Please try again in an hour.', { retryAfterSeconds: 3600 });
      if (await over(redis, 'link:em:h:' + ek, { max: L.linkPerEmailHour, windowSeconds: 3600 }, t, true)) throw new Fail(429, 'rate_limited', 'A sign-in email was already sent to this address. Check your inbox and spam folder, or try again in an hour.', { retryAfterSeconds: 3600 });
      if (await over(redis, 'link:em:d:' + ek, { max: L.linkPerEmailDay, windowSeconds: 86400 }, t, true)) throw new Fail(429, 'rate_limited', 'Too many sign-in emails for this address today. Please try again tomorrow.', { retryAfterSeconds: 86400 });
      if (await over(redis, 'link:all:d', { max: L.linkGlobalDay, windowSeconds: 86400 }, t, true)) throw new Fail(429, 'rate_limited', 'Sign-in emails are busy right now. Please try again later.', { retryAfterSeconds: 3600 });
      await auth.sendLink(email, env.BENCH_REDIRECT_URL);
      return { ok: true, sent: true };         // the same answer whether or not the address was known
    },
    async refresh(req, body) {
      const t = cleanText(body.refreshToken, 2000, 'refreshToken', { required: true });
      const s = await auth.refresh(t);
      if (!s) throw new Fail(401, 'invalid_token', 'Your sign-in has expired. Please sign in again.');
      return { ok: true, accessToken: s.accessToken, refreshToken: s.refreshToken, expiresIn: s.expiresIn };
    },
    async me(req) {
      const u = await who(req); const { plan, until } = await planInfo(u);
      return { ok: true, email: u.email, plan, planUntil: until, showCaps: !(C.PLANS[plan].unlimited || C.PLANS[plan].plus), unlimited: !!C.PLANS[plan].unlimited, caps: C.PLANS[plan].caps, counts: await counts(u.jwt, u.userId), kinds: Object.fromEntries(Object.entries(C.KINDS).map(([k, v]) => [k, v.group])) };
    },
    async list(req, body) {
      const u = await who(req);
      if (body.kind != null && !C.KINDS[body.kind]) throw new Fail(400, 'unknown_kind', 'That kind is not known.');
      const lim = body.limit == null ? C.LIMITS.listMax : Number(body.limit);
      if (!Number.isInteger(lim) || lim < 1 || lim > C.LIMITS.listMax) throw new Fail(400, 'bad_request', 'limit must be a whole number from 1 to ' + C.LIMITS.listMax + '.');
      const before = isoOrNull(body.before, 'before');
      const rows = await store.list(u.jwt, u.userId, { kind: body.kind, limit: lim, before });
      return { ok: true, items: rows.map(pub), nextBefore: rows.length === lim ? rows[rows.length - 1].created_at : null };
    },
    async add(req, body) {
      const u = await who(req);
      const def = C.KINDS[body.kind]; if (typeof body.kind !== 'string' || !def) throw new Fail(400, 'unknown_kind', 'That kind is not known.');
      const ref = cleanText(body.ref, C.LIMITS.refChars, 'ref', { required: true });
      if (def.ref === 'share' && !SHARE_RE.test(ref)) throw new Fail(400, 'bad_request', 'A saved build needs a share id (letters and digits).');
      const note = cleanText(body.note, C.LIMITS.noteChars, 'note');
      const data = cleanData(body.data, def.data);
      if (body.kind === 'custom_part') { if (!data || typeof data.name !== 'string' || !data.name.trim()) throw new Fail(400, 'bad_request', 'A custom part needs a name in data.name.'); }
      const existing = await store.findLive(u.jwt, u.userId, body.kind, ref);
      if (existing) return { ok: true, item: pub(existing), existing: true };      // saving the same thing twice is not an error and uses no space
      const plan = await planOf(u); const cap = C.PLANS[plan].caps[def.group];
      const used = cap == null ? 0 : await store.countLive(u.jwt, u.userId, kindsOfGroup(def.group));    // null = no limit: nothing to count
      if (cap != null && used >= cap) {
        if (def.rolling) await store.retireOldest(u.jwt, u.userId, kindsOfGroup(def.group), new Date(now()).toISOString());   // no kind uses this now; kept as a switch
        else throw new Fail(409, 'cap_reached', 'You have ' + used + ' of ' + cap + ' ' + (C.GROUP_LABELS[def.group] || 'saved items') + '. Delete one to save another.', { group: def.group, limit: cap, used, plan });
      }
      const row = await store.insert(u.jwt, { user_id: u.userId, kind: body.kind, ref, note, data });
      return { ok: true, item: pub(row), existing: false };
    },
    async 'update-note'(req, body) {
      const u = await who(req);
      if (typeof body.id !== 'string' || !UUID_RE.test(body.id)) throw new Fail(400, 'bad_request', 'id is not valid.');
      const note = cleanText(body.note, C.LIMITS.noteChars, 'note');
      const row = await store.updateNote(u.jwt, u.userId, body.id, note, new Date(now()).toISOString());
      if (!row) throw new Fail(404, 'not_found', 'That item was not found.');
      return { ok: true, item: pub(row) };
    },
    async delete(req, body) {
      const u = await who(req);
      if (typeof body.id !== 'string' || !UUID_RE.test(body.id)) throw new Fail(400, 'bad_request', 'id is not valid.');
      const done = await store.softDelete(u.jwt, u.userId, body.id, new Date(now()).toISOString());
      if (!done) throw new Fail(404, 'not_found', 'That item was not found.');
      return { ok: true };
    },
    async export(req, body) {
      const u = await who(req); const plan = await planOf(u);
      const after = isoOrNull(body.after, 'after');
      const rows = await store.exportAll(u.jwt, u.userId, { after, limit: C.LIMITS.exportMax });
      return { ok: true, exportedAt: new Date(now()).toISOString(), account: { email: u.email, plan }, items: rows.map(pub), nextAfter: rows.length === C.LIMITS.exportMax ? rows[rows.length - 1].created_at : null };
    },
    async 'delete-all'(req, body) {
      const u = await who(req);
      if (body.confirm !== C.DELETE_CONFIRM) throw new Fail(400, 'confirm_required', 'To delete everything, send confirm: "' + C.DELETE_CONFIRM + '".');
      const removed = await store.deleteEverything(u.userId);
      return { ok: true, deleted: { items: removed, account: true } };
    },
  };

  return async function handler(req, res) {
    const origin = req.headers && req.headers.origin;
    if (originOk(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Cache-Control', 'no-store');
    const fail = (e) => res.status(e.status).json({ ok: false, error: { code: e.code, message: e.message, ...e.extra } });
    if (req.method === 'OPTIONS') return res.status(originOk(origin) ? 204 : 403).end();
    if (req.method !== 'POST') return fail(new Fail(405, 'method_not_allowed', 'Use POST.'));
    if (!originOk(origin)) return fail(new Fail(403, 'forbidden_origin', 'This site may not use the bench.'));
    try {
      const body = req.body;
      if (Buffer.byteLength(JSON.stringify(body === undefined ? null : body)) > C.LIMITS.bodyBytes) throw new Fail(413, 'too_large', 'The request is too large.');
      if (!isPlain(body) || typeof body.action !== 'string' || !Object.prototype.hasOwnProperty.call(actions, body.action)) throw new Fail(400, 'bad_request', 'Unknown action.');
      if (await over(redis, 'ip:' + clientIp(req), { max: C.LIMITS.perIpHour, windowSeconds: 3600 }, now(), false)) throw new Fail(429, 'rate_limited', 'Too many requests. Please try again later.', { retryAfterSeconds: 600 });
      const out = await actions[body.action](req, body);
      return res.status(200).json(out);
    } catch (e) {
      if (e instanceof Fail) return fail(e);
      console.error('bench failed:', e && e.message);
      return fail(new Fail(503, 'service_unavailable', 'The bench is not available right now. Please try again later.'));
    }
  };
}

module.exports = { createBenchHandler, Fail };
