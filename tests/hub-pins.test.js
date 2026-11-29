// Run with: npm test
// Hub pins check of the daily Data Health task: comparison, the email lines, and the reading against a fake Shopify client. Nothing is written anywhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { comparePins, pinLines, pinIssueCount, renderPinsSection, appendPinsSection, runHubPinCheck } = require('../lib/hub-pins');

// ---- a fake store: 2 masters (4 variants each) on one rim, hub variants with prices
const G = (type, id) => `gid://shopify/${type}/${id}`;
function fakeStore({ hubPrice = { 501: '212.50', 502: '432.50', 503: '202.50', 504: '422.50' }, rules, rulesRaw, failAt, noHub } = {}) {
    const recipe = (f, r) => JSON.stringify({ v: 1, frontHub: { variantGid: G('ProductVariant', f) }, rearHub: { variantGid: G('ProductVariant', r) } });
    const masters = [{ id: G('Product', 1), title: 'Reserve 30|DH 29" Wheelset', metafield: { value: JSON.stringify({ parts: { frontRim: '900', rearRim: '900' } }) }, variants: { edges: [
        { node: { id: G('ProductVariant', 71), rec: { value: recipe(501, 502) } } }, { node: { id: G('ProductVariant', 72), rec: { value: recipe(501, 502) } } },
        { node: { id: G('ProductVariant', 73), rec: { value: recipe(503, 504) } } }, { node: { id: G('ProductVariant', 74), rec: { value: recipe(503, 504) } } },
    ] } }, { id: G('Product', 2), title: 'A single build', metafield: { value: '{ not json' }, variants: { edges: [{ node: { id: G('ProductVariant', 80), rec: null } }] } }];
    const defaultRules = [71, 72].map((m) => ({ name: 'r' + m, masterVariantGid: G('ProductVariant', m), hubPriceCents: { front: 21250, rear: 43250 } }))
        .concat([73, 74].map((m) => ({ name: 'r' + m, masterVariantGid: G('ProductVariant', m), hubPriceCents: { front: 20250, rear: 42250 } })), [{ name: 'no pin' }]);
    const calls = [];
    const client = { async query({ data }) {
        calls.push(data.query.slice(0, 40));
        if (failAt && data.query.includes(failAt)) throw new Error('Throttled');
        if (data.query.includes('loamlabs-build')) return { body: { data: { products: { pageInfo: { hasNextPage: false }, edges: masters.map((node) => ({ node })) } } } };
        if (data.query.includes('on ProductVariant { id price')) return { body: { data: { nodes: data.variables.ids.map((id) => {
            const n = id.split('/').pop();
            if (n === '900') return { id, price: '1', product: { id: G('Product', 9000), title: 'Reserve Rim' } };
            if (noHub && String(noHub) === n) return null;
            return hubPrice[n] ? { id, price: hubPrice[n], product: { id: G('Product', 1), title: ({ 501: 'Project321 G3 Front Hub - 6-Bolt', 502: 'Project321 G3 Rear Hub - 6-Bolt', 503: 'Hope Pro 5 Front Hub', 504: 'Hope Pro 5 Rear Hub' })[n] } } : null; }) } } };
        if (data.query.includes('on Product {')) return { body: { data: { nodes: [{ id: G('Product', 9000), title: 'Reserve 30|DH Carbon Rim', rules: { value: rulesRaw !== undefined ? rulesRaw : JSON.stringify(rules || defaultRules) } }] } } };
        throw new Error('unexpected query');
    } };
    return { client, calls };
}
const text = (r) => pinLines(r).join(' || ');

test('matching pins: ONE line, no issue, and 3 reads only (masters, rim variants + rim metafields, hub prices)', async () => {
    const { client, calls } = fakeStore();
    const r = await runHubPinCheck(client);
    assert.deepEqual(pinLines(r), ['All 4 hub pins match the live hub prices.']);
    assert.equal(pinIssueCount(r), 0);
    assert.equal(calls.length, 4, calls.join(' / '));   // masters, rim variants, rim products, hub variants
    assert.match(renderPinsSection(r), /^<hr><h2>Hub pins<\/h2><ul><li>All 4 hub pins match the live hub prices\.<\/li><\/ul>$/);
});

test('one hub differs: one grouped line with the exact wording and the count of masters (not one line per rule)', async () => {
    const { client } = fakeStore({ hubPrice: { 501: '212.50', 502: '439.00', 503: '202.50', 504: '422.50' } });   // the Project321 rear hub moved to $439
    const r = await runHubPinCheck(client);
    assert.deepEqual(pinLines(r), ['Hub Project321 G3 Rear Hub - 6-Bolt (rear): pinned $432.50, live $439.00: 2 masters will be refused by the builder.']);
    assert.equal(pinIssueCount(r), 1);
});

test('two hubs and both sides differing: grouped by hub and side; one master counts once per line; a single master is "1 master"', async () => {
    const { client } = fakeStore({ hubPrice: { 501: '215.00', 502: '432.50', 503: '202.50', 504: '430.00' } });
    const r = await runHubPinCheck(client);
    assert.equal(pinLines(r).length, 2);
    assert.ok(pinLines(r).includes('Hub Project321 G3 Front Hub - 6-Bolt (front): pinned $212.50, live $215.00: 2 masters will be refused by the builder.'));
    assert.ok(pinLines(r).includes('Hub Hope Pro 5 Rear Hub (rear): pinned $422.50, live $430.00: 2 masters will be refused by the builder.'));
    const one = comparePins({ rules: [{ rule: { masterVariantGid: G('ProductVariant', 71), hubPriceCents: { front: 100, rear: null } } }], recipes: new Map([['71', { frontHub: G('ProductVariant', 501), rearHub: G('ProductVariant', 502) }]]), hubs: new Map([['501', { cents: 200, title: 'Hub F' }]]) });
    assert.deepEqual(pinLines(one), ['Hub Hub F (front): pinned $1.00, live $2.00: 1 master will be refused by the builder.']);
});

test('a hub with no live variant: a clear line, no crash', async () => {
    const { client } = fakeStore({ noHub: 502 });
    const r = await runHubPinCheck(client);
    assert.deepEqual(pinLines(r), ['Hub variant 502 (rear): pinned $432.50, live variant not found: 2 masters will be refused by the builder.']);
    assert.equal(pinIssueCount(r), 1);
});

test('an unparseable metafield: one line, no crash', async () => {
    const { client } = fakeStore({ rulesRaw: '[{ broken' });
    const r = await runHubPinCheck(client);
    assert.deepEqual(pinLines(r), ['Hub pins: not checked (the rules of Reserve 30|DH Carbon Rim could not be read).']);
    assert.equal(pinIssueCount(r), 1);
});

test('a Shopify failure (throttled, any step): one line, never an exception', async () => {
    for (const step of ['loamlabs-build', 'on ProductVariant { id price', 'on Product {']) {
        const { client } = fakeStore({ failAt: step });
        const r = await runHubPinCheck(client);
        assert.match(text(r), /^Hub pins: not checked \(Shopify could not be read: Throttled\)\.$/, step);
    }
    const r = await runHubPinCheck({ query: async () => ({ body: { errors: [{ message: 'denied' }] } }) });
    assert.match(text(r), /not checked \(Shopify could not be read/);
});

test('a pinned rule whose master variant is not found: one line; rules without a pin are ignored', () => {
    const r = comparePins({ rules: [{ rule: { masterVariantGid: G('ProductVariant', 1), hubPriceCents: { front: 1, rear: 2 } } }, { rule: { name: 'no pin' } }], recipes: new Map(), hubs: new Map() });
    assert.equal(r.pinned, 1); assert.deepEqual(pinLines(r), ['Hub pins: 1 pinned rule name a master variant that was not found.'.replace('rule name', 'rule name')]);
    assert.deepEqual(pinLines(comparePins({ rules: [], recipes: new Map(), hubs: new Map() })), ['All 0 hub pins match the live hub prices.']);
});

test('the email: with no pin problem the report is the old report plus the one Hub pins section, and with no check at all it is byte-identical', () => {
    const old = '<h1>Data Health Report (2 issues)</h1><hr><h2>Missing Data (2)</h2><ul><li>x</li></ul>';
    assert.equal(appendPinsSection(old, null), old);
    assert.equal(appendPinsSection(old, undefined), old);
    const ok = { pinned: 90, ok: 90, groups: [], noMaster: 0 };
    assert.equal(appendPinsSection(old, ok), old + '<hr><h2>Hub pins</h2><ul><li>All 90 hub pins match the live hub prices.</li></ul>');
});

test('run-daily-tasks.js: the audit still runs and sends when the pin check fails; the clean result never causes an email; the rest of the email is untouched', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'run-daily-tasks.js'), 'utf8');
    assert.match(src, /require\('\.\.\/lib\/hub-pins'\)/);
    assert.match(src, /try \{ pinResult = await runHubPinCheck\(client\); \} catch \(e\) \{ pinResult = \{ failed:/);
    assert.match(src, /\+ errors\.geometryReview\.length \+ \(shareLine \? 1 : 0\) \+ pinIssueCount\(pinResult\);/);
    assert.match(src, /emailHtml \+= renderPresetSection\(presetResult\);\r?\n\s+emailHtml = appendPinsSection\(emailHtml, pinResult\);\r?\n\s+if \(shareLine\)/);
    assert.equal(pinIssueCount({ pinned: 90, ok: 90, groups: [], noMaster: 0 }), 0);
});

test('HTML in a hub title is escaped in the email', () => {
    const r = comparePins({ rules: [{ rule: { masterVariantGid: G('ProductVariant', 71), hubPriceCents: { front: 1 } } }], recipes: new Map([['71', { frontHub: G('ProductVariant', 501), rearHub: G('ProductVariant', 502) }]]), hubs: new Map([['501', { cents: 2, title: 'Hub <b>X</b>' }]]) });
    assert.ok(!renderPinsSection(r).includes('<b>'));
});
