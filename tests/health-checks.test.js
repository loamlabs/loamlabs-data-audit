const test = require('node:test');
const assert = require('node:assert');
const HC = require('../lib/health-checks');

const mfs = (o) => ({ edges: Object.entries(o || {}).map(([key, value]) => ({ node: { key, value: String(value) } })) });
const variant = (id, title, m, extra) => ({ node: Object.assign({ id: 'gid://shopify/ProductVariant/' + id, title, availableForSale: true, metafields: mfs(m) }, extra) });
const product = (id, title, tags, pm, vs, extra) => Object.assign({ id: 'gid://shopify/Product/' + id, title, status: 'ACTIVE', onlineStoreUrl: 'https://x/' + id, tags, metafields: mfs(pm), variants: { edges: vs } }, extra);
const TABLE = { mtb: { front: ['15x110mm'], rear: ['12x148mm (Boost)'] }, gravelroad: { front: ['12x100mm'], rear: ['12x142mm'] }, hybrid: { front: ['12x100mm', '15x110mm'], rear: ['12x142mm', '12x148mm (Boost)'] }, bmx: { front: ['20x100mm BMX'], rear: ['20x110mm BMX'] } };

test('valveLengthFromTitle reads a length or the longer end of a range', () => {
  assert.strictEqual(HC.valveLengthFromTitle('Black / 50mm'), 50);
  assert.strictEqual(HC.valveLengthFromTitle('Black / 16-24mm'), 24);
  assert.strictEqual(HC.valveLengthFromTitle('Black'), null);
});

test('valveFits follows the builder: an empty depth fits everything', () => {
  assert.strictEqual(HC.valveFits(null, 30, 99), true);
  assert.strictEqual(HC.valveFits(14, 24, 24), true);
  assert.strictEqual(HC.valveFits(14, 24, 25), false);
});

const valve = (vs) => product(1, 'Test Valve', ['component:valvestem'], {}, vs);
const rim = (id, title, depth, extra) => product(id, title, ['component:rim'], depth === null ? {} : { rim_depth_mm: depth }, [], extra);

test('valves: a missing length, a missing depth and min above max are flagged; a good valve is not', () => {
  const v = valve([variant(11, 'Black / 50mm', { valve_min_rim_depth_mm: 14, valve_max_rim_depth_mm: 32 }), variant(12, 'Black', { valve_min_rim_depth_mm: 14, valve_max_rim_depth_mm: 32 }), variant(13, 'Black / 60mm', { valve_min_rim_depth_mm: 14 }), variant(14, 'Black / 70mm', { valve_min_rim_depth_mm: 40, valve_max_rim_depth_mm: 20 })]);
  const r = HC.valveChecks([v], []).find((x) => x.id === 'valve_data');
  assert.strictEqual(r.count, 3);
  assert.match(r.lines[0], /Test Valve/);
});

test('rims: no depth, orphan rim, and a bad included valve', () => {
  const v = valve([variant(11, 'Black / 50mm', { valve_min_rim_depth_mm: 14, valve_max_rim_depth_mm: 32 }), variant(12, 'Black / 70mm', { valve_min_rim_depth_mm: 30, valve_max_rim_depth_mm: 52 }, { availableForSale: false })]);
  const rims = [rim(2, 'Fits Rim', 30), rim(3, 'No Depth Rim', null), rim(4, 'Deep Rim', 77), rim(5, 'Bad Included', 45, { metafields: mfs({ rim_depth_mm: 45, included_valve_variant_id: 'gid://shopify/ProductVariant/11' }) }), rim(6, 'Draft Rim', 99, { status: 'DRAFT' })];
  const res = HC.valveChecks([v], rims);
  assert.deepStrictEqual(res.find((x) => x.id === 'rim_depth').lines, ['**No Depth Rim**']);
  assert.strictEqual(res.find((x) => x.id === 'rim_orphan').count, 2);   // Deep Rim and Bad Included (depth 45: no for-sale valve covers it)
  assert.strictEqual(res.find((x) => x.id === 'rim_included_valve').count, 1);
});

test('rims: a valve with no depth data fits every rim (as the builder does), so no orphan', () => {
  const v = valve([variant(11, 'Black / 50mm', {})]);
  assert.strictEqual(HC.valveChecks([v], [rim(2, 'Deep', 99)]).find((x) => x.id === 'rim_orphan').count, 0);
});

const hub = (id, title, tags, vs, pm) => product(id, title, ['component:hub'].concat(tags), pm || {}, vs);
test('spacing: a label not in the table is red; BMX hubs use the BMX table; a style mismatch is yellow and not double counted', () => {
  const hubs = [
    hub(1, 'Odd Hub', ['style:mtb'], [variant(1, 'a', { wheel_spec_hub_spacing: '12x999mm', wheel_spec_position: 'Front' })]),
    hub(2, 'BMX Hub', ['bmx'], [variant(2, 'a', { wheel_spec_hub_spacing: '20x100mm BMX', wheel_spec_position: 'Front' }), variant(3, 'b', { wheel_spec_hub_spacing: '15x110mm', wheel_spec_position: 'Front' })]),
    hub(3, 'Gravel Hub', ['style:gravelroad'], [variant(4, 'a', { wheel_spec_hub_spacing: '12x148mm (Boost)', wheel_spec_position: 'Rear' })]),
    hub(4, 'Fine Hub', ['style:both'], [variant(5, 'a', { wheel_spec_hub_spacing: '12x142mm', wheel_spec_position: 'Rear' })]),
  ];
  const [a, b] = HC.spacingChecks(hubs, TABLE);
  assert.strictEqual(a.count, 2); assert.ok(a.lines.some((l) => /Odd Hub/.test(l))); assert.ok(a.lines.some((l) => /BMX Hub/.test(l) && /15x110mm/.test(l)));
  assert.strictEqual(b.count, 1); assert.match(b.lines[0], /Gravel Hub/);
});
test('spacing: a variant riding style narrows the product tag', () => {
  const h = hub(1, 'H', ['style:both'], [variant(1, 'a', { wheel_spec_hub_spacing: '12x142mm', wheel_spec_position: 'Rear', wheel_spec_riding_style: '["mtb"]' })]);
  assert.strictEqual(HC.spacingChecks([h], TABLE)[1].count, 1);
});

test('targets: not found, draft product and not for sale are red; for sale (including continue selling) is fine', () => {
  const h = hub(1, 'Rear Hub', [], [variant(1, 'a', { required_addon_by_freehub: JSON.stringify({ 'XD-R': 'gid://shopify/ProductVariant/901', 'HG-R': ['gid://shopify/ProductVariant/902'] }), required_addon_variants: JSON.stringify(['gid://shopify/ProductVariant/903']), freehub_variant_map: JSON.stringify({ XD: 'gid://shopify/ProductVariant/904', HG: 'gid://shopify/ProductVariant/905' }) })]);
  assert.deepStrictEqual(HC.collectTargetIds([h]).sort(), ['901', '902', '903', '904', '905'].map((n) => 'gid://shopify/ProductVariant/' + n));
  const L = new Map([['gid://shopify/ProductVariant/901', { status: 'ACTIVE', availableForSale: true }], ['gid://shopify/ProductVariant/902', { status: 'DRAFT', availableForSale: true }], ['gid://shopify/ProductVariant/903', null], ['gid://shopify/ProductVariant/904', { status: 'ACTIVE', availableForSale: false }], ['gid://shopify/ProductVariant/905', { status: 'ACTIVE', availableForSale: true }]]);
  const r = HC.targetChecks([h], L)[0];
  assert.strictEqual(r.count, 3);
  assert.ok(r.lines.some((l) => /not found/.test(l)) && r.lines.some((l) => /draft/.test(l)) && r.lines.some((l) => /not for sale/.test(l)));
});
test('targets: bad JSON is reported, not thrown', () => {
  const h = hub(1, 'H', [], [variant(1, 'a', { freehub_variant_map: '{oops' })]);
  assert.strictEqual(HC.targetChecks([h], new Map())[0].count, 1);
});

test('freehub bodies need only a lead time; kits only a weight; no pairing key, model or body weight asked for', () => {
  const fh = product(1, 'Some Freehub', ['component:freehub'], {}, [variant(1, 'XD', {}), variant(2, 'HG', {})]);
  const kit = product(2, 'Some Kit', ['component:hub-kit'], {}, [variant(3, 'a', {})]);
  const kitOk = product(4, 'Kit Ok', ['component:hub-kit'], {}, [variant(5, 'a', { weight_g: 4 })]);
  const fhOk = product(5, 'Freehub Ok', ['component:freehub'], { lead_time_days: 3 }, [variant(6, 'a', {})]);
  const draft = product(3, 'Draft Freehub', ['component:freehub'], {}, [variant(4, 'a', {})], { status: 'DRAFT' });
  const r = HC.partChecks([fh, kit, kitOk, fhOk, draft])[0];
  assert.strictEqual(r.count, 2);
  assert.match(r.lines[0], /lead_time_days/); assert.doesNotMatch(r.lines[0], /pairing_key|wheel_spec_model|weight_g/);
  assert.match(r.lines[1], /weight_g` on 1 of 1/); assert.doesNotMatch(r.lines[1], /lead_time_days/);
});

test('hub style: flagged only when neither a style tag nor any variant style exists; System hubs are left out', () => {
  const a = hub(1, 'No Style', [], [variant(1, 'a', {})]);
  const b = hub(2, 'Tagged', ['style:mtb'], [variant(2, 'a', {})]);
  const c = hub(3, 'Variant Style', [], [variant(3, 'a', { wheel_spec_riding_style: '["mtb"]' })]);
  const d = hub(4, 'System Hub', ['i9_system'], [variant(4, 'a', {})]);
  const r = HC.styleChecks([a, b, c, d])[0];
  assert.deepStrictEqual(r.lines, ['**No Style**: no style tag and no variant riding style']);
});

test('known lists: drafts by id; placeholders quiet only their own fields', () => {
  const known = { knownDrafts: [{ id: '5' }], knownPlaceholders: [{ id: '7', fields: ['weight_g', 'freehub_variant_map'] }] };
  assert.ok(HC.knownDraftIds(known).has('5'));
  const errs = ['Variant "a" missing: `weight_g` (variant only)', 'Variant "a" missing: `hub_type`', 'Variant "b" missing: `freehub_variant_map`'];
  const s = HC.splitKnownPlaceholders('gid://shopify/Product/7', errs, known);
  assert.strictEqual(s.suppressed, 2); assert.deepStrictEqual(s.kept, [errs[1]]);
  assert.strictEqual(HC.splitKnownPlaceholders('gid://shopify/Product/8', errs, known).suppressed, 0);
});

test('loadSpacingTable: reads the live table, and falls back to the saved copy on any failure', async () => {
  const js = 'var x=1,STEADY3_SPACINGS={mtb:{front:["15x110mm"],rear:["12x148mm (Boost)"]},gravelroad:{front:[],rear:[]},hybrid:{front:[],rear:[]},bmx:{front:["20x100mm BMX"],rear:[]}},STEADY3_SIZE_ORDER=[];';
  const ok = async (u) => ({ text: async () => (/custom-wheel-builder/.test(u) ? '<script src="//loamlabsusa.com/cdn/shop/t/1/assets/variant-builder.js?v=1">' : js) });
  const live = await HC.loadSpacingTable(ok);
  assert.strictEqual(live.source, 'live theme'); assert.deepStrictEqual(live.table.mtb.front, ['15x110mm']);
  const bad = await HC.loadSpacingTable(async () => { throw new Error('offline'); });
  assert.match(bad.source, /saved copy/); assert.ok(bad.table.mtb);
});

test('runNewChecks and the email block: counts add up, quiet checks print nothing', () => {
  const res = HC.runNewChecks({ products: [rim(2, 'No Depth Rim', null)], table: TABLE });
  assert.strictEqual(HC.issueCount(res), 1);
  const html = HC.renderChecksSection(res, { note: 'Step 2 spacing table: live theme.' });
  assert.match(html, /Rims with no depth \(1\) - RED/); assert.match(html, /<strong>No Depth Rim<\/strong>/); assert.ok(!/Valve stems/.test(html));
  assert.strictEqual(HC.renderChecksSection([], {}), '');
});

test('valve weight: yellow, counts variants with no weight on the variant or the product', () => {
  const v = valve([variant(11, 'Black / 50mm', { weight_g: 9 }), variant(12, 'Black / 60mm', {})]);
  const r = HC.valveChecks([v], []).find((x) => x.id === 'valve_weight');
  assert.strictEqual(r.level, 'yellow'); assert.strictEqual(r.count, 1);
});

test('rims: the three known Reserve Turbulent Aero rims go quiet, a new orphan rim still shows', () => {
  const v = valve([variant(11, 'Black / 50mm', { valve_min_rim_depth_mm: 14, valve_max_rim_depth_mm: 32 })]);
  const res = HC.valveChecks([v], [rim(9716654309683, 'Reserve 88', 88), rim(9716654375219, 'Reserve 77', 77), rim(9809505878323, 'Reserve 99', 99), rim(7, 'New Deep Rim', 80)]).find((x) => x.id === 'rim_orphan');
  assert.strictEqual(res.count, 1); assert.match(res.lines[0], /New Deep Rim/); assert.match(res.intro, /3 known rims/);
});

test('spacing table (committed copy, road boost): 12x110mm front is Gravel/Road only, 12x148mm (Boost) rear is in Gravel/Road', () => {
  const T = require('../lib/step2-spacings.json');
  assert.deepStrictEqual(T.mtb.front, ['15x100mm', '15x110mm', '20x110mm (Boost)', '20x110mm (Non-Boost)']);
  assert.deepStrictEqual(T.gravelroad.rear, ['10x120mm Bolt-On', '10x130mm QR', '10x135mm Bolt-On', '10x135mm QR', '12x135mm', '12x142mm', '12x148mm (Boost)']);
  const front = hub(1, 'Road Front', ['style:mtb'], [variant(1, 'a', { wheel_spec_hub_spacing: '12x110mm', wheel_spec_position: 'Front' })]);
  const rear = hub(2, 'Mtn Rear', ['style:gravelroad'], [variant(2, 'a', { wheel_spec_hub_spacing: '12x148mm (Boost)', wheel_spec_position: 'Rear' })]);
  const okFront = hub(3, 'Road Front OK', ['style:gravelroad'], [variant(3, 'a', { wheel_spec_hub_spacing: '12x110mm', wheel_spec_position: 'Front' })]);
  const [a, b] = HC.spacingChecks([front, rear, okFront], T);
  assert.strictEqual(a.count, 0); assert.strictEqual(b.count, 1); assert.match(b.lines[0], /Road Front/);
});
