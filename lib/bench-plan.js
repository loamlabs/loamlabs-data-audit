// POST /api/bench-plan : server to server only. Grants Bench Plus to an email address (a purchase or a wheel build order).
// Header x-bench-plan-secret must equal env BENCH_PLAN_SECRET (constant-time compare). Env missing = 503 and nothing happens; a wrong secret = 401 with no detail.
// Body { email, source: 'purchase' | 'build_order', months: 1..24, orderRef }. The same orderRef twice changes nothing. The email address is never logged (a short hash is).
const crypto = require('crypto');
const C = require('./bench-config');
const { isPlain } = require('./share-build');

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const clientIp = (req) => String((req.headers || {})['x-forwarded-for'] || (req.headers || {})['x-real-ip'] || 'unknown').split(',')[0].trim().slice(0, 64);

function addMonths(ms, months) {       // calendar months in UTC; Jan 31 + 1 month = Feb 28/29
  const d = new Date(ms); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

function createPlanHandler({ store, redis, now = () => Date.now(), env = {}, log = (m) => console.error(m) }) {
  const out = (res, status, body) => res.status(status).json(body);
  const bad = (res, message) => out(res, 400, { ok: false, error: { code: 'bad_request', message } });
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return out(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'Use POST.' } });
    if (!env.BENCH_PLAN_SECRET) return out(res, 503, { ok: false, error: { code: 'service_unavailable', message: 'Not available.' } });
    try {
      try {   // per IP, before the secret is checked, so guessing is slowed too; Redis trouble lets the call through
        const k = 'rl:benchplan:' + clientIp(req) + ':' + Math.floor(now() / 3600000); const n = await redis.incr(k); if (n === 1) await redis.expire(k, 3660);
        if (n > C.PLAN_ROUTE.perIpHour) return out(res, 429, { ok: false, error: { code: 'rate_limited', message: 'Too many requests.' } });
      } catch (e) { /* not fatal */ }
      const given = String((req.headers || {})['x-bench-plan-secret'] || '');
      if (!given || !same(given, env.BENCH_PLAN_SECRET)) return out(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Not allowed.' } });
      const body = req.body;
      if (Buffer.byteLength(JSON.stringify(body === undefined ? null : body)) > C.PLAN_ROUTE.maxBodyBytes) return out(res, 413, { ok: false, error: { code: 'too_large', message: 'The request is too large.' } });
      if (!isPlain(body)) return bad(res, 'Send a JSON object.');
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !EMAIL_RE.test(email)) return bad(res, 'email is not valid.');
      if (!C.PLAN_ROUTE.sources.includes(body.source)) return bad(res, 'source must be purchase or build_order.');
      const months = body.months;
      if (!Number.isInteger(months) || months < C.PLAN_ROUTE.monthsMin || months > C.PLAN_ROUTE.monthsMax) return bad(res, 'months must be a whole number from 1 to 24.');
      const orderRef = typeof body.orderRef === 'string' ? body.orderRef.trim() : '';
      if (!orderRef || orderRef.length > C.PLAN_ROUTE.orderRefChars || CTRL_RE.test(orderRef)) return bad(res, 'orderRef is required (text, up to 64 characters).');

      const prior = await store.findGrantByOrder(orderRef);
      if (prior) return out(res, 200, { ok: true, plan: 'plus', until: new Date(prior.until).toISOString(), existing: true });
      const t = now(); const cur = await store.latestUntil(email); const curMs = cur && Date.parse(cur) > t ? Date.parse(cur) : null;
      let until;
      if (body.source === 'purchase') until = addMonths(Math.max(t, curMs || 0), months);          // stacks after the current end
      else until = Math.max(curMs || 0, addMonths(t, months));                                       // a build order: at least months from now, never on top of a longer plan
      const row = await store.insertGrant({ email_lower: email, plan: 'plus', until: new Date(until).toISOString(), source: body.source, order_ref: orderRef });
      if (!row) { const again = await store.findGrantByOrder(orderRef); return out(res, 200, { ok: true, plan: 'plus', until: new Date(again ? again.until : until).toISOString(), existing: true }); }
      log('bench-plan granted ' + body.source + ' ' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 12));
      return out(res, 200, { ok: true, plan: 'plus', until: new Date(until).toISOString(), existing: false });
    } catch (e) {
      log('bench-plan failed: ' + (e && e.message));
      return out(res, 503, { ok: false, error: { code: 'service_unavailable', message: 'Not available right now.' } });
    }
  };
}
module.exports = { createPlanHandler, addMonths };
