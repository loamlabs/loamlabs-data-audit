// Run with: npm test (no network). Runs the REAL sql/BENCH_SCHEMA.sql in an in-memory Postgres (PGlite) and proves the row-level security:
// each person sees and changes only their own rows, the anonymous role gets nothing, nobody can change their own plan, and the 30-day purge works.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const A = '00000000-0000-0000-0000-00000000000a', B = '00000000-0000-0000-0000-00000000000b';
let PGlite = null; try { PGlite = require('@electric-sql/pglite').PGlite; } catch (e) { /* dev dependency not installed: the tests below skip */ }
const opts = { skip: PGlite ? false : 'run npm install to get the dev dependency @electric-sql/pglite' };

async function fresh() {
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin; create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated; grant usage on schema public to anon, authenticated;
    insert into auth.users values ('${A}'), ('${B}');`);
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'sql', 'BENCH_SCHEMA.sql'), 'utf8'));
  return db;
}
const as = async (db, uid) => { await db.exec('reset role'); await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`); };
const anon = async (db) => { await db.exec('reset role'); await db.exec('set role anon;'); };
const root = async (db) => { await db.exec('reset role'); };
const rows = async (db, sql, p) => (await db.query(sql, p)).rows;
const insert = (db, uid, kind, ref, extra = {}) => db.query('insert into public.bench_items (user_id, kind, ref, note, data) values ($1,$2,$3,$4,$5) returning id', [uid, kind, ref, extra.note || null, extra.data ? JSON.stringify(extra.data) : null]);

test('a person sees only their own rows and cannot write rows for someone else', opts, async () => {
  const db = await fresh();
  await as(db, A); await insert(db, A, 'rim', 'r1'); await insert(db, A, 'hub', 'h1');
  await as(db, B); await insert(db, B, 'rim', 'r2');
  assert.deepEqual((await rows(db, 'select ref from public.bench_items order by ref')).map((r) => r.ref), ['r2'], 'B sees only B');
  await as(db, A); assert.deepEqual((await rows(db, 'select ref from public.bench_items order by ref')).map((r) => r.ref), ['h1', 'r1']);
  await assert.rejects(() => insert(db, B, 'rim', 'sneaky'), /row-level security/, 'A cannot insert a row owned by B');
  await db.close();
});
test('another person cannot update or delete my rows (the statement touches nothing), and cannot move a row to themselves', opts, async () => {
  const db = await fresh();
  await as(db, A); const id = (await insert(db, A, 'rim', 'r1')).rows[0].id;
  await as(db, B);
  assert.equal((await db.query("update public.bench_items set note = 'hacked' where id = $1", [id])).affectedRows, 0);
  assert.equal((await db.query('delete from public.bench_items where id = $1', [id])).affectedRows, 0);
  await as(db, A); assert.equal((await rows(db, 'select note from public.bench_items'))[0].note, null);
  await assert.rejects(() => db.query('update public.bench_items set user_id = $1 where id = $2', [B, id]), /row-level security/, 'cannot hand a row to someone else');
  assert.equal((await db.query('delete from public.bench_items where id = $1', [id])).affectedRows, 1, 'the owner can hard delete');
  await db.close();
});
test('nobody can read another person\'s plan or change their own; only the server (service role) writes profiles', opts, async () => {
  const db = await fresh();
  await root(db); await db.exec(`insert into public.bench_profiles (user_id) values ('${A}'), ('${B}');`);
  await as(db, A); assert.deepEqual(await rows(db, 'select user_id, plan from public.bench_profiles'), [{ user_id: A, plan: 'free' }]);
  await assert.rejects(() => db.query("update public.bench_profiles set plan = 'paid' where user_id = $1", [A]), /permission denied/);
  await assert.rejects(() => db.query("insert into public.bench_profiles (user_id, plan) values ($1, 'paid')", ['00000000-0000-0000-0000-0000000000cc']), /permission denied/);
  await assert.rejects(() => db.query('delete from public.bench_profiles where user_id = $1', [A]), /permission denied/);
  await root(db); assert.equal((await rows(db, "select plan from public.bench_profiles where user_id = $1", [A]))[0].plan, 'free');
  await db.close();
});
test('the anonymous role (anyone holding only the public key) gets nothing', opts, async () => {
  const db = await fresh(); await as(db, A); await insert(db, A, 'rim', 'r1');
  await anon(db);
  await assert.rejects(() => db.query('select * from public.bench_items'), /permission denied/);
  await assert.rejects(() => db.query('select * from public.bench_profiles'), /permission denied/);
  await assert.rejects(() => insert(db, A, 'rim', 'x'), /permission denied/);
  await db.close();
});
test('database limits back up the server: bad kind, huge note, huge data are refused; soft delete is a normal update', opts, async () => {
  const db = await fresh(); await as(db, A);
  await assert.rejects(() => insert(db, A, '', 'r'), /check constraint/); await assert.rejects(() => insert(db, A, 'k'.repeat(41), 'r'), /check constraint/);
  await assert.rejects(() => insert(db, A, 'rim', ''), /check constraint/); await assert.rejects(() => insert(db, A, 'rim', 'r', { note: 'n'.repeat(501) }), /check constraint/);
  await assert.rejects(() => insert(db, A, 'custom_part', 'c', { data: { name: 'x'.repeat(2100) } }), /check constraint/);
  await insert(db, A, 'custom_part', 'c', { data: { name: 'ok', erd: 600.5 } });
  assert.equal((await db.query('update public.bench_items set deleted_at = now() where user_id = $1', [A])).affectedRows, 1);
  await db.close();
});
test('the purge removes rows deleted more than 30 days ago and nothing else; a signed-in person cannot run it', opts, async () => {
  const db = await fresh(); await root(db);
  await db.exec(`insert into public.bench_items (user_id, kind, ref, deleted_at) values
    ('${A}','rim','old', now() - interval '31 days'), ('${A}','rim','recent', now() - interval '5 days'), ('${B}','hub','live', null), ('${B}','hub','old2', now() - interval '90 days');`);
  await as(db, A); await assert.rejects(() => db.query('select public.bench_purge_deleted()'), /permission denied/);
  await root(db); assert.equal((await rows(db, 'select public.bench_purge_deleted() as n'))[0].n, 2);
  assert.deepEqual((await rows(db, 'select ref from public.bench_items order by ref')).map((r) => r.ref), ['live', 'recent']);
  await db.close();
});
test('removing the sign-in account removes the profile and every item with it, and running the SQL twice is harmless', opts, async () => {
  const db = await fresh(); await root(db);
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'sql', 'BENCH_SCHEMA.sql'), 'utf8'));
  await db.exec(`insert into public.bench_profiles (user_id) values ('${A}'); insert into public.bench_items (user_id, kind, ref) values ('${A}','rim','r1'), ('${B}','rim','r2');`);
  await db.exec(`delete from auth.users where id = '${A}'`);
  assert.deepEqual(await rows(db, 'select user_id from public.bench_items'), [{ user_id: B }]); assert.equal((await rows(db, 'select count(*)::int n from public.bench_profiles'))[0].n, 0);
  await db.close();
});
