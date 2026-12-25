// Run with: npm test (no network). The Supabase clients: which key goes where, the exact requests, the order of a hard delete.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupabase } = require('../lib/bench-store');

const ANON = 'anon-key-for-test', SVC = 'service-key-for-test', JWT = 'user-jwt-for-test';
function fx(answers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const a = answers.shift() || { status: 200, body: null };
    return { status: a.status, headers: { get: (k) => (a.headers || {})[k.toLowerCase()] || null }, async text() { return a.body == null ? '' : JSON.stringify(a.body); } };
  };
  return { calls, sb: createSupabase({ url: 'https://x.supabase.co/', anonKey: ANON, serviceKey: SVC, fetchImpl }) };
}

test('items are read and written with the PERSON\'S token and the anon key, never the service key (so row-level security applies)', async () => {
  const { sb, calls } = fx([{ status: 200, body: [] }, { status: 206, body: [], headers: { 'content-range': '0-0/4' } }, { status: 201, body: [{ id: 'x' }] }, { status: 200, body: [{ id: 'x' }] }, { status: 200, body: [{ id: 'x' }] }, { status: 200, body: [] }]);
  await sb.store.findLive(JWT, 'u1', 'rim', 'a b'); assert.equal(await sb.store.countLive(JWT, 'u1', ['rim', 'hub']), 4);
  await sb.store.insert(JWT, { user_id: 'u1', kind: 'rim', ref: 'r' }); await sb.store.updateNote(JWT, 'u1', 'id1', 'n', 't'); await sb.store.softDelete(JWT, 'u1', 'id1', 't'); await sb.store.list(JWT, 'u1', { limit: 5 });
  for (const c of calls) { assert.equal(c.headers.Authorization, 'Bearer ' + JWT); assert.equal(c.headers.apikey, ANON); assert.ok(!JSON.stringify(c).includes(SVC)); assert.match(c.url, /^https:\/\/x\.supabase\.co\/rest\/v1\/bench_items/); }
  assert.match(calls[0].url, /user_id=eq\.u1&deleted_at=is\.null&kind=eq\.rim&ref=eq\.a%20b/);
  assert.match(calls[1].url, /kind=in\.\(rim,hub\)/); assert.equal(calls[1].headers.Prefer, 'count=exact');
  assert.equal(calls[3].method, 'PATCH'); assert.match(calls[3].url, /id=eq\.id1&user_id=eq\.u1&deleted_at=is\.null/);
});
test('the service key is used only for the profile row and for delete-everything', async () => {
  const { sb, calls } = fx([{ status: 201 }, { status: 200, body: [{ plan: 'free' }] }]);
  assert.equal(await sb.store.ensurePlan('u1'), 'free'); for (const c of calls) { assert.equal(c.headers.Authorization, 'Bearer ' + SVC); assert.match(c.url, /bench_profiles/); }
  assert.match(calls[0].headers.Prefer, /ignore-duplicates/);
});
test('delete-everything removes items first, then the profile, then the sign-in account, and reports how many rows went', async () => {
  const { sb, calls } = fx([{ status: 200, body: [{ id: 1 }, { id: 2 }, { id: 3 }] }, { status: 204 }, { status: 200 }]);
  assert.equal(await sb.store.deleteEverything('u1'), 3);
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url.replace('https://x.supabase.co', '').split('?')[0]), ['DELETE /rest/v1/bench_items', 'DELETE /rest/v1/bench_profiles', 'DELETE /auth/v1/admin/users/u1']);
  for (const c of calls) assert.equal(c.headers.Authorization, 'Bearer ' + SVC);
});
test('delete-everything stops (no silent success) if the first step fails', async () => {
  const { sb, calls } = fx([{ status: 500 }]); await assert.rejects(() => sb.store.deleteEverything('u1')); assert.equal(calls.length, 1);
});
test('auth: the link request names the fixed redirect; a refused refresh token is null, an expired access token is null, a server error throws', async () => {
  const { sb, calls } = fx([{ status: 200 }, { status: 400, body: { error: 'x' } }, { status: 200, body: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } }, { status: 401 }, { status: 200, body: { id: 'u1', email: 'a@example.com' } }, { status: 500 }]);
  await sb.auth.sendLink('a@example.com', 'https://loamlabsusa.com/pages/bench'); assert.match(calls[0].url, /\/auth\/v1\/otp\?redirect_to=https%3A%2F%2Floamlabsusa\.com%2Fpages%2Fbench$/); assert.deepEqual(JSON.parse(calls[0].body), { email: 'a@example.com', create_user: true });
  assert.equal(await sb.auth.refresh('bad'), null); assert.deepEqual(await sb.auth.refresh('good'), { accessToken: 'a', refreshToken: 'r', expiresIn: 3600 });
  assert.equal(await sb.auth.getUser('old'), null); assert.deepEqual(await sb.auth.getUser('new'), { id: 'u1', email: 'a@example.com' });
  await assert.rejects(() => sb.auth.getUser('boom'));
});
test('not configured: no URL or key means it refuses to start instead of sending anything', () => {
  assert.throws(() => createSupabase({ url: '', anonKey: '' }));
});
