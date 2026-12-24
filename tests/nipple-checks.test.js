const test = require('node:test');
const assert = require('node:assert');
const NC = require('../lib/nipple-checks');
const HC = require('../lib/health-checks');

const mfs = (o) => ({ edges: Object.entries(o).map(([key, value]) => ({ node: { key, value: String(value) } })) });
const variant = (id, meta = {}, cost = 0.3, sale = true) => ({ id: 'gid://shopify/ProductVariant/' + id, title: 'v' + id, availableForSale: sale, metafields: mfs(meta), inventoryItem: { unitCost: cost === null ? null : { amount: String(cost) } } });
const nip = (id, title, meta, variants, over = {}) => ({ id: 'gid://shopify/Product/' + id, title, status: 'ACTIVE', tags: ['component:nipple'], metafields: mfs(meta), variants: { edges: variants.map((node) => ({ node })) }, ...over });
const byId = (res, id) => res.find((r) => r.id === id);

test('a complete locking product is clean', () => {
  const p = nip(1, 'Test Nipples - Hex Secure Lock', { nipple_lock: 'locking' }, [variant(11, { weight_g: 0.3 })]);
  const res = NC.nippleChecks([p], { ruleVariantIds: new Set(['11']), berdRuleLive: false });
  assert.strictEqual(HC.issueCount(res), 0);
});

test('missing lock, wrong title, no weight, no cost, no link are each flagged', () => {
  const p = nip(2, 'Test Nipples - Plain', {}, [variant(21, {}, null)]);
  const res = NC.nippleChecks([p], { ruleVariantIds: new Set(), berdRuleLive: false });
  assert.strictEqual(byId(res, 'nipple_lock').count, 1);
  assert.strictEqual(byId(res, 'nipple_title').count, 0);   // before the Berd rule one note per product: the title is folded into the lock line
  assert.match(byId(res, 'nipple_lock').lines[0], /neither Secure Lock nor Standard/);
  assert.strictEqual(byId(NC.nippleChecks([p], { ruleVariantIds: new Set(), berdRuleLive: true }), 'nipple_title').count, 1);
  assert.match(byId(res, 'nipple_data').lines[0], /weight_g.*unit cost/);
  assert.strictEqual(byId(res, 'nipple_link').count, 1);
});

test('title and field must agree', () => {
  const p = nip(3, 'Test Nipples - Poly Standard', { nipple_lock: 'locking' }, [variant(31, { weight_g: 1 })]);
  const r = byId(NC.nippleChecks([p], { ruleVariantIds: new Set(['31']), berdRuleLive: false }), 'nipple_title');
  assert.match(r.lines[0], /title says Standard but `nipple_lock` is locking/);
  assert.strictEqual(NC.titleLock('Sapim Brass Nipples - Polyax Non-Secure Lock'), null);
});

test('before the Berd rule the live products are one YELLOW line each; after it they are RED', () => {
  const live = nip(4, 'Sapim Aluminum Nipples', {}, [variant(41, { weight_g: 0.39 })], { tags: ['component:nipple', 'watcher-ignore'] });
  const before = byId(NC.nippleChecks([live], { berdRuleLive: false }), 'nipple_lock');
  assert.strictEqual(before.level, 'yellow'); assert.strictEqual(before.count, 1); assert.match(before.intro, /only a note/);
  const after = byId(NC.nippleChecks([live], { berdRuleLive: true }), 'nipple_lock');
  assert.strictEqual(after.level, 'red');
});

test('watcher-ignore products need no Velonix link; no link data means the check is skipped, not failed', () => {
  const live = nip(5, 'Sapim Brass Nipples', { nipple_lock: 'standard' }, [variant(51, { weight_g: 1 })], { tags: ['component:nipple', 'watcher-ignore'] });
  assert.strictEqual(byId(NC.nippleChecks([live], { ruleVariantIds: new Set(), berdRuleLive: false }), 'nipple_link').count, 0);
  const p = nip(6, 'Test Nipples - A Standard', { nipple_lock: 'standard' }, [variant(61, { weight_g: 1 })]);
  assert.strictEqual(byId(NC.nippleChecks([p], { ruleVariantIds: null, berdRuleLive: false }), 'nipple_link').count, 0);
});

test('draft products are checked but never counted or emailed', () => {
  const d = nip(7, 'Test Nipples - Draft', {}, [variant(71, {}, null)], { status: 'DRAFT' });
  const res = NC.nippleChecks([d], { ruleVariantIds: new Set(), berdRuleLive: false });
  assert.ok(byId(res, 'nipple_lock_draft').count === 1 && byId(res, 'nipple_lock_draft').draftOnly);
  assert.strictEqual(HC.issueCount(res), 0);
  assert.strictEqual(HC.renderChecksSection(res), '');
});

test('Berd check: with the rule live, at least one active locking product must have a variant for sale', () => {
  const good = nip(8, 'T Nipples Secure Lock', { nipple_lock: 'locking' }, [variant(81, { weight_g: 1 }, 0.3, true)]);
  const none = nip(9, 'T Nipples Secure Lock Sold Out', { nipple_lock: 'locking' }, [variant(91, { weight_g: 1 }, 0.3, false)]);
  assert.strictEqual(byId(NC.nippleChecks([good], { berdRuleLive: true, ruleVariantIds: null }), 'nipple_berd').count, 0);
  assert.strictEqual(byId(NC.nippleChecks([none], { berdRuleLive: true, ruleVariantIds: null }), 'nipple_berd').count, 1);
  assert.strictEqual(byId(NC.nippleChecks([none], { berdRuleLive: false }), 'nipple_berd'), undefined);   // quiet until the builder rule exists
});

test('cost that the token cannot read is not reported as missing', () => {
  const p = nip(10, 'T Nipples Standard', { nipple_lock: 'standard' }, [{ id: 'gid://shopify/ProductVariant/101', title: 'v', availableForSale: true, metafields: mfs({ weight_g: 1 }) }]);
  assert.strictEqual(byId(NC.nippleChecks([p], { costReadable: false, berdRuleLive: false, ruleVariantIds: new Set(['101']) }), 'nipple_data').count, 0);
});

test('the 8 new drafts are on the known-drafts list', () => {
  const ids = ['15584127385907', '15584127484211'];
  const known = HC.knownDraftIds();
  for (const id of ids) assert.ok(known.has(id));
});

test('title check: SL or Secure Lock means locking, Standard means standard, SL inside a word does not count', () => {
  assert.strictEqual(NC.titleLock('Sapim Aluminum Nipples - SL (Secure Lock)'), 'locking');
  assert.strictEqual(NC.titleLock('Sapim Brass Nipples - SL'), 'locking');
  assert.strictEqual(NC.titleLock('Sapim Brass Nipples - Standard'), 'standard');
  assert.strictEqual(NC.titleLock('Sapim Slotted Nipples'), null);
  assert.strictEqual(NC.titleLock('Sapim Brass Nipples - SL Standard'), null);
});
