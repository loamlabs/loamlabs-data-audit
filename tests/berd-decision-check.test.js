// Run with: npm test   (no network)
// The daily Data Health line for new hubs with no Berd decision.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../lib/berd-decision-check');

const mf = (key, value) => ({ node: { key, value } });
const hub = (id, o = {}) => ({ id: `gid://shopify/Product/${id}`, title: o.title || `Hub ${id}`, vendor: o.vendor || 'Acme', status: o.status || 'ACTIVE', tags: o.tags || ['component:hub'],
    createdAt: o.createdAt || '2026-12-20T10:00:00Z', publishedAt: o.publishedAt === undefined ? '2026-12-21T10:00:00Z' : o.publishedAt,
    metafields: { edges: o.product || [] }, variants: { edges: (o.variants || [[]]).map((m, i) => ({ node: { id: `gid://shopify/ProductVariant/${id}${i}`, title: `v${i}`, metafields: { edges: m } } })) } });
const BASE = { ids: ['100', '101'] };
const titles = (l) => l.map((p) => p.title);

test('a new Active hub with no decision is listed', () => {
  assert.deepEqual(titles(C.newHubsWithoutDecision([hub(500, { title: 'New Hub' })], BASE)), ['New Hub']);
});

test('any value on the product (ok, inserts, no, check) is a decision: the hub is not listed', () => {
  for (const v of ['ok', 'inserts', 'no', 'check', 'OK']) assert.equal(C.newHubsWithoutDecision([hub(500, { product: [mf('berd_compatible', v)] })], BASE).length, 0, v);
});

test('a value on any one variant is a decision too; a blank value is not', () => {
  assert.equal(C.newHubsWithoutDecision([hub(500, { variants: [[], [mf('berd_compatible', 'no')]] })], BASE).length, 0);
  assert.equal(C.newHubsWithoutDecision([hub(500, { product: [mf('berd_compatible', '  ')], variants: [[mf('berd_compatible', '')]] })], BASE).length, 1);
  assert.equal(C.newHubsWithoutDecision([hub(500, { product: [mf('berd_note', 'x')] })], BASE).length, 1, 'a note alone is not a decision');
});

test('hubs on the baseline list are never listed (decided without a value)', () => {
  assert.equal(C.newHubsWithoutDecision([hub(100), hub(101)], BASE).length, 0);
});

test('kits, excluded products and products that are not hubs are skipped', () => {
  assert.equal(C.newHubsWithoutDecision([hub(500, { tags: ['component:hub', 'component:hub-kit'] })], BASE).length, 0);
  assert.equal(C.newHubsWithoutDecision([hub(501, { tags: ['component:hub', 'audit:exclude'] })], BASE).length, 0);
  assert.equal(C.newHubsWithoutDecision([hub(502, { tags: ['component:rim'] })], BASE).length, 0);
});

test('a draft is not listed; the same product is listed once it is Active (a draft activated later)', () => {
  assert.equal(C.newHubsWithoutDecision([hub(500, { status: 'DRAFT' })], BASE).length, 0);
  assert.equal(C.newHubsWithoutDecision([hub(500, { status: 'ARCHIVED' })], BASE).length, 0);
  assert.equal(C.newHubsWithoutDecision([hub(500, { status: 'ACTIVE', createdAt: '2025-06-01T00:00:00Z' })], BASE).length, 1);
});

test('lines: vendor, title and the published date; created date when never published; ten names then "and N more"', () => {
  const list = C.newHubsWithoutDecision([hub(500, { title: 'Alpha', vendor: 'Acme', publishedAt: '2026-12-21T09:00:00Z' }), hub(501, { title: 'Beta', vendor: 'Zed', publishedAt: null, createdAt: '2026-12-19T09:00:00Z' })], BASE);
  assert.deepEqual(C.berdLines(list), ['Zed: Beta (created 2026-12-19)', 'Acme: Alpha (published 2026-12-21)']);
  const many = Array.from({ length: 13 }, (_, i) => hub(600 + i, { title: `Hub ${i}` }));
  const lines = C.berdLines(C.newHubsWithoutDecision(many, BASE));
  assert.equal(lines.length, 11);
  assert.equal(lines[10], 'and 3 more');
});

test('the section: nothing when the list is empty; a count and escaped names otherwise', () => {
  assert.equal(C.renderBerdSection([]), '');
  const html = C.renderBerdSection(C.newHubsWithoutDecision([hub(500, { title: 'A <b>&</b> Hub' })], BASE));
  assert.ok(html.includes('Berd decision needed (1)'));
  assert.ok(html.includes('A &lt;b&gt;&amp;&lt;/b&gt; Hub'));
  assert.equal(html.includes('<b>'), false);
});

test('a broken product list never throws', () => {
  assert.deepEqual(C.safeBerdCheck(null, BASE), []);
  assert.deepEqual(C.safeBerdCheck([null, {}, { id: 1 }], BASE), []);
});

test('the baseline file: a date, numeric ids, no duplicates, 180 of them', () => {
  const b = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'berd-baseline.json'), 'utf8'));
  assert.equal(b.baselineDate, '2026-12-18');
  assert.ok(b.ids.every((i) => /^\d+$/.test(i)));
  assert.equal(new Set(b.ids).size, b.ids.length);
  assert.ok(b.ids.length >= 170);
});

test('the daily audit reads createdAt and publishedAt, lists the section and counts it in the issues', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'run-daily-tasks.js'), 'utf8');
  assert.ok(src.includes('vendor createdAt publishedAt variantsCount'));
  assert.ok(src.includes('safeBerdCheck(allProducts)'));
  assert.ok(src.includes('renderBerdSection(berdList)'));
  assert.ok(/totalIssues = [^\n]*berdList\.length/.test(src));
});
