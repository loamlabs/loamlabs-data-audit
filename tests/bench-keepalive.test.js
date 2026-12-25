const test = require('node:test'); const assert = require('node:assert/strict');
const { createKeepAlive, FAIL_KEY } = require('../lib/bench-keepalive');
const env = { BENCH_SUPABASE_URL: 'https://b.supabase.co/', BENCH_SUPABASE_SERVICE_KEY: 'SVC', RESEND_API_KEY: 'RK', REPORT_EMAIL_TO: 'jerry@example.com' };
const mk = ({ supa = 200, resend = 200, redisDown = false } = {}) => {
  const calls = []; const store = new Map();
  const redis = { del: async (k) => { if (redisDown) throw new Error('x'); store.delete(k); }, incr: async (k) => { if (redisDown) throw new Error('x'); store.set(k, (store.get(k) || 0) + 1); return store.get(k); }, expire: async () => {} };
  const fetchImpl = async (u, o) => { calls.push([u, o]); if (u.includes('resend')) return { ok: resend < 300, status: resend }; if (supa === 'throw') throw new Error('net'); return { ok: supa === 200, status: supa }; };
  return { calls, store, run: createKeepAlive({ env, redis, fetchImpl }) };
};
test('good day: one cheap read (limit 1), no email, count reset', async () => {
  const t = mk(); t.store.set(FAIL_KEY, 1); const r = await t.run();
  assert.deepEqual(r, { ok: true, alerted: false }); assert.equal(t.calls.length, 1); assert.match(t.calls[0][0], /^https:\/\/b\.supabase\.co\/rest\/v1\/bench_profiles\?select=user_id&limit=1$/); assert.equal(t.store.has(FAIL_KEY), false);
});
test('one failure: no email; second failure in a row: exactly one email; third: no more', async () => {
  const t = mk({ supa: 503 }); const a = await t.run(); assert.equal(a.alerted, false); assert.equal(a.failures, 1); assert.equal(t.calls.filter((c) => c[0].includes('resend')).length, 0);
  const b = await t.run(); assert.equal(b.alerted, true); const mail = t.calls.filter((c) => c[0].includes('resend')); assert.equal(mail.length, 1);
  const body = JSON.parse(mail[0][1].body); assert.equal(body.subject, 'Bench keep-alive failed'); assert.match(body.from, /^LoamLabs Bench </); assert.deepEqual(body.to, ['jerry@example.com']);
  await t.run(); assert.equal(t.calls.filter((c) => c[0].includes('resend')).length, 1, 'no repeat email');
});
test('a good day between failures resets: fail, ok, fail = no email', async () => {
  const t = mk({ supa: 500 }); await t.run(); const ok = createKeepAlive({ env, redis: { del: async (k) => t.store.delete(k), incr: async () => 1, expire: async () => {} }, fetchImpl: async () => ({ ok: true, status: 200 }) }); await ok();
  const c = await t.run(); assert.equal(c.failures, 1); assert.equal(c.alerted, false);
});
test('network error counts as a failure; a failing email does not crash the run; missing config fails safely', async () => {
  const t = mk({ supa: 'throw' }); await t.run(); const b = await t.run(); assert.equal(b.ok, false);
  const t2 = mk({ supa: 500, resend: 500 }); await t2.run(); const r2 = await t2.run(); assert.equal(r2.alerted, false);
  const bad = createKeepAlive({ env: {}, redis: mk().store ? { del: async () => {}, incr: async () => 1, expire: async () => {} } : null, fetchImpl: async () => { throw new Error('no call'); } }); assert.equal((await bad()).ok, false);
});
test('counter store down: still reports failure without throwing', async () => { const t = mk({ supa: 500, redisDown: true }); const r = await t.run(); assert.equal(r.ok, false); });
test('vercel.json keeps the daily tasks cron and adds the keep-alive; 8 functions in api/ (limit 12)', () => {
  const v = require('../vercel.json'); assert.deepEqual(v.crons.map((c) => c.path), ['/api/run-daily-tasks', '/api/bench-keepalive']); assert.ok(v.crons.length <= 2, 'Hobby allows 2 crons');
  const n = require('fs').readdirSync(require('path').join(__dirname, '..', 'api')).filter((f) => f.endsWith('.js')).length; assert.ok(n <= 12, 'functions: ' + n);
});
