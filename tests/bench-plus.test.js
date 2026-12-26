// Run with: npm test (no network). Bench Plus: grants keyed by email, the server-to-server grant route, plan resolution, caps.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBenchHandler } = require('../lib/bench-handler');
const { createPlanHandler, addMonths } = require('../lib/bench-plan');
const C = require('../lib/bench-config');
const { fakeRedis, fakeSupabase, res, req } = require('./fixtures/bench-fakes');

const ENV = { BENCH_REDIRECT_URL: 'https://loamlabsusa.com/pages/bench', BENCH_PLAN_SECRET: 'test-secret-value-1234567890' };
const T0 = Date.parse('2026-12-26T15:00:00Z');
function setup() {
  const f = fakeSupabase(); let t = T0; const clock = () => t;
  const bench = createBenchHandler({ supabase: f.supabase, redis: fakeRedis(), env: ENV, now: clock });
  const plan = createPlanHandler({ store: f.supabase.store, redis: fakeRedis(), env: ENV, now: clock, log: () => {} });
  return { f, bench, plan, setNow: (x) => { t = x; } };
}
async function call(h, body, o) { const r = res(); await h(req(body, o), r); return r; }
const grant = (s, body, secret = ENV.BENCH_PLAN_SECRET) => { const r = res(); const rq = { method: 'POST', headers: { 'x-forwarded-for': '1.1.1.1', ...(secret ? { 'x-bench-plan-secret': secret } : {}) }, body }; return s.plan(rq, r).then(() => r); };
const G = (o = {}) => ({ email: 'Pat@Example.com', source: 'purchase', months: 12, orderRef: 'ord-1', ...o });
const me = (s, tok) => call(s.bench, { action: 'me' }, { token: tok });

test('a grant then me: plus, planUntil, showCaps false, caps 500', async () => {
  const s = setup(); const u = s.f.addUser('pat@example.com');
  const g = await grant(s, G()); assert.equal(g.code, 200); assert.deepEqual(g.body, { ok: true, plan: 'plus', until: '2027-12-26T15:00:00.000Z', existing: false });
  const m = await me(s, u.token); assert.equal(m.body.plan, 'plus'); assert.equal(m.body.planUntil, '2027-12-26T15:00:00.000Z'); assert.equal(m.body.showCaps, false); assert.equal(m.body.unlimited, false);
  assert.deepEqual(m.body.caps, { part: 500, build: 500, custom: 500, history: 500 });
});
test('free me: showCaps true, planUntil null, caps 6/3/3/3', async () => {
  const s = setup(); const u = s.f.addUser('free@example.com'); const m = await me(s, u.token);
  assert.equal(m.body.plan, 'free'); assert.equal(m.body.planUntil, null); assert.equal(m.body.showCaps, true); assert.deepEqual(m.body.caps, { part: 6, build: 3, custom: 3, history: 3 });
});
test('the same orderRef twice answers existing and changes nothing', async () => {
  const s = setup(); await grant(s, G());
  const again = await grant(s, G({ months: 24 })); assert.equal(again.code, 200); assert.deepEqual(again.body, { ok: true, plan: 'plus', until: '2027-12-26T15:00:00.000Z', existing: true }); assert.equal(s.f.grants.length, 1);
});
test('purchase stacks after the current end; build_order does not stack', async () => {
  const s = setup(); await grant(s, G());
  const p = await grant(s, G({ orderRef: 'ord-2' })); assert.equal(p.body.until, '2028-12-26T15:00:00.000Z');
  const b = await grant(s, G({ orderRef: 'ord-3', source: 'build_order' })); assert.equal(b.body.until, '2028-12-26T15:00:00.000Z', 'never added on top of a longer plan');
  const s2 = setup(); const b1 = await grant(s2, G({ source: 'build_order', months: 12 })); assert.equal(b1.body.until, '2027-12-26T15:00:00.000Z');
  const b2 = await grant(s2, G({ orderRef: 'o2', source: 'build_order', months: 12 })); assert.equal(b2.body.until, '2027-12-26T15:00:00.000Z', 'two build orders do not stack');
  const p2 = await grant(s2, G({ orderRef: 'o3', source: 'purchase', months: 12 })); assert.equal(p2.body.until, '2028-12-26T15:00:00.000Z');
  const s3 = setup(); await grant(s3, G({ source: 'build_order', months: 3 })); const ext = await grant(s3, G({ orderRef: 'o9', source: 'build_order', months: 12 })); assert.equal(ext.body.until, '2027-12-26T15:00:00.000Z', 'a longer gift lifts a short plan');
});
test('an expired grant falls back to free: nothing deleted, adding refused until under the free caps', async () => {
  const s = setup(); const u = s.f.addUser('pat@example.com'); await grant(s, G());
  for (let i = 0; i < 8; i++) assert.equal((await call(s.bench, { action: 'add', kind: 'rim', ref: 'r' + i }, { token: u.token })).code, 200);
  s.setNow(Date.parse('2027-12-27T00:00:00Z'));
  const m = await me(s, u.token); assert.equal(m.body.plan, 'free'); assert.equal(m.body.showCaps, true); assert.equal(m.body.counts.part, 8);
  const add = await call(s.bench, { action: 'add', kind: 'rim', ref: 'r9' }, { token: u.token }); assert.equal(add.code, 409); assert.equal(add.body.error.code, 'cap_reached');
  assert.equal((await call(s.bench, { action: 'list' }, { token: u.token })).body.items.length, 8);
});
test('a grant made before the person ever signed in is found at first sign-in (address compared in lower case)', async () => {
  const s = setup(); await grant(s, G({ email: 'LATE@Example.COM' }));
  const u = s.f.addUser('late@example.com'); const m = await me(s, u.token); assert.equal(m.body.plan, 'plus');
  const other = s.f.addUser('someone.else@example.com'); assert.equal((await me(s, other.token)).body.plan, 'free');
});
test('plus lets a person save past the free caps', async () => {
  const s = setup(); const u = s.f.addUser('pat@example.com'); await grant(s, G());
  for (let i = 0; i < 10; i++) assert.equal((await call(s.bench, { action: 'add', kind: 'rim', ref: 'r' + i }, { token: u.token })).code, 200);
  for (let i = 0; i < 6; i++) assert.equal((await call(s.bench, { action: 'add', kind: 'spoke_result', ref: 's' + i, data: { leftMm: 1, rightMm: 2 } }, { token: u.token })).code, 200);
});
test('unlimited is unaffected, even with a grant on the same address', async () => {
  const s = setup(); const u = s.f.addUser('info@example.com'); s.f.plans.set(u.id, 'unlimited'); await grant(s, G({ email: 'info@example.com' }));
  const m = await me(s, u.token); assert.equal(m.body.plan, 'unlimited'); assert.equal(m.body.unlimited, true); assert.equal(m.body.showCaps, false); assert.equal(m.body.planUntil, null); assert.deepEqual(m.body.caps, { part: null, build: null, custom: null, history: null });
});
test('wrong or missing secret = 401 and nothing happens; env missing = 503', async () => {
  const s = setup();
  for (const sec of ['wrong', null, '']) { const r = await grant(s, G(), sec); assert.equal(r.code, 401); assert.deepEqual(r.body, { ok: false, error: { code: 'unauthorized', message: 'Not allowed.' } }); }
  assert.equal(s.f.grants.length, 0);
  const noEnv = createPlanHandler({ store: s.f.supabase.store, redis: fakeRedis(), env: {}, log: () => {} }); const r = res(); await noEnv({ method: 'POST', headers: { 'x-bench-plan-secret': 'x' }, body: G() }, r); assert.equal(r.code, 503); assert.equal(s.f.grants.length, 0);
});
test('bad input is refused: email, source, months, orderRef, size, method, rate limit', async () => {
  const s = setup();
  for (const bad of [G({ email: 'nope' }), G({ email: 5 }), G({ source: 'gift' }), G({ months: 0 }), G({ months: 25 }), G({ months: 1.5 }), G({ months: '12' }), G({ orderRef: '' }), G({ orderRef: 'x'.repeat(65) }), G({ orderRef: 'a\u0000b' }), null, []]) assert.equal((await grant(s, bad)).code, 400, JSON.stringify(bad));
  assert.equal((await grant(s, G({ orderRef: 'x'.repeat(3000) }))).code, 413);
  const r = res(); await s.plan({ method: 'GET', headers: {}, body: {} }, r); assert.equal(r.code, 405);
  assert.equal(s.f.grants.length, 0);
  let last; for (let i = 0; i < C.PLAN_ROUTE.perIpHour + 1; i++) last = await grant(s, G({ orderRef: 'rl' + i })); assert.equal(last.code, 429);
});
test('deleting my data keeps the grant (a paid year is a purchase record)', async () => {
  const s = setup(); const u = s.f.addUser('pat@example.com'); await grant(s, G());
  assert.equal((await call(s.bench, { action: 'delete-all', confirm: C.DELETE_CONFIRM }, { token: u.token })).code, 200);
  assert.equal(s.f.grants.length, 1);
});
test('addMonths keeps the day, or the last day of a shorter month', () => {
  assert.equal(new Date(addMonths(Date.parse('2026-01-31T00:00:00Z'), 1)).toISOString(), '2026-02-28T00:00:00.000Z');
  assert.equal(new Date(addMonths(Date.parse('2027-12-26T10:00:00Z'), 12)).toISOString(), '2028-12-26T10:00:00.000Z');
});
