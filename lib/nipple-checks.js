// Data Health: nipple products (Dec 24). Pure functions, read only, unit tested.
//   Every product tagged component:nipple needs custom.nipple_lock = locking or standard, a title that says Secure Lock (or SL) or Standard (matching the field),
//   a weight_g and a unit cost on every variant, and a Velonix link (a Watcher rule) on every variant unless the product is tagged watcher-ignore.
//   Berd check: Berd needs locking nipples. Until the builder rule exists (health-known.json "berdNippleRuleLive": false) a product with no valid
//   nipple_lock is only a YELLOW line (the two live products, once); after it, such a product is RED and at least one ACTIVE locking product must be for sale.
//   DRAFT products are checked too, but their results carry draftOnly: true and never count toward the email (issueCount and the email block skip them).
const KNOWN = require('./health-known.json');

const tagsOf = (p) => (Array.isArray(p && p.tags) ? p.tags : []);
const has = (p, t) => tagsOf(p).includes(t);
const num = (id) => String(id || '').split('/').pop();
const meta = (edges) => { const o = {}; for (const e of (edges && edges.edges) || []) if (e && e.node) o[e.node.key] = e.node.value; return o; };
const variantsOf = (p) => ((p.variants && p.variants.edges) || []).map((e) => e.node);
const blank = (x) => x === undefined || x === null || String(x).trim() === '';
const SHOW = 8;
const top = (list) => { const o = list.slice(0, SHOW); if (list.length > SHOW) o.push('and ' + (list.length - SHOW) + ' more'); return o; };
const result = (id, name, level, intro, lines, count, draftOnly) => ({ id, name, level, intro, lines, count: count === undefined ? lines.length : count, draftOnly: !!draftOnly });

const titleLock = (title) => { const t = String(title || '').toLowerCase(); const s = (t.includes('secure lock') || /(^|[^a-z0-9])sl([^a-z0-9]|$)/.test(t)) && !t.includes('non-secure'), n = t.includes('standard'); return s && !n ? 'locking' : n && !s ? 'standard' : null; };

/**
 * @param products  nipple products with variants { id, title, metafields, inventoryItem: { unitCost } } (unitCost undefined = not readable: cost is not checked)
 * @param opts      { ruleVariantIds: Set|null (variant numbers that have a Watcher rule; null = could not be read), berdRuleLive, costReadable }
 */
function nippleChecks(products, opts = {}) {
  const berdLive = opts.berdRuleLive === undefined ? !!KNOWN.berdNippleRuleLive : !!opts.berdRuleLive;
  const rules = opts.ruleVariantIds || null;
  const out = [];
  for (const draftPass of [false, true]) {
    const set = (products || []).filter((p) => has(p, 'component:nipple') && !has(p, 'audit:exclude') && ((p.status === 'ACTIVE') === !draftPass));
    const lockLines = [], titleLines = [], dataLines = [], linkLines = [];
    for (const p of set) {
      const pm = meta(p.metafields), lock = String(pm.nipple_lock || '').trim().toLowerCase();
      const tl = titleLock(p.title);
      const lockBad = lock !== 'locking' && lock !== 'standard';
      if (lockBad) lockLines.push('**' + p.title + '**: `nipple_lock` is ' + (lock ? '"' + lock + '"' : 'empty') + ' (needs locking or standard)' + (!berdLive && !draftPass && !tl ? ', and the title says neither Secure Lock nor Standard' : ''));
      if (lockBad && !berdLive && !draftPass) { /* one note per live product before the Berd rule: the title is folded into the lock line above */ } else if (!tl) titleLines.push('**' + p.title + '**: the title does not say Secure Lock or Standard');
      else if (!lockBad && tl !== lock) titleLines.push('**' + p.title + '**: the title says ' + (tl === 'locking' ? 'Secure Lock' : 'Standard') + ' but `nipple_lock` is ' + lock);
      const vs = variantsOf(p);
      const noW = vs.filter((v) => blank(meta(v.metafields).weight_g)).length;
      const noC = opts.costReadable === false ? 0 : vs.filter((v) => !(v.inventoryItem && v.inventoryItem.unitCost && Number(v.inventoryItem.unitCost.amount) > 0)).length;
      const bits = [];
      if (noW) bits.push('`weight_g` on ' + noW + ' of ' + vs.length + ' variants');
      if (noC) bits.push('unit cost on ' + noC + ' of ' + vs.length + ' variants');
      if (bits.length) dataLines.push('**' + p.title + '**: missing ' + bits.join(', '));
      if (rules && !has(p, 'watcher-ignore')) {
        const noL = vs.filter((v) => !rules.has(num(v.id))).length;
        if (noL) linkLines.push('**' + p.title + '**: ' + noL + ' of ' + vs.length + ' variants have no Velonix link (Watcher rule)');
      }
    }
    const tag = draftPass ? ' (draft products)' : '';
    const lockLevel = draftPass ? 'yellow' : (berdLive ? 'red' : 'yellow');
    const lockIntro = berdLive
      ? 'Berd customers are shown locking nipples only, chosen by nipple_lock. A product without a valid value is hidden from them.'
      : 'The builder does not use nipple_lock yet, so this is only a note: the two live nipple products have no value. It turns red once the Berd rule is live (health-known.json berdNippleRuleLive).';
    out.push(result('nipple_lock' + (draftPass ? '_draft' : ''), 'Nipple lock type' + tag, lockLevel, lockIntro, top(lockLines), lockLines.length, draftPass));
    out.push(result('nipple_title' + (draftPass ? '_draft' : ''), 'Nipple titles say Secure Lock or Standard' + tag, 'yellow', 'The order line shows only the product and variant titles, so the lock type must be in the title and match nipple_lock.', top(titleLines), titleLines.length, draftPass));
    out.push(result('nipple_data' + (draftPass ? '_draft' : ''), 'Nipple weight and unit cost' + tag, 'yellow', 'Every nipple variant needs weight_g (it adds to the wheel weight) and a unit cost.', top(dataLines), dataLines.length, draftPass));
    out.push(result('nipple_link' + (draftPass ? '_draft' : ''), 'Nipple Velonix links' + tag, 'yellow', 'Each nipple variant needs a Vendor Watcher rule (Velonix link) unless the product is tagged watcher-ignore.', top(linkLines), linkLines.length, draftPass));
  }
  if (berdLive) {
    const ok = (products || []).some((p) => has(p, 'component:nipple') && p.status === 'ACTIVE' && String(meta(p.metafields).nipple_lock || '').toLowerCase() === 'locking' && variantsOf(p).some((v) => v.availableForSale));
    out.push(result('nipple_berd', 'Berd has no locking nipple to pick', 'red', 'Berd spokes need locking nipples. At least one active locking nipple product must have a variant for sale.', ok ? [] : ['No active locking nipple product has a variant for sale.'], ok ? 0 : 1, false));
  }
  return out;
}
module.exports = { nippleChecks, titleLock };
