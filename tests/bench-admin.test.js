// Run with: npm test (no network). The admin read: only builds of 'unlimited' accounts, only spoke results, only with the secret.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminHandler } = require('../lib/bench-admin');
const { fakeRedis, fakeSupabase, res } = require('./fixtures/bench-fakes');

const SECRET = 'admin-secret-test-1234567890';
function setup(env = { BENCH_ADMIN_SECRET: SECRET }) { const f = fakeSupabase(); const h = createAdminHandler({ store: f.supabase.store, redis: fakeRedis(), env, log: () => {} }); return { f, h }; }
const ask = async (h, body, secret = SECRET, method = 'POST') => { const r = res(); await h({ method, headers: { 'x-forwarded-for': '2.2.2.2', ...(secret ? { 'x-bench-admin-secret': secret } : {}) }, body }, r); return r; };
const save = (f, u, kind, ref, data) => f.supabase.store.insert('', { user_id: u.id, kind, ref, note: null, data });
const D = (job) => ({ wheel: 'Rear', job, leftMm: 262, rightMm: 260 });

test('returns the unlimited account\'s saved builds, newest first, with job and name; a free or plus account\'s builds never appear', async () => {
  const { f, h } = setup(); const me = f.addUser('info@example.com'); f.plans.set(me.id, 'unlimited'); const cust = f.addUser('c@example.com'); f.plans.set(cust.id, 'free'); const plus = f.addUser('p@example.com'); f.plans.set(plus.id, 'plus');
  await save(f, me, 'spoke_result', 'a', D('Pat Jones Order #1482')); await save(f, me, 'spoke_result', 'b', { ...D('x'), name: 'Auto name' }); await save(f, cust, 'spoke_result', 'c', D('Customer secret')); await save(f, plus, 'spoke_result', 'd', D('Plus secret'));
  const r = await ask(h, { action: 'list-builds' }); assert.equal(r.code, 200); assert.equal(r.body.items.length, 2); assert.equal(r.body.items[0].job, 'x'); assert.equal(r.body.items[0].name, 'Auto name'); assert.equal(r.body.items[1].job, 'Pat Jones Order #1482'); assert.deepEqual(r.body.items[1].data, D('Pat Jones Order #1482')); assert.equal(r.body.nextBefore, null);
  assert.ok(!JSON.stringify(r.body).includes('secret'));
});
test('only spoke results, only live ones: other kinds and deleted builds are not returned', async () => {
  const { f, h } = setup(); const me = f.addUser('info@example.com'); f.plans.set(me.id, 'unlimited');
  await save(f, me, 'rim', 'r1', { name: 'A rim' }); await save(f, me, 'custom_part', 'c1', { name: 'mine' }); const gone = await save(f, me, 'spoke_result', 'g', D('gone')); gone.deleted_at = new Date().toISOString(); await save(f, me, 'spoke_result', 'k', D('kept'));
  const r = await ask(h, { action: 'list-builds' }); assert.deepEqual(r.body.items.map((i) => i.job), ['kept']);
});
test('no unlimited account = an empty list; no parameter can name an account', async () => {
  const { f, h } = setup(); const cust = f.addUser('c@example.com'); await save(f, cust, 'spoke_result', 'c', D('x'));
  assert.deepEqual((await ask(h, { action: 'list-builds' })).body.items, []);
  const me = f.addUser('info@example.com'); f.plans.set(me.id, 'unlimited');
  for (const extra of [{ userId: cust.id }, { email: 'c@example.com' }, { kind: 'rim' }]) assert.equal((await ask(h, { action: 'list-builds', ...extra })).code, 400);
});
test('paging: limit and before give pages, nextBefore ends as null', async () => {
  const { f, h } = setup(); const me = f.addUser('info@example.com'); f.plans.set(me.id, 'unlimited');
  for (let i = 0; i < 5; i++) await save(f, me, 'spoke_result', 'p' + i, D('j' + i));
  const p1 = await ask(h, { action: 'list-builds', limit: 2, before: null }); assert.equal(p1.body.items.length, 2); assert.ok(p1.body.nextBefore);
  const p2 = await ask(h, { action: 'list-builds', limit: 2, before: p1.body.nextBefore }); assert.equal(p2.body.items.length, 2);
  const p3 = await ask(h, { action: 'list-builds', limit: 2, before: p2.body.nextBefore }); assert.equal(p3.body.items.length, 1); assert.equal(p3.body.nextBefore, null);
  assert.equal((await ask(h, { action: 'list-builds', limit: 101 })).code, 400); assert.equal((await ask(h, { action: 'list-builds', before: 'yesterday' })).code, 400);
});
test('wrong or missing secret = 401, env missing = 503, bad action 400, big body 413, GET 405, rate limit 429', async () => {
  const { f, h } = setup(); const me = f.addUser('info@example.com'); f.plans.set(me.id, 'unlimited'); await save(f, me, 'spoke_result', 'a', D('x'));
  for (const s of ['wrong', null, '']) { const r = await ask(h, { action: 'list-builds' }, s); assert.equal(r.code, 401); assert.deepEqual(r.body, { ok: false, error: { code: 'unauthorized', message: 'Not allowed.' } }); }
  assert.equal((await ask(setup({}).h, { action: 'list-builds' })).code, 503);
  assert.equal((await ask(h, { action: 'other' })).code, 400); assert.equal((await ask(h, { action: 'list-builds', before: 'x'.repeat(3000) })).code, 413); assert.equal((await ask(h, {}, SECRET, 'GET')).code, 405);
  let last; for (let i = 0; i < 125; i++) last = await ask(h, { action: 'list-builds' }); assert.equal(last.code, 429);
});
