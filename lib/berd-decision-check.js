// lib/berd-decision-check.js
// New hubs with no Berd decision, for the daily Data Health email (read only: it only looks at the products the audit has already read).
//   - A "hub" is a product tagged component:hub that is not tagged component:hub-kit (end cap and conversion kits carry the hub tag) and not tagged audit:exclude.
//   - A hub is DECIDED when custom.berd_compatible has any value (ok, inserts, no, check) on the product or on any of its variants.
//   - Baseline (lib/berd-baseline.json): the hubs counted as decided on 2026-12-18 without writing anything to the store. Only an ACTIVE hub that is NOT on that list
//     and has no decision is reported, so a draft made long ago and activated later is caught too. Non-Active products are never reported (the audit skips them).
//   - One line per hub (vendor, title, the date it was published, else created), ten of them, then "and N more". The date is only a hint of when it went live.
//   - RED FLAG (Dec 18): a listed hub that is a 6-bolt J-bend with a small rotor-side flange gets a short note on its own line. Berd spokes cannot be used on the OneUp 6-bolt hubs because the rotor
//     bolt sits in line with the spoke holes, so the holes cannot be drilled; the smaller the flange diameter (the circle the spoke holes sit on), the closer the holes are to the rotor bolts.
//     Straight pull hubs (spoke holes run across the rotor bolts), hook flange hubs and Centerlock hubs (no rotor bolts) never get the note. Nothing is read beyond what the audit already reads.
const BASELINE = require('./berd-baseline.json');

const num = (id) => String(id || '').split('/').pop();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const SHOW = 10;

// RED FLAG threshold: a new 6-bolt J-bend (Classic Flange) hub whose ROTOR-SIDE flange diameter is this many millimetres or LESS is marked red. Change this one number to move the line.
// OneUp's hubs (blocked for Berd) are 52 mm; the closest J-bend hubs sold are Project321 G3 rear 55, Tune Micro, ClimbHill and KillHill 55.5, ERASE V2 MTB 56, so 56 catches those too.
const RED_FLAG_MM = 56;
const ONEUP_MM = 52; // named in the note so the reader has the blocked case to compare with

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

// ---- red flag --------------------------------------------------------------------------------------------------------------------------------------------------
const norm = (v) => String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');
/** the variant's metafields (key -> value) with the product's as the fallback, one object per variant (a product with no variant edges gives one object of the product's own) */
function variantMetas(p) {
    const pm = {}; for (const e of (p && p.metafields && p.metafields.edges) || []) if (e && e.node) pm[e.node.key] = e.node.value;
    const vs = ((p && p.variants && p.variants.edges) || []).map((v) => { const m = {}; for (const e of (v && v.node && v.node.metafields && v.node.metafields.edges) || []) if (e && e.node) m[e.node.key] = e.node.value; return { ...pm, ...m }; });
    return vs.length ? vs : [pm];
}
/** the brake interface value (a JSON list like ["6-Bolt","Centerlock"] or plain text) as a list of normalized names ('6bolt', 'centerlock', 'nodisc', 'rimbrake'; plural 's' ignored) */
function brakeList(value) {
    let list = [value];
    try { const a = JSON.parse(value); if (Array.isArray(a)) list = a; } catch (e) { /* plain text */ }
    return list.map((x) => norm(x).replace(/s$/, ''));
}
/** does this brake interface value offer 6-bolt at all (kept for reference)? */
function offersSixBolt(value) { return brakeList(value).includes('6bolt'); }
/** Jerry's rule (Dec 20): a variant is judged only when it is 6-bolt ONLY. Any variant that also lists Centerlock, No Disc or Rim Brake is left out: the 6-bolt rotor then goes on the
 *  Centerlock splines through an adapter (Project321 6-Lock / RG3), so no rotor bolt sits in the flange next to the spoke holes. */
const NOT_SIX_ONLY = ['centerlock', 'nodisc', 'rimbrake'];
function sixBoltOnly(value) { const l = brakeList(value); return l.includes('6bolt') && !l.some((x) => NOT_SIX_ONLY.includes(x)); }
const diameter = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; };
const mmText = (n) => String(Math.round(n * 100) / 100);

/**
 * null = no note; { kind: 'small', mm } = red flag; { kind: 'missing' } = a 6-bolt J-bend with no flange diameter.
 * Rule: hub type Classic Flange (custom.hub_type), brake interface is 6-Bolt ONLY, no Centerlock, No Disc or Rim Brake (custom.wheel_spec_brake_interface, per variant), and the rotor-side flange diameter at or below RED_FLAG_MM.
 * The rotor side is custom.hub_flange_diameter_left (front: the disc side is the left flange; rear: the non-drive side is the left flange; checked against the OneUp variants: 52 left, 48 right).
 * The smallest value across the hub's 6-bolt-only variants is used; a hub with none of those gets nothing.
 */
function redFlagOf(p) {
    const metas = variantMetas(p);
    const typed = metas.filter((m) => norm(m.hub_type) === 'classicflange');
    const six = typed.filter((m) => sixBoltOnly(m.wheel_spec_brake_interface));
    if (!six.length) return null;
    const values = six.map((m) => diameter(m.hub_flange_diameter_left)).filter((n) => n !== null);
    if (!values.length) return { kind: 'missing' };
    const mm = Math.min(...values);
    return mm <= RED_FLAG_MM ? { kind: 'small', mm } : null;
}
/** the note appended to the hub's line, '' for no red flag */
function redFlagNote(p) {
    const r = redFlagOf(p);
    if (!r) return '';
    if (r.kind === 'missing') return ' - flange size missing: check by hand';
    return ` - RED FLAG: 6-bolt J-bend, rotor-side flange ${mmText(r.mm)} mm (OneUp, blocked, is ${ONEUP_MM}). Ask the maker about drill access, then set the Berd decision.`;
}

/** @returns {object[]} the products to list, oldest first: ACTIVE hub, not on the baseline, no decision */
function newHubsWithoutDecision(products, baseline = BASELINE) {
    const known = new Set((baseline && baseline.ids ? baseline.ids : []).map(String));
    return (products || [])
        .filter((p) => p && p.status === 'ACTIVE' && isBerdHub(p) && !known.has(num(p.id)) && !hasBerdDecision(p))
        .sort((a, b) => String(a.publishedAt || a.createdAt || '').localeCompare(String(b.publishedAt || b.createdAt || '')));
}

const dayOf = (p) => String(p.publishedAt || p.createdAt || '').slice(0, 10);
const safeNote = (p) => { try { return redFlagNote(p); } catch (e) { return ''; } }; // a note that cannot be worked out is simply left off
/** plain lines for the email */
function berdLines(list) {
    const lines = list.slice(0, SHOW).map((p) => `${p.vendor ? p.vendor + ': ' : ''}${p.title}${dayOf(p) ? ` (${p.publishedAt ? 'published' : 'created'} ${dayOf(p)})` : ''}${safeNote(p)}`);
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

module.exports = { isBerdHub, hasBerdDecision, newHubsWithoutDecision, berdLines, renderBerdSection, safeBerdCheck, redFlagOf, redFlagNote, offersSixBolt, sixBoltOnly, RED_FLAG_MM, ONEUP_MM, BASELINE, SHOW };
