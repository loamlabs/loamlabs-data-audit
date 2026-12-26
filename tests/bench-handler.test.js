// Run with: npm test (no network). My Component Bench handler: origin, sign-in email limits, caps, soft delete, export, hard delete.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBenchHandler } = require('../lib/bench-handler');
const C = require('../lib/bench-config');
const { fakeRedis, fakeSupabase, res, req } = require('./fixtures/bench-fakes');

const ENV = { BENCH_REDIRECT_URL: 'https://loamlabsusa.com/pages/bench' };
function setup(opts = {}) { const f = fakeSupabase(); const redis = fakeRedis(opts.redis); const handler = createBenchHandler({ supabase: f.supabase, redis, env: { ...ENV, ...(opts.env || {}) } }); return { f, redis, handler }; }
async function call(h, body, o) { const r = res(); await h(req(body, o), r); return r; }
const add = (h, tok, kind, ref, extra = {}) => call(h, { action: 'add', kind, ref, ...extra }, { token: tok });

test('only loamlabsusa.com may call it; preflight, wrong method and unknown actions are refused', async () => {
  const { handler } = setup();
  const bad = await call(handler, { action: 'me' }, { origin: 'https://evil.example' }); assert.equal(bad.code, 403); assert.equal(bad.body.error.code, 'forbidden_origin'); assert.equal(bad.headers['Access-Control-Allow-Origin'], undefined);
  const ok = res(); await handler(req(undefined, { method: 'OPTIONS' }), ok); assert.equal(ok.code, 204); assert.equal(ok.headers['Access-Control-Allow-Origin'], 'https://loamlabsusa.com'); assert.match(ok.headers['Access-Control-Allow-Headers'], /Authorization/);
  const pre = res(); await handler(req(undefined, { method: 'OPTIONS', origin: 'https://evil.example' }), pre); assert.equal(pre.code, 403);
  const g = res(); await handler(req(undefined, { method: 'GET' }), g); assert.equal(g.code, 405);
  assert.equal((await call(handler, { action: 'nope' })).body.error.code, 'bad_request');
  assert.equal((await call(handler, { action: 'toString' })).body.error.code, 'bad_request', 'inherited names are not actions');
  assert.equal((await call(handler, 'text')).code, 400);
});
test('every action except request-link and refresh needs a valid token', async () => {
  const { handler } = setup();
  for (const a of ['me', 'list', 'add', 'update-note', 'delete', 'export', 'delete-all']) { const r = await call(handler, { action: a }); assert.equal(r.code, 401, a); assert.equal(r.body.error.code, 'auth_required'); }
  const r = await call(handler, { action: 'me' }, { token: 'a'.repeat(40) }); assert.equal(r.code, 401); assert.equal(r.body.error.code, 'invalid_token');
});
test('request-link: sends to the fixed redirect only, never to a client-chosen one, with the same answer for any address', async () => {
  const { handler, f } = setup();
  const r = await call(handler, { action: 'request-link', email: ' Rider@Example.COM ', redirectTo: 'https://evil.example' }); assert.equal(r.code, 200); assert.deepEqual(r.body, { ok: true, sent: true });
  assert.deepEqual(f.sent, [{ email: 'rider@example.com', redirectTo: 'https://loamlabsusa.com/pages/bench' }]);
  assert.equal((await call(handler, { action: 'request-link', email: 'not-an-email' })).body.error.code, 'bad_request');
  assert.equal((await call(handler, { action: 'request-link' })).code, 400);
  assert.equal(f.sent.length, 1);
});
test('request-link limits: 3 per address per hour, 10 per network per hour, 80 for everyone per day; the address is never in a limit key', async () => {
  const a = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call(a.handler, { action: 'request-link', email: 'one@example.com' }, { ip: '1.1.1.1' })).code, 200);
  const r4 = await call(a.handler, { action: 'request-link', email: 'one@example.com' }, { ip: '1.1.1.1' }); assert.equal(r4.code, 429); assert.equal(r4.body.error.code, 'rate_limited'); assert.equal(r4.body.error.retryAfterSeconds, 3600); assert.equal(a.f.sent.length, 3);
  assert.ok([...a.redis.store.keys()].every((k) => !k.includes('one@example.com')));
  const b = setup();
  for (let i = 0; i < 10; i++) assert.equal((await call(b.handler, { action: 'request-link', email: 'p' + i + '@example.com' }, { ip: '2.2.2.2' })).code, 200);
  assert.equal((await call(b.handler, { action: 'request-link', email: 'p10@example.com' }, { ip: '2.2.2.2' })).code, 429);
  assert.equal((await call(b.handler, { action: 'request-link', email: 'p10@example.com' }, { ip: '3.3.3.3' })).code, 200, 'another network is not blocked');
  const g = setup(); let sent = 0, blocked = 0;
  for (let i = 0; i < 85; i++) { const r = await call(g.handler, { action: 'request-link', email: 'g' + i + '@example.com' }, { ip: '10.0.' + Math.floor(i / 9) + '.' + (i % 9) }); if (r.code === 200) sent++; else { blocked++; assert.equal(r.code, 429); } }
  assert.equal(sent, 80); assert.equal(blocked, 5);
});
test('request-link fails closed when the limiter or the redirect setting is missing (no unlimited emails)', async () => {
  const a = setup({ redis: { broken: true } }); const r = await call(a.handler, { action: 'request-link', email: 'x@example.com' }); assert.equal(r.code, 503); assert.equal(a.f.sent.length, 0);
  const b = setup({ env: { BENCH_REDIRECT_URL: '' } }); assert.equal((await call(b.handler, { action: 'request-link', email: 'x@example.com' })).code, 503);
  const c = setup({ redis: { broken: true } }); const u = c.f.addUser('a@example.com'); assert.equal((await call(c.handler, { action: 'me' }, { token: u.token })).code, 200, 'everything else lets a signed-in person through');
});
test('refresh hands back new tokens or a clear sign-in-again error', async () => {
  const { handler } = setup();
  const ok = await call(handler, { action: 'refresh', refreshToken: 'good-refresh' }); assert.equal(ok.code, 200); assert.equal(ok.body.accessToken, 'new-access-token-0000000000');
  const bad = await call(handler, { action: 'refresh', refreshToken: 'used-up' }); assert.equal(bad.code, 401); assert.equal(bad.body.error.code, 'invalid_token');
});
test('free caps: 6 parts (rims and hubs together), 3 builds, 3 custom parts; the error names the group, limit and plan', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  for (let i = 1; i <= 3; i++) assert.equal((await add(handler, u.token, 'rim', '5179770667038' + i)).code, 200);
  for (let i = 1; i <= 3; i++) assert.equal((await add(handler, u.token, 'hub', '5170257952798' + i)).code, 200);
  const over = await add(handler, u.token, 'hub', '51702579527999'); assert.equal(over.code, 409); assert.deepEqual(over.body.error, { code: 'cap_reached', message: over.body.error.message, group: 'part', limit: 6, used: 6, plan: 'free' });
  for (let i = 0; i < 3; i++) assert.equal((await add(handler, u.token, 'build', 'ABCDEFGH2' + i)).code, 200);
  assert.equal((await add(handler, u.token, 'build', 'ABCDEFGH29')).body.error.code, 'cap_reached');
  for (let i = 0; i < 3; i++) assert.equal((await add(handler, u.token, 'custom_part', 'mine' + i, { data: { name: 'My rim ' + i, erd: 600 + i } })).code, 200);
  const c4 = await add(handler, u.token, 'custom_part', 'mine9', { data: { name: 'x' } }); assert.equal(c4.code, 409); assert.equal(c4.body.error.group, 'custom');
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.deepEqual(me.body.counts, { part: 6, custom: 3, build: 3, history: 0 }); assert.deepEqual(me.body.caps, C.PLANS.free.caps); assert.equal(me.body.plan, 'free');
});
test('saving the same thing twice returns the existing row and uses no space; a deleted item frees its slot', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const a = await add(handler, u.token, 'rim', '51797706670387', { note: 'first' }); const b = await add(handler, u.token, 'rim', '51797706670387'); assert.equal(b.body.existing, true); assert.equal(b.body.item.id, a.body.item.id); assert.equal(f.rows.length, 1);
  for (let i = 0; i < 5; i++) await add(handler, u.token, 'hub', 'h' + i);
  assert.equal((await add(handler, u.token, 'hub', 'h9')).code, 409);
  assert.equal((await call(handler, { action: 'delete', id: a.body.item.id }, { token: u.token })).code, 200);
  assert.equal((await add(handler, u.token, 'hub', 'h9')).code, 200, 'the slot is free again');
  assert.ok(f.rows.find((r) => r.id === a.body.item.id).deleted_at, 'soft delete keeps the row for now');
});
test('the paid plan is a setting, not code: a paid profile gets the paid caps, an unknown plan name is treated as free', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com'); await f.supabase.store.ensurePlan(u.id);
  f.plans.set(u.id, 'paid'); for (let i = 0; i < 7; i++) assert.equal((await add(handler, u.token, 'rim', 'r' + i)).code, 200);
  assert.equal((await call(handler, { action: 'me' }, { token: u.token })).body.caps.part, 100);
  f.plans.set(u.id, 'platinum'); const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.plan, 'free'); assert.equal(me.body.caps.part, 6);
});
test('saved builds (spoke results) are a hard limit of 3: the 4th is refused with cap_reached and nothing is retired', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  for (let i = 0; i < 3; i++) assert.equal((await add(handler, u.token, 'spoke_result', 'calc' + i, { data: { leftMm: 291, rightMm: 289 } })).code, 200);
  const over = await add(handler, u.token, 'spoke_result', 'calc3', { data: { leftMm: 291, rightMm: 289 } });
  assert.equal(over.code, 409); assert.deepEqual(over.body.error, { code: 'cap_reached', message: 'You have 3 of 3 saved builds. Delete one to save another.', group: 'history', limit: 3, used: 3, plan: 'free' });
  const list = await call(handler, { action: 'list', kind: 'spoke_result' }, { token: u.token }); assert.equal(list.body.items.length, 3); assert.ok(['calc0', 'calc1', 'calc2'].every((r) => list.body.items.some((x) => x.ref === r)), 'nothing was retired');
  const dup = await add(handler, u.token, 'spoke_result', 'calc1', { data: { leftMm: 1, rightMm: 2 } }); assert.equal(dup.code, 200); assert.equal(dup.body.existing, true, 'saving the same thing again is allowed at the cap');
  const del = await call(handler, { action: 'delete', id: list.body.items[0].id }, { token: u.token }); assert.equal(del.code, 200);
  assert.equal((await add(handler, u.token, 'spoke_result', 'calc4', { data: { leftMm: 291, rightMm: 289 } })).code, 200, 'after a delete there is room again');
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.caps.history, 3); assert.equal(me.body.counts.history, 3);
});
test('a wheelset counts as one saved build; saved cart builds keep their own cap and wording', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const W = (p) => ({ wheel: 'Both', front: { leftMm: 290, rightMm: 288, position: 'Front' }, rear: { leftMm: 262, rightMm: 260, position: 'Rear' }, job: p });
  for (let i = 0; i < 3; i++) assert.equal((await add(handler, u.token, 'spoke_result', 'set' + i, { data: W('j' + i) })).code, 200);
  assert.equal((await add(handler, u.token, 'spoke_result', 'set3', { data: W('j3') })).body.error.code, 'cap_reached');
  for (const ref of ['K7Q2M9XAPB', 'K7Q2M9XAPC', 'K7Q2M9XAPD']) assert.equal((await call(handler, { action: 'add', kind: 'build', ref }, { token: u.token })).code, 200);
  const cart = await call(handler, { action: 'add', kind: 'build', ref: 'K7Q2M9XAPE' }, { token: u.token }); assert.equal(cart.code, 409); assert.equal(cart.body.error.group, 'build'); assert.equal(cart.body.error.message, 'You have 3 of 3 saved cart builds. Delete one to save another.');
});
test('the unlimited plan is not capped on saved builds', async () => {
  const { handler, f } = setup(); const u = f.addUser('info@example.com'); f.plans.set(u.id, 'unlimited');
  for (let i = 0; i < 8; i++) assert.equal((await add(handler, u.token, 'spoke_result', 'c' + i, { data: { leftMm: 291, rightMm: 289 } })).code, 200);
  const list = await call(handler, { action: 'list', kind: 'spoke_result' }, { token: u.token }); assert.equal(list.body.items.length, 8);
});
test('input checks: kinds, refs, notes, data size and shape, share ids, keys that could poison objects', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com'); const t = u.token;
  const code = async (b) => (await add(handler, t, b.kind, b.ref, b.x || {})).body.error.code;
  assert.equal(await code({ kind: 'shoes', ref: 'x' }), 'unknown_kind');
  assert.equal(await code({ kind: 'rim', ref: '' }), 'bad_request');
  assert.equal(await code({ kind: 'rim', ref: 'x'.repeat(201) }), 'too_large');
  assert.equal(await code({ kind: 'rim', ref: 'a\nb' }), 'bad_request');
  assert.equal(await code({ kind: 'rim', ref: 'ok', x: { note: 'n'.repeat(501) } }), 'too_large');
  assert.equal(await code({ kind: 'rim', ref: 'ok', x: { data: { a: 1 } } }), 'bad_request', 'rims take only data.name');
  assert.equal(await code({ kind: 'build', ref: 'not a share id' }), 'bad_request');
  assert.equal(await code({ kind: 'custom_part', ref: 'c' }), 'bad_request', 'needs data');
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: { erd: 600 } } }), 'bad_request', 'needs a name');
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: { name: 'x'.repeat(201) } } }), 'bad_request');
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: { name: 'a', list: Array(41).fill(1) } } }), 'bad_request');
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: { name: 'a', n: { n: { n: { n: 1 } } } } } }), 'bad_request', 'too deep');
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: JSON.parse('{"name":"a","__proto__":{"x":1}}') } }), 'bad_request');
  const big = {}; for (let i = 0; i < 20; i++) big['k' + i] = 'v'.repeat(150); big.name = 'n';
  assert.equal(await code({ kind: 'custom_part', ref: 'c', x: { data: big } }), 'too_large');
  assert.equal(f.rows.length, 0);
  const good = await add(handler, t, 'custom_part', 'c', { data: { name: 'My rim', erd: 601.5, notes: ['a'] }, note: '  mine  ' }); assert.equal(good.code, 200); assert.equal(good.body.item.note, 'mine');
  assert.equal((await call(handler, { action: 'add', kind: 'rim', ref: 'x'.repeat(9000) }, { token: t })).code, 413);
});
test('update-note and delete work on my own rows only; another person gets not_found, and ids must be UUIDs', async () => {
  const { handler, f } = setup(); const a = f.addUser('a@example.com'), b = f.addUser('b@example.com');
  const item = (await add(handler, a.token, 'rim', 'r1')).body.item;
  const up = await call(handler, { action: 'update-note', id: item.id, note: 'for the Jester build' }, { token: a.token }); assert.equal(up.body.item.note, 'for the Jester build');
  assert.equal((await call(handler, { action: 'update-note', id: item.id, note: null }, { token: a.token })).body.item.note, null, 'a null note clears it');
  assert.equal((await call(handler, { action: 'update-note', id: item.id, note: 'hack' }, { token: b.token })).code, 404);
  assert.equal((await call(handler, { action: 'delete', id: item.id }, { token: b.token })).code, 404);
  assert.equal((await call(handler, { action: 'delete', id: 'not-a-uuid' }, { token: a.token })).code, 400);
  assert.equal((await call(handler, { action: 'list' }, { token: b.token })).body.items.length, 0);
  assert.equal((await call(handler, { action: 'delete', id: item.id }, { token: a.token })).code, 200);
  assert.equal((await call(handler, { action: 'delete', id: item.id }, { token: a.token })).code, 404, 'already deleted');
  assert.equal((await call(handler, { action: 'update-note', id: item.id, note: 'x' }, { token: a.token })).code, 404, 'a deleted item cannot be edited');
});
test('export returns everything held, including soft-deleted rows marked with deletedAt', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com');
  const i1 = (await add(handler, u.token, 'rim', 'r1', { note: 'n' })).body.item; await add(handler, u.token, 'hub', 'h1'); await call(handler, { action: 'delete', id: i1.id }, { token: u.token });
  const e = await call(handler, { action: 'export' }, { token: u.token }); assert.equal(e.code, 200); assert.equal(e.body.account.email, 'a@example.com'); assert.equal(e.body.items.length, 2); assert.ok(e.body.items.find((x) => x.id === i1.id).deletedAt);
});
test('delete-all needs the exact confirm text, then removes every row and the sign-in account, and touches nobody else', async () => {
  const { handler, f } = setup(); const a = f.addUser('a@example.com'), b = f.addUser('b@example.com');
  for (let i = 0; i < 3; i++) await add(handler, a.token, 'rim', 'r' + i); const gone = (await add(handler, a.token, 'hub', 'h')).body.item; await call(handler, { action: 'delete', id: gone.id }, { token: a.token });
  await add(handler, b.token, 'rim', 'keep');
  assert.equal((await call(handler, { action: 'delete-all' }, { token: a.token })).body.error.code, 'confirm_required');
  assert.equal((await call(handler, { action: 'delete-all', confirm: 'yes' }, { token: a.token })).code, 400); assert.equal(f.rows.filter((r) => r.user_id === a.id).length, 4);
  const d = await call(handler, { action: 'delete-all', confirm: 'DELETE MY DATA' }, { token: a.token }); assert.equal(d.code, 200); assert.deepEqual(d.body.deleted, { items: 4, account: true });
  assert.equal(f.rows.filter((r) => r.user_id === a.id).length, 0, 'soft-deleted rows are gone too'); assert.deepEqual(f.deletedUsers, [a.id]); assert.equal(f.rows.filter((r) => r.user_id === b.id).length, 1);
  assert.equal((await call(handler, { action: 'me' }, { token: a.token })).code, 401, 'the old token no longer works');
});
test('a storage failure is a clear 503 with no detail leaked', async () => {
  const { handler, f } = setup(); const u = f.addUser('a@example.com'); f.supabase.store.list = async () => { throw new Error('connect ECONNREFUSED 10.0.0.1:5432 secret-detail'); };
  const r = await call(handler, { action: 'list' }, { token: u.token }); assert.equal(r.code, 503); assert.equal(r.body.error.code, 'service_unavailable'); assert.ok(!JSON.stringify(r.body).includes('secret-detail'));
});

test('free plan holds 6 saved parts: the cap comes from the one config entry, the 7th is refused, builds / own parts / spoke results are unchanged', async () => {
  assert.deepEqual(C.PLANS.free.caps, { part: 6, build: 3, custom: 3, history: 3 });
  const { handler, f } = setup(); const u = f.addUser('six@example.com');
  for (let i = 1; i <= 6; i++) assert.equal((await add(handler, u.token, i % 2 ? 'rim' : 'hub', '5179770667' + String(1000 + i))).code, 200);
  const over = await add(handler, u.token, 'rim', '51797706679999'); assert.equal(over.code, 409); assert.equal(over.body.error.limit, 6); assert.equal(over.body.error.used, 6);
  const me = await call(handler, { action: 'me' }, { token: u.token }); assert.equal(me.body.counts.part, 6); assert.equal(me.body.caps.part, 6);
});
