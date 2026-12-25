// Run with: npm test (no network). The calculator "Build this wheel with LoamLabs" seed saved through the normal share handler.
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/share-build');
const SEED = require('../lib/share-seed');

const LIVE = 'https://loamlabsusa.com';
function fakeRedis() {
  const store = new Map(); const ttl = new Map();
  return { store, ttl,
    async set(k, v, o = {}) { if (o.nx && store.has(k)) return null; store.set(k, v); if (o.ex) ttl.set(k, o.ex); return 'OK'; },
    async get(k) { const v = store.get(k); if (v === undefined) return null; if (typeof v === 'number') return v; try { return JSON.parse(v); } catch (e) { return v; } },
    async incr(k) { const n = (store.get(k) || 0) + 1; store.set(k, n); return n; },
    async expire(k, s) { ttl.set(k, s); return 1; } };
}
function res() { const r = { code: 200, headers: {}, body: undefined }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; r.setHeader = (k, v) => { r.headers[k] = v; }; return r; }
const post = (body, ip = '1.2.3.4', origin = LIVE) => ({ method: 'POST', headers: { origin, 'x-forwarded-for': ip }, body });
async function save(h, body, ip, origin) { const r = res(); await h(post(body, ip, origin), r); return r; }
const wheelSet = () => ({ kind: 'seed', seedVersion: 1, buildType: 'Wheel Set', front: { rimVariantId: '53629960519987', hubVariantId: '53698761163059', spokeCount: 28 }, rear: { rimVariantId: 53629960519988, hubVariantId: '53698761163060', spokeCount: '32' }, spokeHint: 'sapim-race' });

test('a good seed is saved through the normal handler, ids normalized to text, counts to numbers, opened by the normal get handler', async () => {
  const redis = fakeRedis(); const h = S.createSaveHandler({ redis }); const g = S.createGetHandler({ redis });
  const r = await save(h, wheelSet()); assert.equal(r.code, 200); assert.match(r.body.shareId, /^[A-Z0-9]{10}$/);
  assert.equal(redis.ttl.get('shared_build:' + r.body.shareId), S.TTL_SECONDS, 'same 12-month expiry');
  const o = res(); await g({ method: 'GET', headers: {}, query: { id: r.body.shareId } }, o);
  assert.deepEqual(o.body, { kind: 'seed', seedVersion: 1, buildType: 'Wheel Set', front: { rimVariantId: '53629960519987', hubVariantId: '53698761163059', spokeCount: 28 }, rear: { rimVariantId: '53629960519988', hubVariantId: '53698761163060', spokeCount: 32 }, spokeHint: 'sapim-race' });
});
test('single position seeds: Front needs front only, Rear needs rear only; spokeHint and spokeCount may be left out', async () => {
  const h = S.createSaveHandler({ redis: fakeRedis() });
  const f = await save(h, { kind: 'seed', seedVersion: 1, buildType: 'Front', front: { rimVariantId: '111111', hubVariantId: '222222' } }); assert.equal(f.code, 200);
  const bad = await save(h, { kind: 'seed', seedVersion: 1, buildType: 'Front', front: { rimVariantId: '111111', hubVariantId: '222222' }, rear: { rimVariantId: '1', hubVariantId: '2' } }); assert.equal(bad.code, 400);
  const miss = await save(h, { kind: 'seed', seedVersion: 1, buildType: 'Wheel Set', front: { rimVariantId: '111111', hubVariantId: '222222' } }); assert.equal(miss.code, 400); assert.match(miss.body.error, /rear is missing/);
});
test('bad input is refused with 400 and nothing is stored: unknown fields, bad ids, bad counts, unknown spoke, HTML, bad key names, wrong version', async () => {
  const redis = fakeRedis(); const h = S.createSaveHandler({ redis });
  const mk = (f) => { const s = wheelSet(); f(s); return s; };
  const cases = [
    mk((s) => { s.extra = 1; }), mk((s) => { s.front.note = 'x'; }), mk((s) => { s.front.rimVariantId = 'abc'; }), mk((s) => { s.front.hubVariantId = null; }), mk((s) => { s.front.rimVariantId = 1.5; }),
    mk((s) => { s.front.spokeCount = 7; }), mk((s) => { s.rear.spokeCount = 99; }), mk((s) => { s.rear.spokeCount = 'many'; }), mk((s) => { s.spokeHint = 'dt-aerolite'; }), mk((s) => { s.spokeHint = '<b>'; }),
    mk((s) => { s.seedVersion = 2; }), mk((s) => { s.buildType = 'Pair'; }), mk((s) => { s.kind = 'build'; }), mk((s) => { s.front = []; }),
    JSON.parse('{"kind":"seed","seedVersion":1,"buildType":"Front","front":{"rimVariantId":"111111","hubVariantId":"222222"},"__proto__":{"x":1},"constructor":1}'),
  ];
  for (const c of cases) { const r = await save(h, c); assert.equal(r.code, 400, JSON.stringify(c).slice(0, 80)); }
  assert.equal([...redis.store.keys()].filter((k) => k.startsWith('shared_build:')).length, 0);
});
test('a normal build with a kind field is refused (kind is only for seeds); normal builds still save', async () => {
  const h = S.createSaveHandler({ redis: fakeRedis() });
  assert.equal((await save(h, { step: 1, buildType: null, components: {}, specs: {}, kind: 'seed' })).code, 400);
  assert.equal((await save(h, { step: 1, buildType: null, components: {}, specs: {} })).code, 200);
});
test('size cap: a seed over 2 KB gets 413 (even padded with ids), well under the 60 KB cap for builds', async () => {
  const h = S.createSaveHandler({ redis: fakeRedis() });
  const big = wheelSet(); big.pad = 'x'.repeat(3000);
  assert.equal((await save(h, big)).code, 413);
  assert.ok(Buffer.byteLength(JSON.stringify(wheelSet())) < 400);
  assert.equal(SEED.SEED_MAX_BYTES, 2048);
});
test('same limits as share links: 60 saves per IP per hour then 429; same seed twice from one IP gets the same link; wrong origin gets 403', async () => {
  const redis = fakeRedis(); const h = S.createSaveHandler({ redis, now: () => Date.UTC(2026, 11, 26, 10) });
  const a = await save(h, wheelSet(), '7.7.7.7'), b = await save(h, wheelSet(), '7.7.7.7'); assert.equal(b.body.shareId, a.body.shareId);
  for (let i = 0; i < 59; i++) { const s = wheelSet(); s.front.spokeCount = 12 + (i % 36); s.rear.spokeCount = 12 + ((i * 7) % 36); s.front.rimVariantId = String(100000 + i); await save(h, s, '7.7.7.7'); }
  assert.equal((await save(h, { ...wheelSet(), spokeHint: null }, '7.7.7.7')).code, 429);
  assert.equal((await save(h, wheelSet(), '8.8.8.8', 'https://evil.example')).code, 403);
});
test('normalizeVariantId: text, number, gid; rejects short, negative, text and unsafe numbers', () => {
  const n = SEED.normalizeVariantId;
  assert.equal(n('53629960519987'), '53629960519987'); assert.equal(n(53629960519987), '53629960519987'); assert.equal(n('gid://shopify/ProductVariant/53629960519987'), '53629960519987'); assert.equal(n(' 53629960519987 '), '53629960519987');
  for (const bad of [null, undefined, '', 'abc', '12', -5, 0, 1.5, 1e300, {}, [], '5362996051998x']) assert.equal(n(bad), null);
});
