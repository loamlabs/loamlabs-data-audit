// Run with: npm test   (no network)
// The red flag on the daily Data Health line for new hubs with no Berd decision: a new 6-bolt J-bend hub with a small rotor-side flange (the OneUp case: the rotor bolt sits in line with the
// spoke holes, so the holes cannot be drilled for Berd). Threshold RED_FLAG_MM = 56.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../lib/berd-decision-check');

const mf = (key, value) => ({ node: { key, value } });
// one hub; each entry of `variants` is that variant's metafield list; `product` is the product's
const hub = (id, o = {}) => ({ id: `gid://shopify/Product/${id}`, title: o.title || `Hub ${id}`, vendor: o.vendor || 'Acme', status: o.status || 'ACTIVE', tags: o.tags || ['component:hub'],
    createdAt: '2026-12-20T10:00:00Z', publishedAt: '2026-12-21T10:00:00Z',
    metafields: { edges: o.product || [] }, variants: { edges: (o.variants || [[]]).map((m, i) => ({ node: { id: `gid://shopify/ProductVariant/${id}${i}`, title: `v${i}`, metafields: { edges: m } } })) } });
const sixBoltJ = (mm, o = {}) => hub(o.id || 500, { title: o.title || 'New 6-bolt Hub', product: [mf('hub_type', o.type || 'Classic Flange'), ...(o.product || [])], variants: o.variants || [[mf('wheel_spec_brake_interface', o.brake || '["6-Bolt"]'), ...(mm === null ? [] : [mf('hub_flange_diameter_left', String(mm))]), mf('hub_flange_diameter_right', '60')]] });
const BASE = { ids: ['100', '101'] };
const lines = (list) => C.berdLines(C.newHubsWithoutDecision(list, BASE));
const NOTE = (mm) => ` - RED FLAG: 6-bolt J-bend, rotor-side flange ${mm} mm (OneUp, blocked, is 52). Ask the maker about drill access, then set the Berd decision.`;

test('the threshold is one named constant at the top of the file, with a comment: 56 mm; OneUp is 52', () => {
  assert.equal(C.RED_FLAG_MM, 56); assert.equal(C.ONEUP_MM, 52);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'berd-decision-check.js'), 'utf8');
  const i = src.indexOf('const RED_FLAG_MM = 56;');
  assert.ok(i > 0 && i < src.indexOf('function hasBerdDecision'), 'defined before the functions');
  assert.ok(/RED FLAG threshold[^\n]*\n\/\/ OneUp/.test(src.replace(/\r/g, '')), 'with a comment');
});

test('a new 6-bolt J-bend hub at 55 mm gets the red flag note on its own line, with the OneUp figure', () => {
  assert.deepEqual(lines([sixBoltJ(55, { title: 'G3 Rear Hub', id: 501 })]), [`Acme: G3 Rear Hub (published 2026-12-21)${NOTE(55)}`]);
  assert.equal(lines([sixBoltJ(55.5)])[0].includes('rotor-side flange 55.5 mm'), true);
});

test('boundaries: 56 is flagged, 56.01 and 57 are not', () => {
  assert.ok(lines([sixBoltJ(56)])[0].includes('RED FLAG'));
  assert.equal(lines([sixBoltJ(56.01)])[0].includes('RED FLAG'), false);
  assert.equal(lines([sixBoltJ(57)])[0], 'Acme: New 6-bolt Hub (published 2026-12-21)');
  assert.equal(lines([sixBoltJ(52)])[0].includes('rotor-side flange 52 mm'), true);
});

test('no red flag note for a straight pull, hook flange, a blank hub type or a Centerlock hub (they stay on the list for having no decision)', () => {
  for (const type of ['Straight Pull', 'Hook Flange', 'System', '']) assert.equal(lines([sixBoltJ(45, { type })]).length, 1) && assert.equal(lines([sixBoltJ(45, { type })])[0].includes('RED FLAG'), false, type);
  const cl = lines([sixBoltJ(45, { brake: '["Centerlock"]' })]); assert.equal(cl.length, 1); assert.equal(cl[0].includes('RED FLAG'), false); assert.equal(cl[0].includes('flange size missing'), false);
  for (const type of ['Hook Flange', 'Straight Pull']) assert.equal(lines([sixBoltJ(null, { type })])[0].includes('flange size missing'), false, 'missing flange on a hub that is not a 6-bolt J-bend says nothing');
});

test('other spellings of 6-bolt ONLY work; no brake value at all is not 6-bolt', () => {
  for (const v of ['6-Bolt', '6-bolt', '6 Bolt', '["6-bolt"]']) assert.ok(lines([sixBoltJ(55, { brake: v })])[0].includes('RED FLAG'), v);
  assert.equal(lines([sixBoltJ(55, { variants: [[mf('hub_flange_diameter_left', '55')]] })])[0].includes('RED FLAG'), false);
  assert.equal(C.offersSixBolt('["Rim Brake","No Disc"]'), false); assert.equal(C.offersSixBolt('Centerlock'), false); assert.equal(C.offersSixBolt(''), false);
});

test('6-bolt J-bend with no flange diameter at all: the check-by-hand line (a zero or junk value counts as missing; a missing rotor side too)', () => {
  assert.deepEqual(lines([sixBoltJ(null)]), ['Acme: New 6-bolt Hub (published 2026-12-21) - flange size missing: check by hand']);
  assert.ok(lines([sixBoltJ(0)])[0].endsWith('flange size missing: check by hand'));
  assert.ok(lines([sixBoltJ('n/a')])[0].endsWith('flange size missing: check by hand'));
  const rightOnly = hub(500, { product: [mf('hub_type', 'Classic Flange')], variants: [[mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_right', '50')]] });
  assert.ok(lines([rightOnly])[0].endsWith('flange size missing: check by hand'), 'the rotor side (left) is what counts');
});

test('the smallest value across the hub\'s 6-bolt variants is used; Centerlock-only variants and the right flange are ignored', () => {
  const h = hub(500, { product: [mf('hub_type', 'Classic Flange')], variants: [
    [mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '60')],
    [mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '54')],
    [mf('wheel_spec_brake_interface', '["Centerlock"]'), mf('hub_flange_diameter_left', '40')],
    [mf('wheel_spec_brake_interface', '["6-Bolt","Centerlock"]'), mf('hub_flange_diameter_left', '40')]] });
  assert.ok(lines([h])[0].includes('rotor-side flange 54 mm'));
  const big = hub(501, { product: [mf('hub_type', 'Classic Flange')], variants: [[mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '60'), mf('hub_flange_diameter_right', '40')]] });
  assert.equal(lines([big])[0].includes('RED FLAG'), false, 'a small right (drive side) flange does not count');
});

test('the product level values work as the fallback, a variant value wins', () => {
  const h = hub(500, { product: [mf('hub_type', 'Classic Flange'), mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '55')], variants: [[], []] });
  assert.ok(lines([h])[0].includes('rotor-side flange 55 mm'));
  const v = hub(501, { product: [mf('hub_type', 'Classic Flange'), mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '55')], variants: [[mf('hub_flange_diameter_left', '60')]] });
  assert.equal(lines([v])[0].includes('RED FLAG'), false);
});

test('PR 13 behavior is unchanged: baseline hubs, decided hubs, kits, excluded products, drafts are never listed', () => {
  assert.equal(lines([sixBoltJ(52, { id: 100 }), sixBoltJ(52, { id: 101 })]).length, 0, 'baseline');
  assert.equal(lines([sixBoltJ(52, { product: [mf('berd_compatible', 'no')] })]).length, 0, 'decided on the product');
  assert.equal(lines([sixBoltJ(52, { variants: [[mf('hub_flange_diameter_left', '52'), mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('berd_compatible', 'check')]] })]).length, 0, 'decided on a variant');
  assert.equal(lines([hub(500, { tags: ['component:hub', 'component:hub-kit'], product: [mf('hub_type', 'Classic Flange')] })]).length, 0, 'kit');
  assert.equal(lines([hub(501, { tags: ['component:hub', 'audit:exclude'], product: [mf('hub_type', 'Classic Flange')] })]).length, 0, 'excluded');
  assert.equal(C.newHubsWithoutDecision([{ ...sixBoltJ(52), status: 'DRAFT' }], BASE).length, 0, 'draft');
});

test('a hub without a red flag has exactly the line it had before; counting and the ten-names rule are unchanged, red lines included', () => {
  assert.deepEqual(lines([hub(500, { title: 'Plain', vendor: 'Zed' })]), ['Zed: Plain (published 2026-12-21)']);
  const many = Array.from({ length: 13 }, (_, i) => sixBoltJ(i % 2 ? 55 : 70, { id: 600 + i, title: `Hub ${i}` }));
  const l = lines(many);
  assert.equal(l.length, 11); assert.equal(l[10], 'and 3 more');
  assert.ok(l.every((x) => !x.includes('\n')), 'one line per hub');
  assert.ok(l[1].includes('RED FLAG') && !l[0].includes('RED FLAG'));
  assert.equal(C.newHubsWithoutDecision(many, BASE).length, 13, 'the count is the number of hubs, flagged or not');
});

test('the email section: the note is in the hub\'s list item, the heading count is unchanged, and nothing breaks the html', () => {
  const html = C.renderBerdSection(C.newHubsWithoutDecision([sixBoltJ(55, { title: 'A <b> Hub' }), hub(502, { title: 'Plain' })], BASE));
  assert.ok(html.includes('Berd decision needed (2)'));
  assert.ok(html.includes('<li>Acme: A &lt;b&gt; Hub (published 2026-12-21) - RED FLAG: 6-bolt J-bend, rotor-side flange 55 mm (OneUp, blocked, is 52). Ask the maker about drill access, then set the Berd decision.</li>'));
  assert.equal(html.includes('<b>'), false);
  assert.equal(C.renderBerdSection([]), '');
});

test('a broken product never throws and never loses its line: the note is simply left off', () => {
  const odd = { id: 'gid://shopify/Product/700', title: 'Odd', vendor: 'V', status: 'ACTIVE', tags: ['component:hub'], metafields: null, variants: { edges: [null, { node: null }, { node: { metafields: null } }] } };
  assert.deepEqual(lines([odd]), ['V: Odd']);
  assert.deepEqual(C.safeBerdCheck(null, BASE), []);
  assert.equal(C.redFlagOf({}), null);
});

test('no extra Shopify call and no new field in the audit read: the same query, the same single list', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'run-daily-tasks.js'), 'utf8');
  assert.equal((src.match(/PAGINATED_PRODUCTS_QUERY = /g) || []).length, 1);
  assert.ok(src.includes('metafields(first: 50, namespace: "custom")'), 'every custom field of the product and of its variants is already read');
  assert.ok(src.includes('safeBerdCheck(allProducts)') && src.includes('renderBerdSection(berdList)'));
  assert.equal(/hub_flange_diameter|wheel_spec_brake_interface/.test(src.split('runDataAudit')[1].split('OVERSELL_QUERY')[0].match(/PAGINATED_PRODUCTS_QUERY = `[^`]*`/)[0]), false, 'the query text did not grow');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'berd-decision-check.js'), 'utf8');
  assert.equal(/fetch\(|client\.query|require\('@shopify|supabase/i.test(lib), false, 'the check makes no call of its own');
});

// ---- Dec 20: only hubs that are 6-bolt ONLY are judged (Jerry's adapter rule) ----------------------------------------------------------------------------------------------
test('6-Bolt only at 55 mm is flagged; 6-Bolt + Centerlock at 46 mm (Project321 RG3) is NOT; 6-Bolt + No Disc and 6-Bolt + Rim Brake are NOT; no "flange size missing" for them either', () => {
  assert.ok(lines([sixBoltJ(55, { brake: '["6-Bolt"]' })])[0].includes('RED FLAG'));
  for (const brake of ['["6-Bolt","Centerlock"]', '["Centerlock","6-Bolt"]', '["6-Bolt","No Disc"]', '["6-Bolt","Rim Brake"]', '["6-Bolt","Rim Brakes","No Discs"]', '6-Bolt, Centerlock', '6 Bolt / center-lock', '["6-Bolt","Centerlock","No Disc","Rim Brake"]']) {
    const l = lines([sixBoltJ(46, { brake })]); assert.equal(l.length, 1, brake); assert.equal(l[0], 'Acme: New 6-bolt Hub (published 2026-12-21)', brake);
    const m = lines([sixBoltJ(null, { brake })]); assert.equal(m[0].includes('flange size missing'), false, brake);
  }
});
test('a hub with one 6-bolt-only variant at 55 and Centerlock variants at 46 is judged on 55; a hub with no 6-bolt-only variant gets nothing; Centerlock-only still nothing', () => {
  const h = hub(500, { product: [mf('hub_type', 'Classic Flange')], variants: [
    [mf('wheel_spec_brake_interface', '["6-Bolt"]'), mf('hub_flange_diameter_left', '55')],
    [mf('wheel_spec_brake_interface', '["6-Bolt","Centerlock"]'), mf('hub_flange_diameter_left', '46')],
    [mf('wheel_spec_brake_interface', '["Centerlock"]'), mf('hub_flange_diameter_left', '45')]] });
  assert.ok(lines([h])[0].endsWith(NOTE(55)));
  const none = hub(501, { product: [mf('hub_type', 'Classic Flange')], variants: [[mf('wheel_spec_brake_interface', '["6-Bolt","Centerlock"]'), mf('hub_flange_diameter_left', '46')], [mf('wheel_spec_brake_interface', '["Centerlock"]'), mf('hub_flange_diameter_left', '45')]] });
  assert.equal(C.redFlagOf(none), null);
  assert.equal(C.redFlagOf(sixBoltJ(45, { brake: '["Centerlock"]' })), null);
  const missingMix = hub(502, { product: [mf('hub_type', 'Classic Flange')], variants: [[mf('wheel_spec_brake_interface', '["6-Bolt"]')], [mf('wheel_spec_brake_interface', '["6-Bolt","Centerlock"]'), mf('hub_flange_diameter_left', '46')]] });
  assert.deepEqual(C.redFlagOf(missingMix), { kind: 'missing' }, 'only the 6-bolt-only variant is judged, and it has no flange value');
});
test('sixBoltOnly: the parsing (JSON list or plain text, case, spacing, hyphen, plural)', () => {
  for (const v of ['["6-Bolt"]', '6-Bolt', '6 bolt', '6-BOLT']) assert.equal(C.sixBoltOnly(v), true, v);
  for (const v of ['["6-Bolt","Centerlock"]', 'Centerlock', '', null, undefined, '["No Disc"]', '["Rim Brakes","6-bolts"]', '6-Bolt, No-Disc', '6-Bolt Center Lock']) assert.equal(C.sixBoltOnly(v), false, String(v));
  assert.equal(C.sixBoltOnly('["6-Bolts"]'), true);
});
