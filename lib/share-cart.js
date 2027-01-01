// Shared-CART links (save-shared-cart / get-shared-cart): one short link that lets the opener's browser re-make a whole cart.
// Pure helpers + handler factories: the real Redis, clock and random source are passed in, tests pass fakes. The build endpoints (lib/share-build.js) are not changed;
// this file only re-uses their helpers (ids, origin list, CORS, rate-limit counter, shape locks).
//
// Stored under its own key prefix  shared_cart:<id>  as  { v: 1, cart: { v: 1, builds: [...], lines: [...] }, meta: { createdAt, origin, themeRole, automation, isTest, testReason, host } }.
// The snapshot holds only IDENTITY AND CHOICES: the saved build states and, for everything else, variant id + quantity + the few named fields. Prices, fee lines, lengths, lead times,
// totals, display text and discounts are never stored: the opener's page re-makes them from today's store data.
const crypto = require('crypto');
const { readOrigin, classifyTest } = require('./abandoned-log');
const B = require('./share-build');
const { isPlain, depthOk, hasBadKey, clientIp, cors, hasAngle, limitsOk, originAllowed, checkBuild, newId, idValid, overLimit, META_KEYS } = B;

const MAX_BYTES = 150 * 1024;                              // whole snapshot (a real build is about 5 KB; the biggest old fixtures 40 KB)
const MAX_BUILDS = 6;                                      // release 1 sends one; the server is ready for more
const MAX_LINES = 60;
const MAX_BUILD_BYTES = 60 * 1024;                         // same cap as one shared build
const TTL_SECONDS = B.TTL_SECONDS;                         // 12 months, restarted every time a link is opened
const SAVE_LIMIT = { max: 60, windowSeconds: 3600 };       // per IP per hour (counted separately from build links)
const GET_LIMIT = { max: 600, windowSeconds: 3600 };
const SAVE_GLOBAL_HOUR = { max: 300, windowSeconds: 3600 };
const SAVE_GLOBAL_DAY = { max: 2000, windowSeconds: 86400 };
const DEDUPE_SECONDS = 3600;
const SAVE_COUNT_ALERT = 500;
const COUNTER_KEEP_SECONDS = 3 * 86400;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const saveCountKey = (ms) => 'stats:share:cart-saves:' + utcDay(ms);

const TOP_KEYS = ['v', 'builds', 'lines'];
const LINE_KINDS = ['accessory', 'spare_spokes', 'plain', 'hub_bundle'];
const LINE_KEYS = ['kind', 'variantId', 'quantity', 'wheel', 'category', 'spareColor', 'spareSide', 'spareForBuild', 'forBuild', 'bundleId', 'kitFor'];
const SAFE_TEXT = /^[A-Za-z0-9 _.,&'"()\/+-]{0,60}$/;      // short plain labels only (no < > = : ; @ and no links)
const SAFE_REF = /^[A-Za-z0-9_-]{1,80}$/;                  // a build id
// Price-like keys are REMOVED from every saved build state (the builder re-prices from today's store data). costInCents is removed too.
const PRICE_KEYS = new Set(['price', 'priceCents', 'costInCents', 'cost', 'compareAtPrice', 'compareAt', 'totalPrice', 'total', 'subtotal', 'discount', 'discountCents']);
// Keys that must never appear anywhere in a snapshot: customer data and cart identity.
const FORBIDDEN_KEY = /(e-?mail|phone|address|first_?name|last_?name|customer_?name|full_?name|note|token|cart_?id|cart_?token|checkout|password|secret|api_?key|discount_?code|coupon|gift_?card|attributes)/i;

function stripPrices(v) {
  if (Array.isArray(v)) return v.map(stripPrices);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) { if (PRICE_KEYS.has(k)) continue; o[k] = stripPrices(v[k]); } return o; }
  return v;
}
function walk(v, fn) {
  if (typeof v === 'string') return fn('str', v);
  if (Array.isArray(v)) return v.some((x) => walk(x, fn));
  if (v && typeof v === 'object') return Object.keys(v).some((k) => fn('key', k) || walk(v[k], fn));
  return false;
}
const hasBadKeyName = (v) => walk(v, (t, x) => t === 'key' && FORBIDDEN_KEY.test(x));
// no web address that is not https, no script or data addresses, anywhere in any text value
const hasBadAddress = (v) => walk(v, (t, x) => t === 'str' && (/http:\/\//i.test(x) || /^\s*(javascript|data|vbscript|file):/i.test(x)));
// Builds that use the customer's OWN parts (customerSupplied / ownParts in the state) are stored like any other build. The recipient's confirmation is never stored:
// the two flags below are cart line properties the recipient's own page writes after they tick the box, so they are removed wherever they appear in a build state.
const CONFIRM_KEYS = new Set(['_customer_parts_confirmed', '_own_parts_need_confirm']);
function stripConfirmFlags(v) {
  if (Array.isArray(v)) return v.map(stripConfirmFlags);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) { if (CONFIRM_KEYS.has(k.toLowerCase())) continue; o[k] = stripConfirmFlags(v[k]); } return o; }
  return v;
}

/** @returns {{ok:true, cart:{v:1,builds:object[],lines:object[]}, meta:object}|{ok:false, error:string}} */
function checkCart(body) {
  if (!isPlain(body)) return { ok: false, error: 'The cart must be a JSON object.' };
  const keys = Object.keys(body);
  if (!keys.length) return { ok: false, error: 'No cart data provided' };
  const unknown = keys.filter((k) => !TOP_KEYS.includes(k) && !META_KEYS.includes(k));
  if (unknown.length) return { ok: false, error: 'Unexpected field in the cart: ' + String(unknown[0]).slice(0, 40) };
  if (body.v !== 1) return { ok: false, error: 'The cart must say v: 1.' };
  const builds = body.builds === undefined ? [] : body.builds; const lines = body.lines === undefined ? [] : body.lines;
  if (!Array.isArray(builds) || !Array.isArray(lines)) return { ok: false, error: 'builds and lines must be lists.' };
  if (!builds.length && !lines.length) return { ok: false, error: 'The cart is empty.' };
  if (builds.length > MAX_BUILDS) return { ok: false, error: 'This cart has too many custom builds to share (up to ' + MAX_BUILDS + ').' };
  if (lines.length > MAX_LINES) return { ok: false, error: 'This cart has too many other items to share (up to ' + MAX_LINES + ').' };
  if (!depthOk(body) || hasBadKey(body)) return { ok: false, error: 'The cart has a forbidden shape.' };
  if (hasBadKeyName(body)) return { ok: false, error: 'The cart contains a field that is not allowed.' };
  if (hasAngle(body)) return { ok: false, error: 'The cart contains characters that are not allowed (< or >).' };
  if (hasBadAddress(body)) return { ok: false, error: 'The cart contains a web address that is not https.' };
  const outBuilds = [];
  for (let i = 0; i < builds.length; i++) {
    const c = checkBuild(builds[i]);
    if (!c.ok) return { ok: false, error: 'Build ' + (i + 1) + ': ' + c.error };
    if (Object.keys(c.meta).length) return { ok: false, error: 'Build ' + (i + 1) + ' carries a field that is not allowed.' };
    if (!['Front', 'Rear', 'Wheel Set'].includes(c.build.buildType)) return { ok: false, error: 'Build ' + (i + 1) + ' is not finished (no wheel type).' };
    const clean = stripConfirmFlags(stripPrices(c.build));
    if (Buffer.byteLength(JSON.stringify(clean)) > MAX_BUILD_BYTES) return { ok: false, error: 'Build ' + (i + 1) + ' is too large to share.' };
    outBuilds.push(clean);
  }
  const buildIds = new Set(outBuilds.map((b) => b.buildId).filter((x) => typeof x === 'string'));
  const outLines = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; const at = 'Item ' + (i + 1) + ': ';
    if (!isPlain(l)) return { ok: false, error: at + 'must be an object.' };
    const bad = Object.keys(l).find((k) => !LINE_KEYS.includes(k)); if (bad) return { ok: false, error: at + 'unexpected field ' + String(bad).slice(0, 40) + '.' };
    if (!LINE_KINDS.includes(l.kind)) return { ok: false, error: at + 'kind must be accessory, spare_spokes, plain or hub_bundle.' };
    const vid = typeof l.variantId === 'number' && Number.isSafeInteger(l.variantId) ? String(l.variantId) : l.variantId;
    if (typeof vid !== 'string' || !/^[1-9][0-9]{4,19}$/.test(vid)) return { ok: false, error: at + 'variantId must be a number (5 to 20 digits).' };
    if (!Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 99) return { ok: false, error: at + 'quantity must be a whole number from 1 to 99.' };
    const out = { kind: l.kind, variantId: vid, quantity: l.quantity };
    for (const k of ['wheel', 'category', 'spareColor', 'spareSide']) if (l[k] !== undefined && l[k] !== null) { if (typeof l[k] !== 'string' || !SAFE_TEXT.test(l[k])) return { ok: false, error: at + k + ' must be short plain text.' }; out[k] = l[k]; }
    if (l.spareForBuild !== undefined && l.spareForBuild !== null) {
      if (typeof l.spareForBuild !== 'string' || !SAFE_REF.test(l.spareForBuild)) return { ok: false, error: at + 'spareForBuild must be a build id.' };
      if (!buildIds.has(l.spareForBuild)) return { ok: false, error: at + 'spareForBuild does not match a build in this cart.' };
      out.spareForBuild = l.spareForBuild;
    }
    if (l.forBuild !== undefined && l.forBuild !== null) {
      if (l.kind === 'plain' || l.kind === 'hub_bundle') return { ok: false, error: at + 'forBuild belongs only on accessory or spare spoke items.' };
      if (typeof l.forBuild !== 'string' || !SAFE_REF.test(l.forBuild)) return { ok: false, error: at + 'forBuild must be a build id.' };
      if (!buildIds.has(l.forBuild)) return { ok: false, error: at + 'forBuild does not match a build in this cart.' };
      out.forBuild = l.forBuild;
    }
    if (l.bundleId !== undefined && l.bundleId !== null) {
      if (l.kind !== 'hub_bundle') return { ok: false, error: at + 'bundleId belongs only on hub bundle items.' };
      if (typeof l.bundleId !== 'string' || !SAFE_REF.test(l.bundleId)) return { ok: false, error: at + 'bundleId must be a short id (letters, digits, _ and -).' };
      out.bundleId = l.bundleId;
    }
    if (l.kind === 'hub_bundle' && !out.bundleId) return { ok: false, error: at + 'a hub bundle item needs a bundleId.' };
    if (l.kitFor !== undefined && l.kitFor !== null) {
      if (l.kind !== 'hub_bundle') return { ok: false, error: at + 'kitFor belongs only on hub bundle items.' };
      const kf = typeof l.kitFor === 'number' && Number.isSafeInteger(l.kitFor) ? String(l.kitFor) : l.kitFor;
      if (typeof kf !== 'string' || !/^[1-9][0-9]{4,19}$/.test(kf)) return { ok: false, error: at + 'kitFor must be a variant number (5 to 20 digits).' };
      out.kitFor = kf;
    }
    if (l.kind !== 'spare_spokes' && (out.spareColor || out.spareSide || out.spareForBuild)) return { ok: false, error: at + 'spare fields belong only on spare spoke items.' };
    outLines.push(out);
  }
  // kitFor must name the variant of ANOTHER hub bundle line with the same bundleId.
  for (let i = 0; i < outLines.length; i++) {
    const o = outLines[i]; if (!o.kitFor) continue;
    if (!outLines.some((x, j) => j !== i && x.kind === 'hub_bundle' && x.bundleId === o.bundleId && x.variantId === o.kitFor)) return { ok: false, error: 'Item ' + (i + 1) + ': kitFor does not match another item of the same hub bundle.' };
  }
  const meta = {}; for (const k of keys) if (META_KEYS.includes(k)) meta[k] = body[k];
  return { ok: true, cart: { v: 1, builds: outBuilds, lines: outLines }, meta };
}

function createSaveHandler({ redis, now = () => Date.now(), randomInt = crypto.randomInt }) {
  return async (req, res) => {
    cors(req, res, 'POST, OPTIONS');
    const origin = req.headers && req.headers.origin;
    if (req.method === 'OPTIONS') return res.status(originAllowed(origin) ? 204 : 403).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
    if (!originAllowed(origin)) return res.status(403).json({ error: 'This site may not save carts.' });
    if (await overLimit(redis, 'cart-save', clientIp(req), SAVE_LIMIT, now())) return res.status(429).json({ error: 'Too many saves. Please try again later.' });
    try {
      const body = req.body;
      const text = JSON.stringify(body === undefined ? null : body);
      if (Buffer.byteLength(text) > MAX_BYTES) return res.status(413).json({ error: 'This cart is too large to share as a link.' });
      const checked = checkCart(body);
      if (!checked.ok) return res.status(400).json({ error: checked.error });
      const o = readOrigin(checked.meta);
      const t = classifyTest(checked.meta, { origin });
      let host = ''; try { host = new URL(origin).hostname; } catch (e) { host = ''; }
      const entry = { v: 1, cart: checked.cart, meta: { createdAt: new Date(now()).toISOString(), origin: o, themeRole: checked.meta.themeRole ? String(checked.meta.themeRole).slice(0, 20) : null, automation: checked.meta.automation === true, isTest: t.isTest, testReason: t.reason, host } };
      const value = JSON.stringify(entry);
      const dedupeKey = 'shared_cart_dedupe:' + crypto.createHash('sha256').update(clientIp(req) + '|' + String(origin) + '|' + JSON.stringify(checked.meta) + '|' + JSON.stringify(checked.cart)).digest('hex');
      try { const known = await redis.get(dedupeKey); if (known && typeof known === 'string' && idValid(known) && await redis.get('shared_cart:' + known)) return res.status(200).json({ shareId: known }); } catch (e) { /* no de-duplication this time */ }
      if (await overLimit(redis, 'cart-save-all-hour', 'all', SAVE_GLOBAL_HOUR, now()) || await overLimit(redis, 'cart-save-all-day', 'all', SAVE_GLOBAL_DAY, now())) return res.status(429).json({ error: 'Share links are busy right now. Please try again later.' });
      for (let i = 0; i < 6; i++) {
        const id = newId(randomInt);
        const set = await redis.set(`shared_cart:${id}`, value, { nx: true, ex: TTL_SECONDS });   // nx: never overwrite an existing id
        if (set) {
          try { await redis.set(dedupeKey, id, { ex: DEDUPE_SECONDS }); } catch (e) { /* fine */ }
          try { const ck = saveCountKey(now()); const n = await redis.incr(ck); if (n === 1) await redis.expire(ck, COUNTER_KEEP_SECONDS); } catch (e) { /* the counter is only a report */ }
          return res.status(200).json({ shareId: id });
        }
      }
      return res.status(500).json({ error: 'Could not make a link. Please try again.' });
    } catch (error) {
      console.error('Error saving shared cart:', error.message);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  };
}

function createGetHandler({ redis, now = () => Date.now() }) {
  return async (req, res) => {
    cors(req, res, 'GET, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
    if (await overLimit(redis, 'cart-get', clientIp(req), GET_LIMIT, now())) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    try {
      const raw = req.query && req.query.id;
      const id = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
      if (!id) return res.status(400).json({ error: 'No share ID provided' });
      if (!idValid(id) || id.length !== B.NEW_ID_LENGTH) return res.status(400).json({ error: 'That share link is not valid.' });
      const data = await redis.get(`shared_cart:${id}`);
      if (!data) return res.status(404).json({ error: 'Cart not found or link has expired.' });
      const entry = typeof data === 'string' ? JSON.parse(data) : data;
      if (!entry || entry.v !== 1 || !entry.cart) return res.status(404).json({ error: 'Cart not found or link has expired.' });
      try { await redis.expire(`shared_cart:${id}`, TTL_SECONDS); } catch (e) { /* the link still opens */ }   // restart the 12 months
      return res.status(200).json(entry.cart);   // the snapshot only: no meta (no test flag, origin, host, time)
    } catch (error) {
      console.error('Error retrieving shared cart:', error.message);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  };
}

/** One line for the daily Data Health email: cart saves of the given UTC day when above the alert level, else ''. */
async function shareCartSavesLine(redis, dayMs) {
  try { const n = Number(await redis.get(saveCountKey(dayMs))) || 0; return n > SAVE_COUNT_ALERT ? `Share Cart saved ${n} links on ${utcDay(dayMs)} (alert level ${SAVE_COUNT_ALERT} a day). Normal is under 100.` : ''; } catch (e) { return ''; }
}

module.exports = { MAX_BYTES, MAX_BUILDS, MAX_LINES, MAX_BUILD_BYTES, TTL_SECONDS, SAVE_LIMIT, GET_LIMIT, SAVE_GLOBAL_HOUR, SAVE_GLOBAL_DAY, DEDUPE_SECONDS, SAVE_COUNT_ALERT, LINE_KINDS, LINE_KEYS, PRICE_KEYS, saveCountKey, shareCartSavesLine, checkCart, createSaveHandler, createGetHandler };
