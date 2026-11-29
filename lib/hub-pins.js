// Hub pins check (read only). The hub-choice wheel masters pin the price of each hub inside the rim metafield custom.pre_configured_wheel_rules (`hubPriceCents` {front, rear}); the builder
// refuses a master whose pin differs from the live hub variant price. This compares every pin with the live price and writes plain text lines for the daily Data Health email:
//   - everything matches: ONE line ("All N hub pins match the live hub prices");
//   - a difference: one line per hub and side ("Hub X (rear): pinned $A, live $B: N masters will be refused by the builder."), grouped, never one line per rule;
//   - a read or parse problem: one line, and the rest of the audit carries on.
// Nothing is written anywhere. Reads: the masters (tag loamlabs-build), their rim variants (one batch), the rim metafields (one batch), the hub variant prices (one batch).
// Same comparison as the by-hand check data\p321_plus10\pins.mjs.

const money = (c) => '$' + (c / 100).toFixed(2);
const num = (id) => String(id || '').split('/').pop();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** @returns {object[]|null} the rules array of a pre_configured_wheel_rules value, null when it cannot be parsed */
function parseRulesValue(raw) {
    try { const j = JSON.parse(raw); const a = Array.isArray(j) ? j : (j && Array.isArray(j.rules) ? j.rules : null); return a; } catch (e) { return null; }
}

/**
 * Pure comparison.
 * @param {object} p
 *   rules:    [{ rim, rule }] every rule read from the rims (rule.masterVariantGid, rule.hubPriceCents { front, rear })
 *   recipes:  Map(masterVariantId -> { frontHub: variantGid, rearHub: variantGid }) from the masters' build_variant_recipe
 *   hubs:     Map(hubVariantId -> { cents, title } | null) live hub variant prices (null / missing = variant not found)
 * @returns {{ pinned:number, ok:number, groups:{hub:string, side:string, pinned:number, live:number|null, count:number, missing?:boolean}[], noMaster:number }}
 */
function comparePins({ rules, recipes, hubs }) {
    let pinned = 0, ok = 0, noMaster = 0;
    const groups = new Map();
    for (const { rule } of rules || []) {
        const pin = rule && rule.hubPriceCents;
        if (!pin || (pin.front == null && pin.rear == null)) continue;
        pinned++;
        const rec = recipes.get(num(rule.masterVariantGid));
        if (!rec) { noMaster++; continue; }
        let bad = false;
        for (const side of ['front', 'rear']) {
            if (pin[side] == null) continue;
            const id = num(rec[side + 'Hub']);
            const h = hubs.get(id);
            if (!h) { bad = true; const k = `${id}|${side}|missing`; const g = groups.get(k) || { hub: `variant ${id}`, side, pinned: pin[side], live: null, count: 0, missing: true }; g.count++; groups.set(k, g); continue; }
            if (Number(pin[side]) !== h.cents) { bad = true; const k = `${h.title}|${side}|${pin[side]}|${h.cents}`; const g = groups.get(k) || { hub: h.title, side, pinned: Number(pin[side]), live: h.cents, count: 0 }; g.count++; groups.set(k, g); }
        }
        if (!bad) ok++;
    }
    return { pinned, ok, groups: [...groups.values()], noMaster };
}

/** The result of runHubPinCheck or comparePins as lines for the email: [] never, always at least one line. */
function pinLines(result) {
    if (!result) return [];
    if (result.failed) return [`Hub pins: not checked (${result.failed}).`];
    const lines = [];
    for (const g of result.groups) {
        lines.push(g.missing
            ? `Hub ${g.hub} (${g.side}): pinned ${money(g.pinned)}, live variant not found: ${g.count} master${g.count === 1 ? '' : 's'} will be refused by the builder.`
            : `Hub ${g.hub} (${g.side}): pinned ${money(g.pinned)}, live ${money(g.live)}: ${g.count} master${g.count === 1 ? '' : 's'} will be refused by the builder.`);
    }
    if (result.noMaster > 0) lines.push(`Hub pins: ${result.noMaster} pinned rule${result.noMaster === 1 ? '' : 's'} name a master variant that was not found.`);
    if (!lines.length) lines.push(`All ${result.pinned} hub pins match the live hub prices.`);
    return lines;
}

/** How many problems the result holds (they count as audit issues so the email goes out); 0 when everything matches. */
function pinIssueCount(result) {
    if (!result) return 0;
    if (result.failed) return 1;
    return result.groups.length + (result.noMaster > 0 ? 1 : 0);
}

/** The email section ("Hub pins"). '' when no check ran. */
function renderPinsSection(result) {
    const lines = pinLines(result);
    if (!lines.length) return '';
    return `<hr><h2>Hub pins</h2><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
}

const MASTERS_QUERY = `query($cursor: String) { products(first: 25, after: $cursor, query: "tag:'loamlabs-build'") { pageInfo { hasNextPage endCursor }
  edges { node { id title metafield(namespace: "custom", key: "build_recipe") { value } variants(first: 100) { edges { node { id rec: metafield(namespace: "custom", key: "build_variant_recipe") { value } } } } } } } }`;
const VARIANT_NODES_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id price product { id title } } } }`;
const RIM_RULES_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id title rules: metafield(namespace: "custom", key: "pre_configured_wheel_rules") { value } } } }`;

/**
 * Reads the store and compares. client.query({ data: { query, variables } }) -> { body: { data } } (the shopify-api GraphQL client). Never throws: a failure is returned as { failed }.
 */
async function runHubPinCheck(client) {
    const q = async (query, variables) => {
        const r = await client.query({ data: { query, variables } });
        if (r.body && r.body.errors) throw new Error(JSON.stringify(r.body.errors).slice(0, 160));
        return r.body.data;
    };
    try {
        // 1. the masters: their rims (product recipe) and the hubs of each variant (variant recipe)
        const masters = []; let cursor = null;
        for (let page = 0; page < 10; page++) {
            const d = await q(MASTERS_QUERY, { cursor });
            masters.push(...d.products.edges.map((e) => e.node));
            if (!d.products.pageInfo.hasNextPage) break; cursor = d.products.pageInfo.endCursor;
        }
        const recipes = new Map(), rimVariantIds = new Set();
        for (const m of masters) {
            try { const r = m.metafield && JSON.parse(m.metafield.value); const p = (r && r.parts) || {}; for (const k of ['frontRim', 'rearRim']) if (p[k]) rimVariantIds.add(num(p[k])); } catch (e) { /* a master without a readable recipe has no rim to read */ }
            for (const { node: v } of m.variants.edges) {
                try { const r = v.rec && JSON.parse(v.rec.value); if (r && r.frontHub && r.rearHub) recipes.set(num(v.id), { frontHub: r.frontHub.variantGid, rearHub: r.rearHub.variantGid }); } catch (e) { /* hub-choice recipes only */ }
            }
        }
        // 2. the rim products (one batch for the variants, one for the products)
        const rimProducts = new Set();
        const rimIds = [...rimVariantIds].map((id) => `gid://shopify/ProductVariant/${id}`);
        for (let i = 0; i < rimIds.length; i += 100) { const d = await q(VARIANT_NODES_QUERY, { ids: rimIds.slice(i, i + 100) }); for (const n of d.nodes) if (n && n.product) rimProducts.add(n.product.id); }
        const rules = []; const unreadable = [];
        const pids = [...rimProducts];
        for (let i = 0; i < pids.length; i += 50) {
            const d = await q(RIM_RULES_QUERY, { ids: pids.slice(i, i + 50) });
            for (const n of d.nodes) {
                if (!n || !n.rules) continue;
                const arr = parseRulesValue(n.rules.value);
                if (!arr) { unreadable.push(n.title); continue; }
                for (const rule of arr) rules.push({ rim: n.title, rule });
            }
        }
        if (unreadable.length) return { failed: `the rules of ${unreadable.join(', ')} could not be read` };
        // 3. live hub prices (one batch for every hub variant a pinned rule names)
        const hubIds = new Set();
        for (const { rule } of rules) { const pin = rule && rule.hubPriceCents; if (!pin) continue; const rec = recipes.get(num(rule.masterVariantGid)); if (rec) { hubIds.add(num(rec.frontHub)); hubIds.add(num(rec.rearHub)); } }
        const hubs = new Map(); const ids = [...hubIds].map((id) => `gid://shopify/ProductVariant/${id}`);
        for (let i = 0; i < ids.length; i += 100) { const d = await q(VARIANT_NODES_QUERY, { ids: ids.slice(i, i + 100) }); for (const n of d.nodes) if (n) hubs.set(num(n.id), { cents: Math.round(parseFloat(n.price) * 100), title: n.product.title }); }
        const res = comparePins({ rules, recipes, hubs });
        const rims = {}; for (const { rim, rule } of rules) { rims[rim] = rims[rim] || { rules: 0, pinned: 0 }; rims[rim].rules++; if (rule && rule.hubPriceCents) rims[rim].pinned++; }
        res.rims = rims;   // which rims were read (for the console log and the by-hand report)
        return res;
    } catch (e) {
        return { failed: `Shopify could not be read: ${String(e && e.message || e).slice(0, 120)}` };
    }
}

/** emailHtml unchanged when no check ran, else plus the Hub pins section. */
const appendPinsSection = (emailHtml, result) => emailHtml + renderPinsSection(result);

module.exports = { comparePins, pinLines, pinIssueCount, renderPinsSection, appendPinsSection, runHubPinCheck, parseRulesValue };
