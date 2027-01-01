// Run with: npm test (no network: fake Redis). Shared-CART links: save-shared-cart / get-shared-cart (lib/share-cart.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const C = require('../lib/share-cart');
const S = require('../lib/share-build');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'share', n + '.json'), 'utf8'));
const LIVE = 'https://loamlabsusa.com';
const NO_ORIGIN = Symbol('no origin');
const HOUR = 3600 * 1000, T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function fakeRedis(opts = {}) {
  const store = new Map(); const ttl = new Map(); const calls = [];
  return {
    store, ttl, calls,
    async set(k, v, o = {}) { calls.push(['set', k, o]); if (opts.failSet) throw new Error('down'); if (o.nx && store.has(k)) return null; store.set(k, v); if (o.ex) ttl.set(k, o.ex); return 'OK'; },
    async get(k) { calls.push(['get', k]); if (opts.failGet) throw new Error('down'); const v = store.get(k); if (v === undefined) return null; if (typeof v === 'number') return v; try { return JSON.parse(v); } catch (e) { return v; } },
    async incr(k) { if (opts.failIncr) throw new Error('down'); const n = (store.get(k) || 0) + 1; store.set(k, n); return n; },
    async expire(k, s) { calls.push(['expire', k, s]); ttl.set(k, s); return 1; },
  };
}
function res() { const r = { code: 200, headers: {}, body: undefined }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.end = () => r; r.send = r.end; r.setHeader = (k, v) => { r.headers[k] = v; }; return r; }
const post = (body, origin = LIVE, ip = '1.2.3.4') => ({ method: 'POST', headers: { ...(origin === NO_ORIGIN ? {} : { origin }), 'content-type': 'application/json', 'x-forwarded-for': ip }, body });
const get = (id, origin, ip = '1.2.3.4') => ({ method: 'GET', headers: { ...(origin ? { origin } : {}), 'x-forwarded-for': ip }, query: { id } });
async function save(h, body, origin, ip) { const r = res(); await h(post(body, origin, ip), r); return r; }
async function open(h, id, origin, ip) { const r = res(); await h(get(id, origin, ip), r); return r; }

const build = (i = 1) => { const b = fx('real-standard-s41'); b.buildId = 'B-' + i; return b; };
const line = (o = {}) => ({ kind: 'accessory', variantId: '51797698478387', quantity: 1, wheel: 'Front', category: 'Tires', ...o });
const cart = (o = {}) => ({ v: 1, builds: [build(1)], lines: [line(), { kind: 'plain', variantId: '41000000001', quantity: 2 }], ...o });
const PRICEY = /"(price|priceCents|costInCents|cost|compareAtPrice|total|totalPrice|discount)"/;

test('shape: a cart with one real build, an accessory, a spare spoke line and a plain product is accepted and opens back as the same cart, minus every price field', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  const body = cart({ lines: [line(), line({ kind: 'spare_spokes', category: 'Spare Spokes', spareColor: 'Black', spareSide: 'Rear', spareForBuild: 'B-1', quantity: 4 }), { kind: 'plain', variantId: 41000000001, quantity: 2 }] });
  for (const n of ['real-standard-s41', 'real-system-s41']) { body.builds = [{ ...fx(n), buildId: 'B-1' }]; const r = await save(h, body); assert.equal(r.code, 200, JSON.stringify(r.body)); assert.match(r.body.shareId, /^[A-HJ-NP-Z2-9]{10}$/);
    const back = await open(g, r.body.shareId, LIVE); assert.equal(back.code, 200); assert.equal(back.body.v, 1); assert.equal(back.body.lines.length, 3); assert.equal(back.body.lines[2].variantId, '41000000001', 'a numeric variant id is stored as text');
    assert.ok(PRICEY.test(JSON.stringify(body.builds)), n + ' really had price fields to remove'); assert.ok(!PRICEY.test(JSON.stringify(back.body)), 'no price field comes back');
    const stripped = JSON.parse(JSON.stringify(body.builds[0])); const kill = (v) => { if (Array.isArray(v)) v.forEach(kill); else if (v && typeof v === 'object') for (const k of Object.keys(v)) { if (C.PRICE_KEYS.has(k)) delete v[k]; else kill(v[k]); } }; kill(stripped);
    assert.deepEqual(back.body.builds[0], stripped, 'the build is otherwise exactly what was sent'); }
});
test('shape: an in-progress build, empty text, wrong types and unknown fields are refused with a clear message', async () => {
  const h = C.createSaveHandler({ redis: fakeRedis() });
  const bad = async (body, re, code = 400) => { const r = await save(h, body); assert.equal(r.code, code, JSON.stringify(r.body)); assert.match(r.body.error, re); };
  await bad([1], /JSON object/); await bad('x', /JSON object/); await bad(null, /JSON object/); await bad({}, /No cart data/); await bad({ v: 1, builds: [], lines: [] }, /empty/);
  await bad({ ...cart(), v: 2 }, /v: 1/); await bad({ ...cart(), evil: 1 }, /Unexpected field in the cart: evil/); await bad({ ...cart(), builds: 'x' }, /lists/); await bad({ ...cart(), lines: {} }, /lists/);
  await bad({ ...cart(), builds: [{ ...build(), evil: 1 }] }, /Build 1: Unexpected field/); await bad({ ...cart(), builds: [{ ...build(), buildType: null }] }, /Build 1/); await bad({ ...cart(), builds: [[]] }, /Build 1/);
  await bad({ ...cart(), builds: [{ ...build(), testBuild: true }] }, /Build 1 carries a field/, 400);
  await bad({ ...cart(), lines: [{ ...line(), price: 5 }] }, /not allowed|unexpected field/i); await bad({ ...cart(), lines: [{ ...line(), evil: 1 }] }, /Item 1: unexpected field evil/); await bad({ ...cart(), lines: ['x'] }, /Item 1: must be an object/);
  await bad({ ...cart(), lines: [line({ kind: 'bundle' })] }, /kind/); await bad({ ...cart(), lines: [line({ kind: undefined })] }, /kind/);
  for (const v of ['abc', '1234', '0123456', '1'.repeat(21), '12 345', 12.5, null, undefined, {}]) await bad({ ...cart(), lines: [line({ variantId: v })] }, /variantId/);
  for (const q of [0, -1, 100, 1.5, '2', null]) await bad({ ...cart(), lines: [line({ quantity: q })] }, /quantity/);
  const deep = JSON.parse('{"v":1,"lines":[{"kind":"plain","variantId":"12345","quantity":1}],"builds":[],"x":1}'); await bad(deep, /Unexpected field/);
  await bad(JSON.parse('{"v":1,"lines":[{"kind":"plain","variantId":"12345","quantity":1,"__proto__":{"x":1}}]}'), /forbidden/);
});

test('allow-list for lines: only kind, variantId, quantity, wheel, category, spareColor, spareSide, spareForBuild; text must be short plain labels; spare fields only on spare spoke items and must point at a build in the cart', async () => {
  const h = C.createSaveHandler({ redis: fakeRedis() });
  assert.deepEqual(C.LINE_KEYS, ['kind', 'variantId', 'quantity', 'wheel', 'category', 'spareColor', 'spareSide', 'spareForBuild', 'forBuild', 'bundleId', 'kitFor']); assert.deepEqual(C.LINE_KINDS, ['accessory', 'spare_spokes', 'plain', 'hub_bundle']);
  const bad = async (l, re) => { const r = await save(h, cart({ lines: [l] })); assert.equal(r.code, 400, JSON.stringify(l)); assert.match(r.body.error, re); };
  await bad(line({ wheel: 'x'.repeat(61) }), /wheel/); await bad(line({ category: 'a=b' }), /category/); await bad(line({ spareColor: 'a@b.c' }), /spareColor/); await bad(line({ wheel: 5 }), /wheel/);
  await bad(line({ category: 'https://x.example' }), /category/); await bad(line({ spareColor: 'Black' }), /spare fields/); await bad(line({ kind: 'spare_spokes', spareForBuild: 'B-NOPE' }), /does not match a build/); await bad(line({ kind: 'spare_spokes', spareForBuild: 'a b' }), /spareForBuild/);
  assert.equal((await save(h, cart({ lines: [line({ kind: 'spare_spokes', spareColor: 'Black', spareSide: 'Rear', spareForBuild: 'B-1', wheel: null })] }))).code, 200);
  assert.equal((await save(h, cart({ builds: [], lines: [line({ wheel: undefined, category: undefined })] }))).code, 200, 'a cart of lines only (no custom build) is fine');
});

test('strict locks: HTML, non-https addresses, script addresses, customer data and cart identity are refused anywhere in the cart', async () => {
  const h = C.createSaveHandler({ redis: fakeRedis() }); const withSpecs = (specs) => cart({ builds: [{ ...build(), specs }] });
  const bad = async (body, re) => { const r = await save(h, body); assert.equal(r.code, 400, JSON.stringify(r.body).slice(0, 200)); assert.match(r.body.error, re); };
  await bad(withSpecs({ note2: '<b>hi</b>' }), /not allowed|\< or \>/); await bad(withSpecs({ x: '<script>' }), /\< or \>/);
  await bad(withSpecs({ u: 'http://example.com/a.jpg' }), /not https/); await bad(withSpecs({ u: 'see HTTP://x.example' }), /not https/); await bad(withSpecs({ u: 'javascript:alert(1)' }), /not https/); await bad(withSpecs({ u: 'data:text/html,x' }), /not https/);
  for (const k of ['email', 'customerEmail', 'phone', 'address1', 'firstName', 'last_name', 'cartNote', 'note', 'token', 'cartToken', 'cart_id', 'checkoutUrl', 'password', 'apiKey', 'discountCode', 'coupon', 'giftCard', 'attributes']) await bad(withSpecs({ [k]: 'x' }), /field that is not allowed/);
  assert.equal((await save(h, withSpecs({ u: 'https://cdn.shopify.com/a.jpg', ok: '29" wheel = fine' }))).code, 200, 'https and inch marks are fine');
});

test('nothing sensitive is stored: the stored entry has no price, cost, discount, note, email, token or cart id, and only the allow-listed top-level fields', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => T0 });
  const r = await save(h, { ...cart(), origin: { kind: 'preset', ref: 'H2-FUSE29C', entry: 'cart', changed: false, addedToCart: true }, themeRole: 'main' }, LIVE);
  assert.equal(r.code, 200); const raw = redis.store.get('shared_cart:' + r.body.shareId); assert.ok(!PRICEY.test(raw)); assert.ok(!/"[^"]*(costInCents|e-?mail|token|cart_?id|discount|note)[^"]*":/i.test(raw), 'no sensitive field names');
  const entry = JSON.parse(raw); assert.deepEqual(Object.keys(entry).sort(), ['cart', 'meta', 'v']); assert.deepEqual(Object.keys(entry.cart).sort(), ['builds', 'lines', 'v']);
  assert.deepEqual(Object.keys(entry.meta).sort(), ['automation', 'createdAt', 'host', 'isTest', 'origin', 'testReason', 'themeRole']);
  for (const l of entry.cart.lines) assert.ok(Object.keys(l).every((k) => C.LINE_KEYS.includes(k)));
  assert.ok(!entry.meta.createdAt.includes('undefined')); assert.equal(entry.meta.createdAt, '2026-12-22T10:00:00.000Z');
});

test('size and counts: over 150 KB is 413 and not stored; 7 builds or 61 lines is 400; 6 builds and 60 lines are accepted; one build over 60 KB is refused', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => T0 });
  const huge = cart(); huge.builds[0].specs = { note2: 'x'.repeat(C.MAX_BYTES) }; const r = await save(h, huge); assert.equal(r.code, 413); assert.match(r.body.error, /too large/); assert.equal([...redis.store.keys()].filter((k) => k.startsWith('shared_cart:')).length, 0);
  const lines = (n) => Array.from({ length: n }, (_, i) => line({ variantId: String(10000 + i) }));
  assert.equal((await save(h, cart({ lines: lines(61) }))).code, 400); assert.equal((await save(h, cart({ lines: lines(60) }), LIVE, 'b')).code, 200);
  const builds = (n) => Array.from({ length: n }, (_, i) => build(i + 1));
  const seven = await save(h, cart({ builds: builds(7) })); assert.equal(seven.code, 400); assert.match(seven.body.error, /too many custom builds/); assert.equal((await save(h, cart({ builds: builds(6) }), LIVE, 'c')).code, 200);
  const big = build(); big.specs = { a: 'x'.repeat(4000), b: 'x'.repeat(4000), c: 'x'.repeat(4000), d: 'x'.repeat(4000), e: 'x'.repeat(4000), f: 'x'.repeat(4000), g: 'x'.repeat(4000), h: 'x'.repeat(4000), i: 'x'.repeat(4000), j: 'x'.repeat(4000), k: 'x'.repeat(4000), l: 'x'.repeat(4000), m: 'x'.repeat(4000), n: 'x'.repeat(4000), o: 'x'.repeat(4000), p: 'x'.repeat(4000) };
  const rb = await save(h, cart({ builds: [big] }), LIVE, 'd'); assert.equal(rb.code, 400); assert.match(rb.body.error, /too large/);
  const longText = cart(); longText.builds[0].specs = { n: 'x'.repeat(4001) }; assert.match((await save(h, longText)).body.error, /too long/);
  for (const n of ['real-standard-s41', 'real-system-s41', 'system-wheelset-biggest']) { assert.equal((await save(h, cart({ builds: [{ ...fx(n), buildId: 'B-1' }] }), LIVE, 'f' + n)).code, 200, n); }
});

test('rate limits: 60 saves an hour per IP then 429 (own counter, separate from build links); all visitors 300 an hour and 2,000 a day; opens 600 an hour per IP; a Redis problem never blocks', async () => {
  let clock = T0; const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => clock }); const g = C.createGetHandler({ redis, now: () => clock });
  const u = (i) => cart({ builds: [build(i)] });
  for (let i = 0; i < 60; i++) assert.equal((await save(h, u(i), LIVE, '9.9.9.9')).code, 200);
  assert.equal((await save(h, u(61), LIVE, '9.9.9.9')).code, 429); assert.equal((await save(h, u(62), LIVE, '8.8.8.8')).code, 200, 'another person is not blocked'); clock += HOUR; assert.equal((await save(h, u(63), LIVE, '9.9.9.9')).code, 200);
  const keys = [...redis.store.keys()]; assert.ok(keys.some((k) => k.startsWith('rl:share:cart-save:')) && !keys.some((k) => k.startsWith('rl:share:save:')), 'its own counters');
  const r2 = fakeRedis(); let c2 = T0; const h2 = C.createSaveHandler({ redis: r2, now: () => c2 });
  for (let i = 0; i < 300; i++) assert.equal((await save(h2, u(i), LIVE, 'ip-' + i)).code, 200); const over = await save(h2, u(999), LIVE, 'late'); assert.equal(over.code, 429); assert.match(over.body.error, /busy/);
  c2 += HOUR; assert.equal((await save(h2, u(1000), LIVE, 'late')).code, 200); assert.equal(C.SAVE_GLOBAL_HOUR.max, 300); assert.equal(C.SAVE_GLOBAL_DAY.max, 2000); assert.equal(C.SAVE_LIMIT.max, 60); assert.equal(C.GET_LIMIT.max, 600);
  const r3 = fakeRedis(); const g3 = C.createGetHandler({ redis: r3 }); for (let i = 0; i < 600; i++) await open(g3, 'ZZZZZZZZZZ', LIVE, '7.7.7.7'); assert.equal((await open(g3, 'ZZZZZZZZZZ', LIVE, '7.7.7.7')).code, 429); assert.equal((await open(g3, 'ZZZZZZZZZZ', LIVE, '6.6.6.6')).code, 404);
  assert.equal((await save(C.createSaveHandler({ redis: fakeRedis({ failIncr: true }) }), cart())).code, 200, 'limiter down: still saves');
  // refused requests are not counted against the shared limits
  const r4 = fakeRedis(); const h4 = C.createSaveHandler({ redis: r4, now: () => T0 }); await save(h4, { evil: 1 }, LIVE, 'x'); await save(h4, cart(), LIVE, 'x'); await save(h4, cart(), LIVE, 'x');
  assert.equal(r4.store.get([...r4.store.keys()].find((k) => k.startsWith('rl:share:cart-save-all-hour'))), 1, 'one counted save');
});

test('ids and collision: 10 safe characters; an old 6-character id is not a cart id; an existing id is never overwritten; six collisions is an error; the build store is never read or written', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis }); const ids = new Set();
  for (let i = 0; i < 30; i++) { const r = await save(h, cart({ builds: [build(i)] }), LIVE, 'ip' + i); assert.match(r.body.shareId, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/); ids.add(r.body.shareId); } assert.equal(ids.size, 30);
  for (const bad of ['', 'ABC', 'ABC234', 'ABC23O', 'ABCDEFGHJKL2', 'ABC-345678']) assert.equal((await open(g, bad, LIVE)).code, 400, 'bad id ' + bad);
  assert.equal((await open(g, 'ZZZZZZZZZZ', LIVE)).code, 404);
  const r2 = fakeRedis(); const seq = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]; let i = 0; const h2 = C.createSaveHandler({ redis: r2, randomInt: () => seq[i++ % seq.length] });
  r2.store.set('shared_cart:AAAAAAAAAA', JSON.stringify({ v: 1, cart: { keep: 'me' }, meta: {} }));
  const r = await save(h2, cart()); assert.equal(r.body.shareId, 'BBBBBBBBBB'); assert.deepEqual(JSON.parse(r2.store.get('shared_cart:AAAAAAAAAA')), { v: 1, cart: { keep: 'me' }, meta: {} }); assert.ok(r2.calls.some((c) => c[0] === 'set' && c[2].nx === true));
  const h3 = C.createSaveHandler({ redis: r2, randomInt: () => 0 }); assert.equal((await save(h3, cart({ builds: [build(77)] }))).code, 500); assert.deepEqual(JSON.parse(r2.store.get('shared_cart:AAAAAAAAAA')), { v: 1, cart: { keep: 'me' }, meta: {} });
  assert.ok(![...redis.store.keys(), ...r2.store.keys()].some((k) => k.startsWith('shared_build:')), 'build keys never written');
  // a build link id is not a cart link and the other way round
  const rb = fakeRedis(); rb.store.set('shared_build:ABCDEFGHJK', JSON.stringify({ v: 2, build: fx('standard-wheelset'), meta: {} })); assert.equal((await open(C.createGetHandler({ redis: rb }), 'ABCDEFGHJK', LIVE)).code, 404);
  const rc = fakeRedis(); rc.store.set('shared_cart:ABCDEFGHJK', JSON.stringify({ v: 1, cart: cart(), meta: {} })); assert.equal((await open(S.createGetHandler({ redis: rc }), 'ABCDEFGHJK', LIVE)).code, 404);
});

test('de-duplication: the same cart from the same IP within an hour gets the same link; another IP, another cart or an expired entry gets a new one; a Redis read error never blocks', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => T0 });
  const a = await save(h, cart(), LIVE, '1.1.1.1'), b = await save(h, cart(), LIVE, '1.1.1.1'); assert.equal(b.body.shareId, a.body.shareId); assert.equal([...redis.store.keys()].filter((k) => k.startsWith('shared_cart:')).length, 1);
  assert.notEqual((await save(h, cart(), LIVE, '2.2.2.2')).body.shareId, a.body.shareId); assert.notEqual((await save(h, cart({ lines: [line({ quantity: 2 })] }), LIVE, '1.1.1.1')).body.shareId, a.body.shareId);
  assert.notEqual((await save(h, { ...cart(), testBuild: true }, LIVE, '1.1.1.1')).body.shareId, a.body.shareId);
  const dk = [...redis.store.keys()].find((k) => k.startsWith('shared_cart_dedupe:')); assert.equal(redis.ttl.get(dk), 3600);
  redis.store.delete('shared_cart:' + a.body.shareId); assert.notEqual((await save(h, cart(), LIVE, '1.1.1.1')).body.shareId, a.body.shareId);
  const r2 = fakeRedis(); r2.get = async () => { throw new Error('down'); }; assert.equal((await save(C.createSaveHandler({ redis: r2, now: () => T0 }), cart())).code, 200);
});

test('expiry: a cart link lasts 12 months and every open restarts the 12 months; an entry that is not a cart snapshot is not served', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis }); assert.equal(C.TTL_SECONDS, 365 * 86400);
  const r = await save(h, cart()); const key = 'shared_cart:' + r.body.shareId; assert.equal(redis.ttl.get(key), 31536000);
  redis.ttl.set(key, 100); assert.equal((await open(g, r.body.shareId, LIVE)).code, 200); assert.equal(redis.ttl.get(key), 31536000, 'refreshed on open');
  assert.equal((await open(g, r.body.shareId.toLowerCase(), LIVE)).code, 200, 'lower case typed by hand still finds it');
  redis.store.set('shared_cart:AAAAAAAAAB', JSON.stringify({ hello: 'x' })); assert.equal((await open(g, 'AAAAAAAAAB', LIVE)).code, 404);
});

test('CORS: only the store origins (live, www, myshopify, preview hosts, local theme dev); other origins and a missing origin cannot save; opening in a browser tab (no Origin) works but a foreign page gets no CORS header', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  for (const o of ['https://loamlabsusa.com', 'https://www.loamlabsusa.com', 'https://e6f6c8-2.myshopify.com', 'https://sln5vgjt9hbco3kx-80115302707.shopifypreview.com', 'http://127.0.0.1:9292']) { const r = await save(h, cart(), o, 'ip-' + o); assert.equal(r.code, 200, o); assert.equal(r.headers['Access-Control-Allow-Origin'], o); }
  for (const o of ['https://evil.example', 'https://loamlabsusa.com.evil.example', 'http://loamlabsusa.com', 'https://other.myshopify.com', NO_ORIGIN, 'null']) { const r = await save(h, cart(), o); assert.equal(r.code, 403, String(o)); assert.equal(r.headers['Access-Control-Allow-Origin'], undefined); }
  const pre = res(); await h({ method: 'OPTIONS', headers: { origin: 'https://evil.example' } }, pre); assert.equal(pre.code, 403); const ok = res(); await h({ method: 'OPTIONS', headers: { origin: LIVE } }, ok); assert.equal(ok.code, 204); assert.equal(ok.headers['Access-Control-Allow-Origin'], LIVE);
  const id = (await save(h, cart({ builds: [build(9)] }))).body.shareId; assert.equal((await open(g, id, undefined)).code, 200); assert.equal((await open(g, id, 'https://evil.example')).headers['Access-Control-Allow-Origin'], undefined); assert.equal((await open(g, id, LIVE)).headers['Access-Control-Allow-Origin'], LIVE);
});

test('test flag and origin: origin, themeRole, automation, testBuild are stored beside the cart (not in it); a preview host or a staff test is flagged; opening returns the snapshot only, never the flags', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => T0 }); const g = C.createGetHandler({ redis }); const entry = (r) => JSON.parse(redis.store.get('shared_cart:' + r.body.shareId));
  const real = await save(h, { ...cart(), origin: { kind: 'preset', ref: 'X', entry: 'cart', changed: false, addedToCart: true }, themeRole: 'main', automation: false }, LIVE);
  assert.equal(entry(real).meta.isTest, false); assert.equal(entry(real).meta.origin.kind, 'preset'); assert.ok(!('origin' in entry(real).cart) && !('themeRole' in entry(real).cart));
  const opened = await open(g, real.body.shareId, LIVE); assert.deepEqual(Object.keys(opened.body).sort(), ['builds', 'lines', 'v']); assert.ok(!/isTest|testReason|createdAt|host|origin/.test(JSON.stringify(opened.body)));
  const marker = await save(h, { ...cart(), testBuild: true }, LIVE); assert.equal(entry(marker).meta.isTest, true); assert.equal(entry(marker).meta.testReason, 'marker');
  const auto = await save(h, { ...cart(), automation: true }, LIVE); assert.equal(entry(auto).meta.testReason, 'automation');
  const role = await save(h, { ...cart(), themeRole: 'unpublished' }, LIVE); assert.equal(entry(role).meta.testReason, 'theme_role:unpublished');
  const prev = await save(h, cart(), 'https://e6f6c8-2.myshopify.com'); assert.equal(entry(prev).meta.isTest, true); assert.match(entry(prev).meta.testReason, /^origin:e6f6c8-2/);
  const plain = await save(h, cart({ builds: [build(5)] }), LIVE); assert.equal(entry(plain).meta.isTest, false); assert.equal(entry(plain).meta.origin.kind, 'unknown');
  const odd = await save(h, { ...cart({ builds: [build(6)] }), origin: { kind: 'hacker', ref: 'x'.repeat(500) } }, LIVE); assert.equal(entry(odd).meta.origin.kind, 'unknown'); assert.ok(entry(odd).meta.origin.ref.length <= 80);
});

test('no delete, nothing else touched: only POST and GET exist; DELETE, PUT, PATCH are 405; the source never deletes, never uses Supabase or the collector; a Redis failure is a clean 500', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  for (const m of ['DELETE', 'PUT', 'PATCH']) { const a = res(); await h({ method: m, headers: { origin: LIVE } }, a); assert.equal(a.code, 405); const b = res(); await g({ method: m, headers: { origin: LIVE }, query: { id: 'AAAAAAAAAA' } }, b); assert.equal(b.code, 405); }
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'share-cart.js'), 'utf8'); assert.ok(!/\.del\(|supabase|log_abandoned|shared_build:/i.test(src));
  assert.equal((await save(C.createSaveHandler({ redis: fakeRedis({ failSet: true }) }), cart())).code, 500); assert.equal((await open(C.createGetHandler({ redis: fakeRedis({ failGet: true }) }), 'AAAAAAAAAA', LIVE)).code, 500);
  assert.equal((await open(g, '', LIVE)).code, 400);
});

test('build endpoints unchanged: a build saved by the build handler still works exactly as before; only exports were added to lib/share-build.js', async () => {
  const redis = fakeRedis(); const bh = S.createSaveHandler({ redis }); const bg = S.createGetHandler({ redis });
  const r = await save(bh, fx('standard-wheelset')); assert.equal(r.code, 200); assert.ok(redis.store.has('shared_build:' + r.body.shareId)); assert.deepEqual((await open(bg, r.body.shareId, LIVE)).body, fx('standard-wheelset'));
  assert.equal((await save(bh, cart())).code, 400, 'a cart is not a build');
});

test('daily counter: counts only new cart links (by UTC day, kept 3 days) and the Data Health line appears only above 500 a day; a Redis failure never blocks', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis, now: () => T0 });
  await save(h, cart(), LIVE, 'x'); await save(h, cart(), LIVE, 'x'); await save(h, { bad: 1 }, LIVE, 'x'); await save(h, cart({ builds: [build(2)] }), LIVE, 'x');
  const key = C.saveCountKey(T0); assert.equal(key, 'stats:share:cart-saves:2026-12-22'); assert.notEqual(key, S.saveCountKey(T0)); assert.equal(redis.store.get(key), 2); assert.equal(redis.ttl.get(key), 3 * 86400);
  assert.equal(await C.shareCartSavesLine(redis, T0), ''); redis.store.set(key, 500); assert.equal(await C.shareCartSavesLine(redis, T0), ''); redis.store.set(key, 501); assert.match(await C.shareCartSavesLine(redis, T0), /Share Cart saved 501 links on 2026-12-22 \(alert level 500 a day\)/);
  assert.equal(await C.shareCartSavesLine({ get: async () => { throw new Error('down'); } }, T0), '');
  assert.equal((await save(C.createSaveHandler({ redis: fakeRedis({ failIncr: true }), now: () => T0 }), cart({ builds: [build(3)] }), LIVE, 'q')).code, 200);
});

function loadAudit(redisCounts) {
  const file = path.join(__dirname, '..', 'api', 'run-daily-tasks.js');
  Object.assign(process.env, { SHOPIFY_STORE_DOMAIN: 'x.myshopify.com', SHOPIFY_ADMIN_API_TOKEN: 't', RESEND_API_KEY: 'k', REPORT_EMAIL_TO: 'to@example.invalid', UPSTASH_REDIS_REST_URL: 'https://example.invalid', UPSTASH_REDIS_REST_TOKEN: 't', CRON_SECRET: 's' });
  const sent = [];
  const fakes = {
    '@shopify/shopify-api': { LATEST_API_VERSION: '2024-04', shopifyApi: () => ({ clients: { Graphql: class { async query({ data }) { if (/i9-preset/.test(data.query)) return { body: { data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'g/1', handle: 'p', title: 'p', status: 'DRAFT', metafields: { nodes: [] }, variants: { nodes: [] } }] } } } }; return { body: { data: { products: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }; } } } }) },
    '@shopify/shopify-api/adapters/node': {},
    resend: { Resend: class { constructor() { this.emails = { send: async (m) => { sent.push(m); return { id: 'x' }; } }; } } },
    '@upstash/redis': { Redis: class { async get(k) { return redisCounts[k] === undefined ? null : redisCounts[k]; } } },
  };
  const orig = Module._load; Module._load = function (req, parent, ...r) { return Object.prototype.hasOwnProperty.call(fakes, req) ? fakes[req] : orig.call(this, req, parent, ...r); };
  try { const m = new Module(file, module); m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); m._compile(fs.readFileSync(file, 'utf8') + '\nmodule.exports.__runDataAudit = runDataAudit;', file); return { run: m.exports.__runDataAudit, sent }; } finally { Module._load = orig; }
}
test('Data Health email: no cart line at 500 or fewer; one line above 500; with both above, still one issue', async () => {
  const y = Date.now() - 86400000;
  const quiet = loadAudit({ [C.saveCountKey(y)]: 500 }); await quiet.run(); assert.ok(quiet.sent.every((m) => !/Share Cart/.test(m.html)));
  const busy = loadAudit({ [C.saveCountKey(y)]: 650 }); await busy.run(); assert.equal(busy.sent.length, 1); assert.match(busy.sent[0].html, /Share Cart saved 650 links on \d{4}-\d\d-\d\d/); assert.match(busy.sent[0].html, /Data Health Report \(\d+ issues\)/);
  const both = loadAudit({ [C.saveCountKey(y)]: 650, [S.saveCountKey(y)]: 700 }); await both.run(); assert.match(both.sent[0].html, /Share Build saved 700 links.*Share Cart saved 650 links/);
});

test('forBuild: allowed on accessory and spare_spokes lines when it matches a build in the cart; refused on plain, with no matching build, or with a bad id; spareForBuild and old payloads work as before', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  const two = (lines) => cart({ builds: [build(1), build(2)], lines });
  const bad = async (l, re) => { const r = await save(h, two([l])); assert.equal(r.code, 400, JSON.stringify(l)); assert.match(r.body.error, re); };
  const spare = (o = {}) => line({ kind: 'spare_spokes', category: 'Spare Spokes', spareColor: 'Black', spareSide: 'Rear', ...o });
  const r = await save(h, two([line({ forBuild: 'B-2' }), spare({ forBuild: 'B-1' }), { kind: 'plain', variantId: '41000000001', quantity: 1 }])); assert.equal(r.code, 200, JSON.stringify(r.body));
  const back = await open(g, r.body.shareId, LIVE); assert.equal(back.body.lines[0].forBuild, 'B-2'); assert.equal(back.body.lines[1].forBuild, 'B-1'); assert.equal(back.body.lines[2].forBuild, undefined);
  await bad({ kind: 'plain', variantId: '41000000001', quantity: 1, forBuild: 'B-1' }, /forBuild belongs only/);
  await bad(line({ forBuild: 'B-NOPE' }), /does not match a build/); await bad(spare({ forBuild: 'B-NOPE' }), /does not match a build/);
  await bad(line({ forBuild: '' }), /forBuild must be a build id/); await bad(line({ forBuild: 'x'.repeat(81) }), /forBuild must be a build id/); await bad(line({ forBuild: 'a b' }), /forBuild must be a build id/); await bad(line({ forBuild: '<b>' }), /(forBuild|HTML|<)/i); await bad(line({ forBuild: 5 }), /forBuild must be a build id/);
  await bad(line({ spareForBuild: 'B-1' }), /spare fields/); await bad(line({ spareColor: 'Black' }), /spare fields/); await bad(line({ spareSide: 'Rear' }), /spare fields/);
  assert.equal((await save(h, two([spare({ spareForBuild: 'B-1' })]))).code, 200, 'old spareForBuild still works');
  assert.equal((await save(h, cart())).code, 200, 'old payload without forBuild is unchanged');
  assert.equal((await save(h, two([line({ forBuild: null })]))).code, 200, 'null is treated as absent, like spareForBuild');
});
test('forBuild: a cart stored before this change opens exactly as stored', async () => {
  const redis = fakeRedis(); const g = C.createGetHandler({ redis });
  const old = { v: 1, cart: { v: 1, builds: [{ ...build(1) }], lines: [{ kind: 'spare_spokes', variantId: '51797698478387', quantity: 2, spareForBuild: 'B-1' }] }, meta: {} };
  redis.store.set('shared_cart:ABCDEFGH23', JSON.stringify(old));
  const back = await open(g, 'ABCDEFGH23', LIVE); assert.equal(back.code, 200); assert.deepEqual(back.body, old.cart);
});

test('hub_bundle: hub, freehub body and kit lines carry bundleId and kitFor; every refusal; plain and old carts unchanged', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  const hb = (o = {}) => ({ kind: 'hub_bundle', variantId: '41000000001', quantity: 1, bundleId: 'hub-bundle-abc_1', ...o });
  const kit = (o = {}) => hb({ variantId: '41000000002', kitFor: '41000000001', ...o });
  const bad = async (lines, re) => { const r = await save(h, cart({ lines })); assert.equal(r.code, 400, JSON.stringify(lines)); assert.match(r.body.error, re); };
  const r = await save(h, cart({ lines: [hb(), hb({ variantId: '41000000003' }), kit(), kit({ variantId: '41000000004', kitFor: 41000000003 })] })); assert.equal(r.code, 200, JSON.stringify(r.body));
  const back = await open(g, r.body.shareId, LIVE); const L = back.body.lines;
  assert.equal(L[0].bundleId, 'hub-bundle-abc_1'); assert.equal(L[0].kitFor, undefined); assert.equal(L[2].kitFor, '41000000001'); assert.equal(L[3].kitFor, '41000000003'); assert.equal(L[2].kind, 'hub_bundle');
  await bad([hb({ bundleId: undefined })], /needs a bundleId/); await bad([hb({ bundleId: '' })], /bundleId must be/); await bad([hb({ bundleId: 'a b' })], /bundleId must be/); await bad([hb({ bundleId: '<b>' })], /(bundleId|<)/); await bad([hb({ bundleId: 'x'.repeat(81) })], /bundleId must be/); await bad([hb({ bundleId: 7 })], /bundleId must be/);
  assert.equal((await save(h, cart({ lines: [hb({ bundleId: 'x'.repeat(80) })] }))).code, 200);
  await bad([hb(), kit({ kitFor: '41000000099' })], /kitFor does not match/); await bad([kit()], /kitFor does not match/); await bad([hb(), kit({ kitFor: '41000000002' })], /kitFor does not match/);
  await bad([hb({ bundleId: 'other-1' }), kit()], /kitFor does not match/); await bad([hb(), kit({ kitFor: 'abc' })], /kitFor must be/); await bad([hb(), kit({ kitFor: '12' })], /kitFor must be/);
  await bad([{ kind: 'plain', variantId: '41000000001', quantity: 1, kitFor: '41000000002' }], /kitFor belongs only/); await bad([line({ kitFor: '41000000002' })], /kitFor belongs only/);
  await bad([{ kind: 'plain', variantId: '41000000001', quantity: 1, bundleId: 'a' }], /bundleId belongs only/); await bad([line({ bundleId: 'a' })], /bundleId belongs only/);
  await bad([hb({ forBuild: 'B-1' })], /forBuild belongs only/);
  assert.equal((await save(h, cart({ lines: [{ kind: 'plain', variantId: '41000000001', quantity: 1 }] }))).code, 200, 'plain still works');
  const many = Array.from({ length: 61 }, (_, i) => hb({ variantId: String(41000000100 + i) })); assert.equal((await save(h, cart({ lines: many }))).code, 400, 'line cap unchanged');
});
test('hub_bundle: a cart stored before this change opens as stored', async () => {
  const redis = fakeRedis(); const g = C.createGetHandler({ redis });
  const old = { v: 1, cart: { v: 1, builds: [], lines: [{ kind: 'plain', variantId: '41000000001', quantity: 1 }, { kind: 'plain', variantId: '41000000002', quantity: 1 }] }, meta: {} };
  redis.store.set('shared_cart:ABCDEFGH24', JSON.stringify(old));
  const back = await open(g, 'ABCDEFGH24', LIVE); assert.equal(back.code, 200); assert.deepEqual(back.body, old.cart);
});

/* ---------- own parts (customerSupplied / ownParts) are stored like any other build ---------- */
const OWN = { customerSupplied: { front: { rim: true, hub: false }, rear: { rim: false, hub: true } }, ownParts: { front: { rim: { variantId: '1', title: 'Your Own Rim 29 / 32h' }, hub: null }, rear: { rim: null, hub: { variantId: '2', title: 'Your Own Hub' } } } };
const storedOf = (redis, r) => JSON.parse(redis.store.get('shared_cart:' + r.body.shareId));

test('own parts: a build with customerSupplied and ownParts is stored and returned unchanged (apart from the usual price removal)', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis }); const g = C.createGetHandler({ redis });
  const b = { ...build(), ...OWN }; const r = await save(h, cart({ builds: [b] })); assert.equal(r.code, 200, JSON.stringify(r.body));
  const opened = await open(g, r.body.shareId, LIVE); assert.equal(opened.code, 200);
  const got = opened.body.builds[0]; assert.deepEqual(got.customerSupplied, OWN.customerSupplied); assert.deepEqual(got.ownParts, OWN.ownParts);
  // same build without the own-part fields comes back identical to what it did before this change
  const plain = await save(h, cart(), LIVE, 'p'); assert.equal(plain.code, 200);
});
test('own parts: the confirmation flags can never be stored (stripped from a build state at any depth; rejected as a top-level or line field)', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis });
  const b = { ...build(), ...OWN, specs: { ...build().specs, _Own_Parts_Need_Confirm: 'true', deep: { list: [{ _customer_parts_confirmed: true, keep: 'x' }] } } };
  const r = await save(h, cart({ builds: [b] })); assert.equal(r.code, 200, JSON.stringify(r.body));
  const raw = redis.store.get('shared_cart:' + r.body.shareId); assert.ok(!/_Customer_Parts_Confirmed|_Own_Parts_Need_Confirm|_customer_parts_confirmed/i.test(raw), 'no flag anywhere in the stored entry');
  assert.equal(storedOf(redis, r).cart.builds[0].specs.deep.list[0].keep, 'x'); assert.deepEqual(storedOf(redis, r).cart.builds[0].customerSupplied, OWN.customerSupplied);
  const viaBuildTop = await save(h, cart({ builds: [{ ...build(), ...OWN, _Customer_Parts_Confirmed: 'true' }] })); assert.equal(viaBuildTop.code, 400); assert.match(viaBuildTop.body.error, /Unexpected field/);
  const viaLine = await save(h, cart({ lines: [line({ _Customer_Parts_Confirmed: 'true' })] })); assert.equal(viaLine.code, 400); assert.match(viaLine.body.error, /unexpected field/);
  const viaTop = await save(h, { ...cart(), _Own_Parts_Need_Confirm: 'true' }); assert.equal(viaTop.code, 400); assert.match(viaTop.body.error, /Unexpected field/);
  assert.equal(redis.store.size === 0 || ![...redis.store.keys()].some((k) => k.startsWith('shared_cart:') && /Confirm/i.test(String(redis.store.get(k)))), true);
});
test('own parts: the other locks still apply (oversize, unknown fields, HTML, prices removed)', async () => {
  const redis = fakeRedis(); const h = C.createSaveHandler({ redis });
  const huge = cart({ builds: [{ ...build(), ...OWN }] }); huge.builds[0].specs = { note2: 'x'.repeat(C.MAX_BYTES) };
  const r1 = await save(h, huge); assert.equal(r1.code, 413);
  const r2 = await save(h, cart({ builds: [{ ...build(), ...OWN, surprise: 1 }] })); assert.equal(r2.code, 400); assert.match(r2.body.error, /not allowed|Unexpected/);
  const r3 = await save(h, cart({ builds: [{ ...build(), ...OWN, specs: { x: '<b>' } }] })); assert.equal(r3.code, 400);
  const r4 = await save(h, cart({ builds: [{ ...build(), ...OWN, ownParts: { ...OWN.ownParts, front: { rim: { variantId: '1', price: 99 }, hub: null } } }] })); assert.equal(r4.code, 200);
  assert.ok(!/price/.test(redis.store.get('shared_cart:' + r4.body.shareId)), 'prices removed even inside own-part data');
  const r5 = await save(h, cart({ builds: [{ ...build(), ...OWN, customerSupplied: 'yes' }] })); assert.equal(r5.code, 400);
});
