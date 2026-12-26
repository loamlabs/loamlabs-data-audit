// Run with: npm test (no network). Bench result v2: a saved spoke result may be one wheel (as before) or a wheelset (front + rear), carries an optional job name and the inputs to reopen it; the unlimited plan has no caps.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBenchHandler } = require('../lib/bench-handler');
const C = require('../lib/bench-config');
const { fakeRedis, fakeSupabase, res, req } = require('./fixtures/bench-fakes');

const ENV = { BENCH_REDIRECT_URL: 'https://loamlabsusa.com/pages/bench' };
function setup() { const f = fakeSupabase(); const handler = createBenchHandler({ supabase: f.supabase, redis: fakeRedis(), env: ENV }); return { f, handler }; }
async function call(h, body, o) { const r = res(); await h(req(body, o), r); return r; }
const add = (h, tok, ref, data, extra = {}) => call(h, { action: 'add', kind: 'spoke_result', ref, data, ...extra }, { token: tok });
const OLD = { position: 'Rear', rim: 'Astral Outback 29" 28h', hub: 'Hope Pro 5 Rear', spoke: 'Sapim CX-Ray', spokeCount: 28, hubType: 'Classic Flange', crossL: 3, crossR: 3, leftMm: 262, rightMm: 260, geoLeftMm: 261.42, geoRightMm: 259.1, tensionRatio: 71, tensionLeftKgf: 85, tensionRightKgf: 120, bracingLeftDeg: 6.2, bracingRightDeg: 9.8, weightG: 1650, erdMm: 601.5 };
const V2 = { ...OLD, rimRef: '51797706670387', hubRef: 'lib:Hope|Pro 5 Rear|6-Bolt|12x148 Boost', spokeRef: 'Sapim CX-Ray', nippleRef: '5179', nipple: 'Sapim Polyax 12mm', nippleHeadHeightMm: 2, washerMm: 0, erdMode: 'erd', nsdMm: 0, asymMm: 0, rimHoleOffsetMm: 0, rimWeightG: 450, hubWeightG: 320, targetTensionKgf: 120, pcdLeftMm: 57, pcdRightMm: 57, flangeLeftMm: 36, flangeRightMm: 18.5, holeDiaMm: 2.6, spOffsetLeftMm: 0, spOffsetRightMm: 0, pairedHub: false, pairedAngleDeg: 0 };
const SET = (extra = {}) => ({ wheel: 'Both', job: 'Smith order 1234', front: { ...V2, position: 'Front' }, rear: { ...V2 }, ...extra });

test('the old single-wheel shape is accepted unchanged', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const r = await add(handler, u.token, 'old1', OLD); assert.equal(r.code, 200); assert.deepEqual(r.body.item.data, OLD);
});
test('a single wheel with the v2 inputs, a wheel word and a trimmed job name is accepted', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const r = await add(handler, u.token, 'one1', { ...V2, wheel: 'Rear', job: '  Jones #77  ', name: 'Jones #77' }); assert.equal(r.code, 200); assert.equal(r.body.item.data.job, 'Jones #77'); assert.equal(r.body.item.data.rimRef, '51797706670387');
});
test('a wheelset (wheel: Both, front + rear) is accepted as ONE item and counts as one result slot', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const r = await add(handler, u.token, 'set1', SET()); assert.equal(r.code, 200); assert.equal(r.body.item.data.wheel, 'Both'); assert.equal(r.body.item.data.front.position, 'Front'); assert.equal(r.body.item.data.rear.leftMm, 262);
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.counts.history, 1);
});
test('a wheelset needs both wheels and lengths on each; extra top-level wheel fields are refused', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal((await add(handler, u.token, 's1', { wheel: 'Both', front: V2 })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 's2', { wheel: 'Both', front: V2, rear: { rim: 'x' } })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 's3', SET({ leftMm: 1 }))).body.error.code, 'bad_request');
});
test('an unknown field is refused (single, wheelset, inside a wheel) and so are prototype keys', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal((await add(handler, u.token, 'u1', { ...OLD, secret: 'x' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 'u2', SET({ extra: 1 }))).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 'u3', SET({ front: { ...V2, bogus: 1 } }))).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 'u4', JSON.parse('{"leftMm":1,"rightMm":2,"__proto__":{"a":1}}'))).body.error.code, 'bad_request');
});
test('wrong types are refused: text number, NaN-like, html in names, control characters', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal((await add(handler, u.token, 't1', { ...OLD, leftMm: '262' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 't2', { ...OLD, pairedHub: 'yes' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 't3', { ...OLD, erdMode: 'other' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 't4', { ...OLD, job: '<b>hi</b>' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 't5', { ...OLD, job: 'a\u0000b' })).body.error.code, 'bad_request');
  assert.equal((await add(handler, u.token, 't6', { ...OLD, rim: 'x'.repeat(101) })).body.error.code, 'too_large');
});
test('job text: trimmed, up to 120 characters, 121 refused, blank means none', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal((await add(handler, u.token, 'j1', { ...OLD, job: 'x'.repeat(120) })).code, 200);
  const long = await add(handler, u.token, 'j2', { ...OLD, job: 'x'.repeat(121) }); assert.equal(long.code, 400); assert.equal(long.body.error.code, 'too_large');
  const blank = await add(handler, u.token, 'j3', { ...OLD, job: '   ' }); assert.equal(blank.code, 200); assert.equal('job' in blank.body.item.data, false);
});
test('size: a wheelset may be up to 4 KB, a single wheel up to 2 KB (checked after cleaning); bigger is refused with too_large', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.equal(C.LIMITS.resultBytes, 2048); assert.equal(C.LIMITS.wheelsetBytes, 4096);
  const okSet = await add(handler, u.token, 'z3', SET()); assert.equal(okSet.code, 200); assert.ok(Buffer.byteLength(JSON.stringify(okSet.body.item.data)) < 4096);
  const keepR = C.LIMITS.resultBytes, keepW = C.LIMITS.wheelsetBytes;
  try {
    C.LIMITS.resultBytes = 300; const one = await add(handler, u.token, 'z1', V2); assert.equal(one.code, 413); assert.equal(one.body.error.code, 'too_large');
    C.LIMITS.wheelsetBytes = 300; const set = await add(handler, u.token, 'z2', SET()); assert.equal(set.code, 413); assert.equal(set.body.error.code, 'too_large');
  } finally { C.LIMITS.resultBytes = keepR; C.LIMITS.wheelsetBytes = keepW; }
  const biggest = { ...V2, rim: 'r'.repeat(100), hub: 'h'.repeat(100), spoke: 's'.repeat(100), nipple: 'n'.repeat(100), rimRef: 'a'.repeat(120), hubRef: 'b'.repeat(120), spokeRef: 'c'.repeat(120), nippleRef: 'd'.repeat(120), rimManual: 'm'.repeat(100), hubManual: 'k'.repeat(100) };
  assert.equal((await add(handler, u.token, 'z4', SET({ front: biggest, rear: biggest }))).code, 200, 'the longest allowed text in every field still fits');
});
test('free caps are unchanged (6 / 3 / 3 / 20) and me says unlimited: false', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  assert.deepEqual(C.PLANS.free.caps, { part: 6, build: 3, custom: 3, history: 20 });
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.unlimited, false); assert.deepEqual(me.body.caps, { part: 6, build: 3, custom: 3, history: 20 });
});
test('the unlimited plan: me shows caps null and unlimited true; nothing is refused past the free limits; spoke results are not retired', async () => {
  const { handler, f } = setup(); const u = f.addUser('info@example.com'); f.plans.set(u.id, 'unlimited');
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.plan, 'unlimited'); assert.equal(me.body.unlimited, true); assert.deepEqual(me.body.caps, { part: null, build: null, custom: null, history: null });
  for (let i = 0; i < 12; i++) assert.equal((await call(handler, { action: 'add', kind: i % 2 ? 'rim' : 'hub', ref: 'p' + i }, { token: u.token })).code, 200);
  for (let i = 0; i < 25; i++) assert.equal((await add(handler, u.token, 'r' + i, i % 2 ? SET() : OLD)).code, 200);
  for (let i = 0; i < 5; i++) assert.equal((await call(handler, { action: 'add', kind: 'custom_part', ref: 'c' + i, data: { name: 'c' + i } }, { token: u.token })).code, 200);
  const me2 = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me2.body.counts.part, 12); assert.equal(me2.body.counts.history, 25); assert.equal(me2.body.counts.custom, 5);
});
test('rate limits still apply to the unlimited plan', async () => {
  const { handler, f } = setup(); const u = f.addUser('info@example.com'); f.plans.set(u.id, 'unlimited');
  let last; for (let i = 0; i < C.LIMITS.perIpHour + 1; i++) last = await call(handler, { action: 'me' }, { token: u.token });
  assert.equal(last.code, 429);
});
test('list is paged: a few hundred items come back as pages with nextBefore; limit is checked; export pages with nextAfter', async () => {
  const { handler, f } = setup(); const u = f.addUser('info@example.com'); f.plans.set(u.id, 'unlimited');
  for (let i = 0; i < 260; i++) f.supabase.store.insert('', { user_id: u.id, kind: 'spoke_result', ref: 'b' + i, note: null, data: OLD });
  const p1 = await call(handler, { action: 'list', kind: 'spoke_result', limit: 100 }, { token: u.token }); assert.equal(p1.body.items.length, 100); assert.ok(p1.body.nextBefore);
  const p2 = await call(handler, { action: 'list', kind: 'spoke_result', limit: 100, before: p1.body.nextBefore }, { token: u.token }); assert.equal(p2.body.items.length, 100); assert.notEqual(p2.body.items[0].id, p1.body.items[0].id);
  const p3 = await call(handler, { action: 'list', kind: 'spoke_result', limit: 100, before: p2.body.nextBefore }, { token: u.token }); assert.equal(p3.body.items.length, 60); assert.equal(p3.body.nextBefore, null);
  const all = await call(handler, { action: 'list' }, { token: u.token }); assert.equal(all.body.items.length, 260); assert.equal(all.body.nextBefore, null);
  assert.equal((await call(handler, { action: 'list', limit: 501 }, { token: u.token })).code, 400);
  assert.equal((await call(handler, { action: 'list', before: 'yesterday' }, { token: u.token })).code, 400);
  const ex = await call(handler, { action: 'export' }, { token: u.token }); assert.equal(ex.body.items.length, 260); assert.equal(ex.body.nextAfter, null);
});
