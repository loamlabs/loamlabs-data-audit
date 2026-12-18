// lib/berd-decision-check.js
// New hubs with no Berd decision, for the daily Data Health email (read only: it only looks at the products the audit has already read).
//   - A "hub" is a product tagged component:hub that is not tagged component:hub-kit (end cap and conversion kits carry the hub tag) and not tagged audit:exclude.
//   - A hub is DECIDED when custom.berd_compatible has any value (ok, inserts, no, check) on the product or on any of its variants.
//   - Baseline (lib/berd-baseline.json): the hubs counted as decided on 2026-12-18 without writing anything to the store. Only an ACTIVE hub that is NOT on that list
//     and has no decision is reported, so a draft made long ago and activated later is caught too. Non-Active products are never reported (the audit skips them).
//   - One line per hub (vendor, title, the date it was published, else created), ten of them, then "and N more". The date is only a hint of when it went live.
const BASELINE = require('./berd-baseline.json');

const num = (id) => String(id || '').split('/').pop();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const SHOW = 10;

const tagsOf = (p) => (Array.isArray(p && p.tags) ? p.tags : []);
const isBerdHub = (p) => tagsOf(p).includes('component:hub') && !tagsOf(p).includes('component:hub-kit') && !tagsOf(p).includes('audit:exclude');

const metaValue = (edges, key) => {
    for (const e of edges || []) { const n = e && e.node; if (n && n.key === key && String(n.value == null ? '' : n.value).trim() !== '') return String(n.value).trim(); }
    return '';
};
/** any value of custom.berd_compatible on the product or on any variant */
function hasBerdDecision(p) {
    if (metaValue(p && p.metafields && p.metafields.edges, 'berd_compatible')) return true;
    return ((p && p.variants && p.variants.edges) || []).some((v) => metaValue(v && v.node && v.node.metafields && v.node.metafields.edges, 'berd_compatible'));
}

/** @returns {object[]} the products to list, oldest first: ACTIVE hub, not on the baseline, no decision */
function newHubsWithoutDecision(products, baseline = BASELINE) {
    const known = new Set((baseline && baseline.ids ? baseline.ids : []).map(String));
    return (products || [])
        .filter((p) => p && p.status === 'ACTIVE' && isBerdHub(p) && !known.has(num(p.id)) && !hasBerdDecision(p))
        .sort((a, b) => String(a.publishedAt || a.createdAt || '').localeCompare(String(b.publishedAt || b.createdAt || '')));
}

const dayOf = (p) => String(p.publishedAt || p.createdAt || '').slice(0, 10);
/** plain lines for the email */
function berdLines(list) {
    const lines = list.slice(0, SHOW).map((p) => `${p.vendor ? p.vendor + ': ' : ''}${p.title}${dayOf(p) ? ` (${p.publishedAt ? 'published' : 'created'} ${dayOf(p)})` : ''}`);
    if (list.length > SHOW) lines.push(`and ${list.length - SHOW} more`);
    return lines;
}

/** the email section, '' when there is nothing to list */
function renderBerdSection(list) {
    if (!list || !list.length) return '';
    return `<hr><h2>Berd decision needed (${list.length})</h2><p>New hubs with no Berd decision yet. In the Component library (Hubs tab) set Berd compatible to ok, inserts, no or check; ok clears the line.</p><ul>${berdLines(list).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
}

/** never throws: a failed check is a log line, not a failed audit */
function safeBerdCheck(products, baseline) {
    try { return newHubsWithoutDecision(products, baseline); } catch (e) { console.error('Berd decision check failed:', e && e.message); return []; }
}

module.exports = { isBerdHub, hasBerdDecision, newHubsWithoutDecision, berdLines, renderBerdSection, safeBerdCheck, BASELINE, SHOW };
