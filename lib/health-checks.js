// Data Health: new checks (Dec 24). Pure functions, read only, unit tested. They work on the products the audit has already read (plus a few small extra reads made in
// api/run-daily-tasks.js) and return { id, name, level, intro, lines, count } per check; renderChecksSection turns them into the email block.
//   1 Valve stems and rim depth   (red)     the builder offers a valve for a rim when the valve variant is for sale and either depth field is empty or the rim depth is inside min..max
//   2 Step 2 spacing table        (red)     every hub variant spacing must be in the live STEADY3_SPACINGS table (BMX hubs against the BMX table)
//   3 Spacing vs riding style     (yellow)  a spacing the table hides for the style the hub is tagged with
//   4 Kit and map targets         (red)     every variant named by required_addon_by_freehub, required_addon_variants and freehub_variant_map exists, is ACTIVE and for sale
//   5 Freehub bodies and kits     (yellow)  the fields the builder reads on them
//   6 Hub riding style            (yellow)  a hub with no style tag and no variant style: the builder ends with no style
// Known drafts and known placeholder fields come from lib/health-known.json (one id per entry, with a note) so the email stays quiet about them.
const KNOWN = require('./health-known.json');
const SPACINGS = require('./step2-spacings.json');

const num = (id) => String(id || '').split('/').pop();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tagsOf = (p) => (Array.isArray(p && p.tags) ? p.tags : []);
const has = (p, t) => tagsOf(p).includes(t);
const meta = (edges) => { const o = {}; for (const e of (edges && edges.edges) || []) if (e && e.node) o[e.node.key] = e.node.value; return o; };
const pMeta = (p) => meta(p.metafields);
const variantsOf = (p) => ((p.variants && p.variants.edges) || []).map((e) => e.node);
const vMeta = (v) => meta(v.metafields);
const isLive = (p) => p.status === 'ACTIVE' && !!p.onlineStoreUrl && !has(p, 'audit:exclude');
const isActive = (p) => p.status === 'ACTIVE';
const blank = (x) => x === undefined || x === null || String(x).trim() === '';
const numOf = (x) => { if (blank(x)) return null; const n = parseFloat(String(x).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const SHOW = 8;
const knownOrphanIds = (known = KNOWN) => new Set((known.knownOrphanRims || []).map((e) => String(e.id)));

function result(id, name, level, intro, lines, count) { return { id, name, level, intro, lines, count: count === undefined ? lines.length : count }; }
const top = (list, n = SHOW) => { const out = list.slice(0, n); if (list.length > n) out.push('and ' + (list.length - n) + ' more'); return out; };

// ---- 1 valves -------------------------------------------------------------------------------------------------------------------------------------------------
/** length in mm from a valve variant title ("Black / 50mm" -> 50, "Black / 16-24mm" -> 24 (the longer end of a range)), null when the title has none */
function valveLengthFromTitle(title) {
  const m = /(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\s*mm/i.exec(String(title || ''));
  return m ? parseFloat(m[2] || m[1]) : null;
}
/** the builder's test: a valve variant fits a rim depth when either valve depth is empty, or the depth is inside min..max */
function valveFits(min, max, depth) { return min === null || max === null || (depth >= min && depth <= max); }

function valveChecks(valveProducts, rimProducts) {
  const bad = [], badNames = new Map();
  const index = new Map(); // variant number -> { fits(depth), ok }
  const forSale = [];      // { min, max }
  for (const p of valveProducts) {
    if (!isActive(p)) continue;
    for (const v of variantsOf(p)) {
      const m = vMeta(v), min = numOf(m.valve_min_rim_depth_mm), max = numOf(m.valve_max_rim_depth_mm), why = [];
      if (valveLengthFromTitle(v.title) === null) why.push('no length in the title');
      if (min === null) why.push('no min rim depth');
      if (max === null) why.push('no max rim depth');
      if (min !== null && max !== null && min > max) why.push('min ' + min + ' is above max ' + max);
      if (why.length) { bad.push(p.title + ' / ' + v.title + ': ' + why.join(', ')); badNames.set(p.title, (badNames.get(p.title) || 0) + 1); }
      index.set(num(v.id), { min, max, sale: !!v.availableForSale });
      if (v.availableForSale) forSale.push({ min, max });
    }
  }
  const out = [];
  const aLines = [...badNames.entries()].map(([t, n]) => '**' + t + '**: ' + n + ' variant' + (n === 1 ? '' : 's') + ' with missing or wrong length or rim depth (for example ' + bad.find((b) => b.startsWith(t + ' / ')).slice(t.length + 3) + ')');
  out.push(result('valve_data', 'Valve stems: length and rim depth', 'red', 'Every active valve stem variant needs a length in its title and both a min and a max rim depth, min not above max. A valve with an empty depth is offered on every rim.', top(aLines), bad.length));
  const wLines = [];
  for (const p of valveProducts) {
    if (!isActive(p)) continue;
    const vs = variantsOf(p), n = vs.filter((v) => blank(vMeta(v).weight_g) && blank(pMeta(p).weight_g)).length;
    if (n) wLines.push('**' + p.title + '**: `weight_g` missing on ' + n + ' of ' + vs.length + ' variants');
  }
  out.push(result('valve_weight', 'Valve stems: weight', 'yellow', 'The builder adds the valve weight to the wheel total. A valve variant with no weight_g (and no product weight) counts as zero.', top(wLines), wLines.reduce((a, l) => a + parseInt(/missing on (\d+)/.exec(l)[1], 10), 0)));
  const rims = rimProducts.filter((p) => isLive(p) && has(p, 'component:rim'));
  const noDepth = [], orphan = [], badIncluded = []; let knownOrphans = 0;
  for (const p of rims) {
    const m = pMeta(p), depth = numOf(m.rim_depth_mm);
    if (/reserve infinity disc turbulent aero/i.test(p.title)) continue; // integrated wheelset: no valve choice
    if (depth === null) { noDepth.push(p.title); continue; }
    if (!forSale.some((x) => valveFits(x.min, x.max, depth))) { if (knownOrphanIds().has(num(p.id))) knownOrphans++; else orphan.push(p.title + ' (depth ' + depth + ' mm)'); }
    const inc = m.included_valve_variant_id;
    if (!blank(inc)) {
      const t = index.get(num(inc));
      if (!t) badIncluded.push(p.title + ': the included valve is not an active valve variant');
      else if (!t.sale) badIncluded.push(p.title + ': the included valve is not for sale');
      else if (!valveFits(t.min, t.max, depth)) badIncluded.push(p.title + ': the included valve does not fit depth ' + depth + ' mm');
    }
  }
  out.push(result('rim_depth', 'Rims with no depth', 'red', 'An active rim with no rim_depth_mm gets no valve filtering in the builder.', top(noDepth.map((t) => '**' + t + '**')), noDepth.length));
  out.push(result('rim_orphan', 'Rims with no valve that fits', 'red', 'An active rim whose depth no for-sale valve variant fits gets no valve choice in the builder.', top(orphan.map((t) => '**' + t + '**')), orphan.length));
  if (knownOrphans) out[out.length - 1].intro += ' ' + knownOrphans + ' known rim' + (knownOrphans === 1 ? '' : 's') + ' (no valve long enough, accepted) not listed.';
  out.push(result('rim_included_valve', 'Rims whose included valve does not work', 'red', 'included_valve_variant_id must point to an active, for-sale valve variant that fits the rim.', top(badIncluded), badIncluded.length));
  return out;
}

// ---- 2 and 3 spacing ------------------------------------------------------------------------------------------------------------------------------------------
const positionOf = (m) => { const x = String(m.wheel_spec_position || '').toLowerCase(); return x.includes('front') ? 'front' : x.includes('rear') ? 'rear' : null; };
const styleTags = (p) => tagsOf(p).filter((t) => t.startsWith('style:')).map((t) => t.slice(6));
const hubsOf = (products) => products.filter((p) => isLive(p) && has(p, 'component:hub') && !has(p, 'component:hub-kit'));
function variantStyles(v) {
  const raw = vMeta(v).wheel_spec_riding_style; if (blank(raw)) return [];
  let a; try { a = JSON.parse(raw); } catch (e) { a = [raw]; }
  return (Array.isArray(a) ? a : [a]).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
}
function spacingChecks(products, table = SPACINGS) {
  const notIn = new Map(), mismatch = new Map();
  const union = (pos) => new Set(['mtb', 'gravelroad', 'hybrid'].flatMap((s) => (table[s] && table[s][pos]) || []));
  for (const p of hubsOf(products)) {
    const bmx = has(p, 'bmx');
    for (const v of variantsOf(p)) {
      const m = vMeta(v), sp = m.wheel_spec_hub_spacing, pos = positionOf(m);
      if (blank(sp) || !pos) continue;
      const allowed = bmx ? new Set((table.bmx && table.bmx[pos]) || []) : union(pos);
      if (!allowed.has(sp)) { const k = p.title + ' | ' + sp; notIn.set(k, (notIn.get(k) || 0) + 1); continue; }
      if (bmx) continue;
      let styles = variantStyles(v).filter((s) => s === 'mtb' || s === 'gravelroad');
      if (!styles.length) styles = styleTags(p).filter((s) => s === 'mtb' || s === 'gravelroad');
      for (const s of styles) if (!((table[s] && table[s][pos]) || []).includes(sp)) { const k = p.title + ' | ' + sp + ' (' + pos + ', ' + s + ')'; mismatch.set(k, (mismatch.get(k) || 0) + 1); }
    }
  }
  const fmt = (map, tail) => [...map.entries()].map(([k, n]) => { const [t, rest] = k.split(' | '); return '**' + t + '**: ' + rest + tail + ' on ' + n + ' variant' + (n === 1 ? '' : 's'); });
  const a = fmt(notIn, ' is not in the Step 2 table'), b = fmt(mismatch, ' is hidden for that riding style');
  return [
    result('spacing_table', 'Hub spacing not in the Step 2 table', 'red', 'A hub spacing that is not in STEADY3_SPACINGS cannot be picked as a slot in Step 2. Add it to the table in the theme or fix the hub label.', top(a), a.length),
    result('spacing_style', 'Hub spacing hidden for its riding style', 'yellow', 'The spacing is in the table, but not for the riding style this hub is tagged with, so the builder hides it there.', top(b), b.length),
  ];
}

// ---- 4 targets --------------------------------------------------------------------------------------------------------------------------------------------------
const gidList = (x) => (Array.isArray(x) ? x : [x]).filter((g) => typeof g === 'string' && g);
/** every target of the three metafields of a variant: [{ field, key, gid }] (key = the freehub name for the two maps) */
function targetsOfVariant(m) {
  const out = [];
  for (const field of ['required_addon_by_freehub', 'freehub_variant_map']) {
    if (blank(m[field])) continue;
    let o; try { o = JSON.parse(m[field]); } catch (e) { out.push({ field, key: '?', gid: null, bad: 'is not valid JSON' }); continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { out.push({ field, key: '?', gid: null, bad: 'is not a freehub-to-variant object' }); continue; }
    for (const [k, g] of Object.entries(o)) for (const gid of gidList(g)) out.push({ field, key: k, gid });
  }
  if (!blank(m.required_addon_variants)) {
    let a; try { a = JSON.parse(m.required_addon_variants); } catch (e) { a = null; out.push({ field: 'required_addon_variants', key: '', gid: null, bad: 'is not valid JSON' }); }
    if (Array.isArray(a)) for (const gid of gidList(a)) out.push({ field: 'required_addon_variants', key: '', gid });
  }
  return out;
}
/** @returns {string[]} the unique target ids of all live hubs (for the one lookup the audit makes) */
function collectTargetIds(products) {
  const ids = new Set();
  for (const p of hubsOf(products)) for (const v of variantsOf(p)) for (const t of targetsOfVariant(vMeta(v))) if (t.gid) ids.add(t.gid);
  return [...ids];
}
/** lookup: Map(gid -> { status, availableForSale } | null) */
function targetChecks(products, lookup) {
  const groups = new Map();
  for (const p of hubsOf(products)) for (const v of variantsOf(p)) for (const t of targetsOfVariant(vMeta(v))) {
    let why = null;
    if (t.bad) why = t.field + ' ' + t.bad;
    else { const r = lookup.get(t.gid); if (!r) why = t.field + (t.key ? ' ' + t.key : '') + ': the variant was not found'; else if (r.status !== 'ACTIVE') why = t.field + (t.key ? ' ' + t.key : '') + ': its product is ' + String(r.status).toLowerCase(); else if (!r.availableForSale) why = t.field + (t.key ? ' ' + t.key : '') + ': not for sale'; }
    if (why) { const k = p.title + ' | ' + why; groups.set(k, (groups.get(k) || 0) + 1); }
  }
  const lines = [...groups.entries()].map(([k, n]) => { const [t, why] = k.split(' | '); return '**' + t + '**: ' + why + ' (' + n + ' variant' + (n === 1 ? '' : 's') + ')'; });
  return [result('targets', 'Kit and freehub map targets', 'red', 'Every variant a hub names as a kit or as a freehub body must exist, be active and be for sale (the builder uses availableForSale, so "continue selling" counts as for sale). What the builder does today with a freehub choice whose body variant is sold out: it still offers the choice and adds the body to the build without a stock check, so the sale fails later, not at the pick. A sold-out kit (required_addon_by_freehub) is different: that freehub choice is hidden, or the hub variant is greyed out.', top(lines), lines.length)];
}

// ---- 5 freehub bodies and kits -------------------------------------------------------------------------------------------------------------------------------
function partChecks(products) {
  const lines = [];
  const one = (p, productKeys, variantKeys, label) => {
    const m = pMeta(p), vs = variantsOf(p), parts = [];
    for (const k of productKeys) if (blank(m[k])) parts.push('`' + k + '`');
    for (const k of variantKeys) { const n = vs.filter((v) => blank(vMeta(v)[k])).length; if (n) parts.push('`' + k + '` on ' + n + ' of ' + vs.length + ' variants'); }
    if (parts.length) lines.push('**' + p.title + '** (' + label + '): missing ' + parts.join(', '));
  };
  for (const p of products) {
    if (!isActive(p) || has(p, 'audit:exclude')) continue;
    if (has(p, 'component:freehub')) one(p, ['lead_time_days'], [], 'freehub body');
    else if (has(p, 'component:hub-kit')) one(p, [], ['weight_g'], 'kit');
  }
  return [result('parts', 'Freehub bodies and kits: missing fields', 'yellow', 'Freehub bodies need a lead time. Kits need a weight. (Freehub bodies have no pairing key or model on purpose, and no weight: the builder adds a freehub body weight on top of the hub weight, so it could count twice.)', top(lines), lines.length)];
}

// ---- 6 hub riding style ---------------------------------------------------------------------------------------------------------------------------------------
function styleChecks(products) {
  const lines = [];
  for (const p of hubsOf(products)) {
    if (styleTags(p).length) continue;
    if (has(p, 'i9_system')) continue; // the System lane takes its style elsewhere
    if (variantsOf(p).some((v) => variantStyles(v).length)) continue;
    lines.push('**' + p.title + '**: no style tag and no variant riding style');
  }
  return [result('hub_style', 'Hubs with no riding style', 'yellow', 'The builder takes the style from the hub tag (style:mtb, style:gravelroad, style:both) or from a variant field. A hub with neither ends with no style.', top(lines), lines.length)];
}

// ---- known lists (quiet the noise) -------------------------------------------------------------------------------------------------------------------------------
const knownDraftIds = (known = KNOWN) => new Set((known.knownDrafts || []).map((e) => String(e.id)));
/** splits product errors into those to show and those that match a known placeholder entry (id + field names); anything else still shows */
function splitKnownPlaceholders(productId, productErrors, known = KNOWN) {
  const entry = (known.knownPlaceholders || []).find((e) => String(e.id) === num(productId));
  if (!entry) return { kept: productErrors, suppressed: 0 };
  const fields = new Set(entry.fields || []);
  const kept = [], sup = [];
  for (const e of productErrors) { const m = /`([a-z0-9_]+)`/.exec(e); (m && fields.has(m[1]) ? sup : kept).push(e); }
  return { kept, suppressed: sup.length };
}

// ---- spacing table: live copy with the committed copy as the fallback -------------------------------------------------------------------------------------
/** reads STEADY3_SPACINGS from the live page's variant-builder.js (public files of our own store); any failure gives the committed copy and says so */
async function loadSpacingTable(fetchFn, origin = 'https://loamlabsusa.com') {
  try {
    const page = await (await fetchFn(origin + '/pages/custom-wheel-builder')).text();
    const m = /\/\/[^"' ]*assets\/variant-builder\.js/.exec(page); if (!m) throw new Error('script link not found');
    const js = await (await fetchFn('https:' + m[0])).text();
    const k = js.search(/STEADY3_SPACINGS\s*=\s*\{/); if (k < 0) throw new Error('table not found');
    const a = js.indexOf('{', k); let d = 0, e = a;
    for (; e < js.length; e++) { if (js[e] === '{') d++; else if (js[e] === '}') { d--; if (!d) break; } }
    const table = JSON.parse(js.slice(a, e + 1).replace(/([{,])\s*([a-z]+)\s*:/g, '$1"$2":'));
    if (!table.mtb || !table.bmx) throw new Error('table looks wrong');
    return { table, source: 'live theme' };
  } catch (e) { return { table: SPACINGS, source: 'saved copy (' + String(e && e.message || e).slice(0, 60) + ')' }; }
}

// ---- all together + email -----------------------------------------------------------------------------------------------------------------------------------
/** @param {object} d { products (audit products + valve/freehub/kit/adapter products), valveProducts, targetLookup: Map, table } */
function runNewChecks(d) {
  const products = d.products || [];
  const valves = d.valveProducts || products.filter((p) => has(p, 'component:valvestem'));
  return [
    ...valveChecks(valves, products),
    ...spacingChecks(products, d.table || SPACINGS),
    ...targetChecks(products, d.targetLookup || new Map()),
    ...partChecks(products),
    ...styleChecks(products),
  ];
}
const issueCount = (results) => results.reduce((a, r) => a + (r.draftOnly ? 0 : r.count), 0);   // draft-only results (new nipple drafts) are never emailed
function renderChecksSection(results, extra = {}) {
  let html = '';
  for (const r of results) {
    if (!r.count || r.draftOnly) continue;
    html += `<hr><h2>${esc(r.name)} (${r.count}) - ${r.level === 'red' ? 'RED' : 'yellow'}</h2><p>${esc(r.intro)}</p><ul>${r.lines.map((l) => `<li>${esc(l).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')}</li>`).join('')}</ul>`;
  }
  if (extra.note) html += `<p><small>${esc(extra.note)}</small></p>`;
  return html;
}

module.exports = { valveLengthFromTitle, valveFits, valveChecks, spacingChecks, collectTargetIds, targetChecks, partChecks, styleChecks, knownDraftIds, splitKnownPlaceholders, loadSpacingTable, runNewChecks, issueCount, renderChecksSection, targetsOfVariant };
