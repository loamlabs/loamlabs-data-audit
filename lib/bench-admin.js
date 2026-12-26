// POST /api/bench-admin : server to server, for the ops dashboard only. Reads the saved builds of the account(s) on the 'unlimited' plan (Jerry's own account) and nothing else.
// Header x-bench-admin-secret must equal env BENCH_ADMIN_SECRET (constant-time). Env missing = 503; wrong = 401 with no detail. No parameter can name an account; no email is read or logged.
const crypto = require('crypto');
const C = require('./bench-config');
const { isPlain } = require('./share-build');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const clientIp = (req) => String((req.headers || {})['x-forwarded-for'] || (req.headers || {})['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0, 64);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/;

function createAdminHandler({ store, redis, now = () => Date.now(), env = {}, log = (m) => console.error(m) }) {
  const out = (res, status, body) => res.status(status).json(body);
  const bad = (res, message) => out(res, 400, { ok: false, error: { code: 'bad_request', message } });
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return out(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'Use POST.' } });
    if (!env.BENCH_ADMIN_SECRET) return out(res, 503, { ok: false, error: { code: 'service_unavailable', message: 'Not available.' } });
    try {
      try {
        const k = 'rl:benchadmin:' + clientIp(req) + ':' + Math.floor(now() / 3600000); const n = await redis.incr(k); if (n === 1) await redis.expire(k, 3660);
        if (n > C.ADMIN_ROUTE.perIpHour) return out(res, 429, { ok: false, error: { code: 'rate_limited', message: 'Too many requests.' } });
      } catch (e) { /* not fatal */ }
      const given = String((req.headers || {})['x-bench-admin-secret'] || '');
      if (!given || !same(given, env.BENCH_ADMIN_SECRET)) return out(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Not allowed.' } });
      const body = req.body;
      if (Buffer.byteLength(JSON.stringify(body === undefined ? null : body)) > C.ADMIN_ROUTE.maxBodyBytes) return out(res, 413, { ok: false, error: { code: 'too_large', message: 'The request is too large.' } });
      if (!isPlain(body) || body.action !== 'list-builds') return bad(res, 'Unknown action.');
      for (const k of Object.keys(body)) if (!['action', 'limit', 'before'].includes(k)) return bad(res, 'Unknown field: ' + String(k).slice(0, 30) + '.');
      const limit = body.limit == null ? C.ADMIN_ROUTE.listMax : body.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > C.ADMIN_ROUTE.listMax) return bad(res, 'limit must be a whole number from 1 to ' + C.ADMIN_ROUTE.listMax + '.');
      const before = body.before == null ? null : body.before;
      if (before !== null && (typeof before !== 'string' || before.length > 40 || !ISO_RE.test(before) || Number.isNaN(Date.parse(before)))) return bad(res, 'before must be a date from an earlier answer.');
      const rows = await store.listAdminBuilds({ limit, before });
      const items = rows.map((r) => { const d = r.data && typeof r.data === 'object' ? r.data : {}; return { id: r.id, createdAt: r.created_at, job: typeof d.job === 'string' ? d.job : null, name: typeof d.name === 'string' ? d.name : null, data: r.data }; });
      return out(res, 200, { ok: true, items, nextBefore: rows.length === limit ? rows[rows.length - 1].created_at : null });
    } catch (e) {
      log('bench-admin failed: ' + (e && e.message));
      return out(res, 503, { ok: false, error: { code: 'service_unavailable', message: 'Not available right now.' } });
    }
  };
}
module.exports = { createAdminHandler };
