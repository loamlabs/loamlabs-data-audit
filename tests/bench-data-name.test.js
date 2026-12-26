// Run with: npm test (no network). My Component Bench: a saved rim, hub or build may carry data = { name } (its readable name), and nothing else, under the same data limits as every other kind.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBenchHandler } = require('../lib/bench-handler');
const C = require('../lib/bench-config');
const { fakeRedis, fakeSupabase, res, req } = require('./fixtures/bench-fakes');

const ENV = { BENCH_REDIRECT_URL: 'https://loamlabsusa.com/pages/bench' };
function setup() { const f = fakeSupabase(); const handler = createBenchHandler({ supabase: f.supabase, redis: fakeRedis(), env: ENV }); return { f, handler }; }
async function call(h, body, o) { const r = res(); await h(req(body, o), r); return r; }
const add = (h, tok, kind, ref, extra = {}) => call(h, { action: 'add', kind, ref, ...extra }, { token: tok });
const KINDS = [['rim', '51797706670387'], ['hub', 'lib:Hope|Pro 5 Rear|6-Bolt|12x148 Boost'], ['build', 'K7Q2M9XAPB']];

test('the contract: rim, hub and build take data.name; custom_part and spoke_result are as before', () => {
  for (const [k] of KINDS) assert.equal(C.KINDS[k].data, 'name', k);
  assert.equal(C.KINDS.custom_part.data, 'required'); assert.equal(C.KINDS.spoke_result.data, 'spoke_result');
});
test('a rim, hub and build can be saved with their name; the name comes back in the item, the list and the export', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  for (const [k, ref] of KINDS) { const r = await add(handler, u.token, k, ref, { data: { name: '  Astral Outback 29" 28h  ' }, note: 'for the hardtail' }); assert.equal(r.code, 200, k); assert.deepEqual(r.body.item.data, { name: 'Astral Outback 29" 28h' }, 'trimmed'); assert.equal(r.body.item.note, 'for the hardtail', 'the note stays a separate field'); }
  const list = await call(handler, { action: 'list' }, { token: u.token }); assert.equal(list.body.items.length, 3); assert.ok(list.body.items.every((i) => i.data && i.data.name === 'Astral Outback 29" 28h'));
  const ex = await call(handler, { action: 'export' }, { token: u.token }); assert.ok(ex.body.items.every((i) => i.data && i.data.name));
});
test('data stays optional for these kinds: no data = no data, as before', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  for (const [k, ref] of KINDS) { const r = await add(handler, u.token, k, ref); assert.equal(r.code, 200, k); assert.equal(r.body.item.data, null); }
});
test('only data.name is accepted: any other key, an empty or non-text name, or an empty object is refused', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  for (const [k, ref] of KINDS) {
    const code = async (data) => (await add(handler, u.token, k, ref, { data })).body.error.code;
    assert.equal(await code({ a: 1 }), 'bad_request', k + ' other key'); assert.equal(await code({ name: 'x', erd: 600 }), 'bad_request', k + ' extra key'); assert.equal(await code({}), 'bad_request', k + ' empty object');
    assert.equal(await code({ name: '' }), 'bad_request'); assert.equal(await code({ name: '   ' }), 'bad_request'); assert.equal(await code({ name: 5 }), 'bad_request'); assert.equal(await code({ name: ['x'] }), 'bad_request'); assert.equal(await code({ name: { a: 1 } }), 'bad_request');
    assert.equal(await code('text'), 'bad_request', k + ' not an object'); assert.equal(await code([1]), 'bad_request');
  }
  assert.equal(f.rows.length, 0, 'nothing was stored by any refused call');
});
test('the same limits as the other data fields: 200 characters, no control characters, no poisoned keys, 2048 bytes', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const code = async (data) => (await add(handler, u.token, 'rim', 'r1', { data })).body.error.code;
  assert.equal((await add(handler, u.token, 'rim', 'r-ok', { data: { name: 'n'.repeat(200) } })).code, 200, '200 characters is allowed');
  assert.equal(await code({ name: 'n'.repeat(201) }), 'bad_request'); assert.equal(await code({ name: 'a\nb' }), 'bad_request'); assert.equal(await code({ name: 'a\u0000b' }), 'bad_request');
  assert.equal(await code(JSON.parse('{"name":"a","__proto__":{"x":1}}')), 'bad_request'); assert.equal(await code(JSON.parse('{"__proto__":{"name":"a"}}')), 'bad_request');
  const big = { name: 'n' }; for (let i = 0; i < 20; i++) big['k' + i] = 'v'.repeat(150); assert.equal(await code(big), 'too_large', 'the size check still comes first');
  assert.equal(C.LIMITS.dataStringChars, 200); assert.equal(C.LIMITS.dataBytes, 2048);
});
test('saving the same thing again is free and keeps the first row (the name is not overwritten); caps and refs work as before', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const a = await add(handler, u.token, 'rim', '51797706670387', { data: { name: 'First name' } }); assert.equal(a.body.existing, false);
  const b = await add(handler, u.token, 'rim', '51797706670387', { data: { name: 'Second name' } }); assert.equal(b.code, 200); assert.equal(b.body.existing, true); assert.equal(b.body.item.data.name, 'First name'); assert.equal(f.rows.length, 1);
  for (let i = 2; i <= 6; i++) assert.equal((await add(handler, u.token, i % 2 ? 'rim' : 'hub', 'ref' + i, { data: { name: 'Part ' + i } })).code, 200);
  const over = await add(handler, u.token, 'hub', 'ref7', { data: { name: 'Part 7' } }); assert.equal(over.code, 409); assert.equal(over.body.error.code, 'cap_reached'); assert.equal(over.body.error.group, 'part');
  assert.equal((await add(handler, u.token, 'build', 'not a share id', { data: { name: 'x' } })).body.error.code, 'bad_request', 'a build still needs a share id');
});
test('other kinds are untouched: a custom part still needs its name AND may carry numbers; a spoke result still needs data', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal((await add(handler, u.token, 'custom_part', 'c1', { data: { name: 'My rim', erd: 601.5 } })).code, 200);
  assert.equal((await add(handler, u.token, 'custom_part', 'c2', { data: { erd: 600 } })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 'spoke_result', 's1')).body.error.code, 'bad_request'); assert.equal((await add(handler, u.token, 'spoke_result', 's2', { data: { leftMm: 262, rightMm: 260 } })).code, 200);
});
test('one person cannot see or change another person\'s named items (the wall is unchanged)', async () => {
  const { handler, f } = setup(); const a = f.addUser('a@example.com'), b = f.addUser('b@example.com');
  const r = await add(handler, a.token, 'rim', 'r1', { data: { name: 'Mine' } }); assert.equal(r.code, 200);
  const list = await call(handler, { action: 'list' }, { token: b.token }); assert.equal(list.body.items.length, 0);
  assert.equal((await call(handler, { action: 'delete', id: r.body.item.id }, { token: b.token })).body.error.code, 'not_found');
});
