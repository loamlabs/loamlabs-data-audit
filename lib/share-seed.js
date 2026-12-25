// "Build this wheel with LoamLabs" seed (calculator -> builder). A seed is a tiny share entry: store variant ids, a spoke model hint, spoke counts, positions and build type.
// Nothing else is accepted. It is saved through the same /api/save-shared-build handler as a normal build (same limits, expiry, de-duplication) and opened with ?share=.
// The saved build object is  { kind: 'seed', seedVersion: 1, buildType, front?, rear?, spokeHint }  (get-shared-build returns it as it is; the builder reader tells it apart by kind).
const SEED_KIND = 'seed';
const SEED_VERSION = 1;
const SEED_MAX_BYTES = 2048;   // a real seed is about 250 bytes
const SEED_KEYS = ['kind', 'seedVersion', 'buildType', 'front', 'rear', 'spokeHint'];
const SLOT_KEYS = ['rimVariantId', 'hubVariantId', 'spokeCount'];
// Spoke models LoamLabs sells (keys are stable; the builder maps each to its own list).
const SPOKE_HINTS = ['sapim-race', 'sapim-cx-ray', 'sapim-laser', 'berd-polylight', 'berd-polylightx', 'alpina-extralite', 'alpina-ultralight', 'i9-system'];
const BUILD_TYPES = ['Front', 'Rear', 'Wheel Set'];
const SPOKE_COUNT_MIN = 12, SPOKE_COUNT_MAX = 48;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** A store variant id as digits text. Accepts number or text ("53629960519987", 53629960519987, "gid://shopify/ProductVariant/53629960519987"); returns null when it is not one. */
function normalizeVariantId(v) {
  if (typeof v === 'number') { if (!Number.isSafeInteger(v) || v <= 0) return null; return String(v); }
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(?:gid:\/\/shopify\/ProductVariant\/)?(\d{6,20})$/);
  return m ? m[1] : null;
}

function checkSlot(slot, name) {
  if (!isPlain(slot)) return { error: name + ' must be an object.' };
  const unknown = Object.keys(slot).filter((k) => !SLOT_KEYS.includes(k));
  if (unknown.length) return { error: 'Unexpected field in ' + name + ': ' + String(unknown[0]).slice(0, 40) };
  const rim = normalizeVariantId(slot.rimVariantId), hub = normalizeVariantId(slot.hubVariantId);
  if (!rim) return { error: name + '.rimVariantId is not a store variant id.' };
  if (!hub) return { error: name + '.hubVariantId is not a store variant id.' };
  const out = { rimVariantId: rim, hubVariantId: hub };
  if (slot.spokeCount != null) {
    const n = typeof slot.spokeCount === 'string' && /^\d{1,2}$/.test(slot.spokeCount) ? Number(slot.spokeCount) : slot.spokeCount;
    if (!Number.isInteger(n) || n < SPOKE_COUNT_MIN || n > SPOKE_COUNT_MAX) return { error: name + '.spokeCount must be a whole number from ' + SPOKE_COUNT_MIN + ' to ' + SPOKE_COUNT_MAX + '.' };
    out.spokeCount = n;
  }
  return { slot: out };
}

/** @param {object} body the seed with any meta keys (origin, themeRole, automation, testBuild, isTest) already removed
 *  @returns {{ok:true, build:object}|{ok:false, error:string}} */
function checkSeed(body) {
  if (!isPlain(body) || body.kind !== SEED_KIND) return { ok: false, error: 'Not a seed.' };
  const unknown = Object.keys(body).filter((k) => !SEED_KEYS.includes(k));
  if (unknown.length) return { ok: false, error: 'Unexpected field in the seed: ' + String(unknown[0]).slice(0, 40) };
  if (body.seedVersion !== SEED_VERSION) return { ok: false, error: 'seedVersion must be ' + SEED_VERSION + '.' };
  if (!BUILD_TYPES.includes(body.buildType)) return { ok: false, error: 'buildType must be Front, Rear or Wheel Set.' };
  const want = body.buildType === 'Wheel Set' ? ['front', 'rear'] : [body.buildType.toLowerCase()];
  for (const p of ['front', 'rear']) if (!want.includes(p) && body[p] != null) return { ok: false, error: p + ' is not part of a ' + body.buildType + ' build.' };
  const build = { kind: SEED_KIND, seedVersion: SEED_VERSION, buildType: body.buildType };
  for (const p of want) {
    if (body[p] == null) return { ok: false, error: p + ' is missing.' };
    const c = checkSlot(body[p], p);
    if (c.error) return { ok: false, error: c.error };
    build[p] = c.slot;
  }
  if (body.spokeHint == null) build.spokeHint = null;
  else if (SPOKE_HINTS.includes(body.spokeHint)) build.spokeHint = body.spokeHint;
  else return { ok: false, error: 'spokeHint is not one of the spoke models we sell.' };
  return { ok: true, build };
}

module.exports = { SEED_MAX_BYTES, SEED_KIND, SEED_VERSION, SEED_KEYS, SLOT_KEYS, SPOKE_HINTS, BUILD_TYPES, SPOKE_COUNT_MIN, SPOKE_COUNT_MAX, normalizeVariantId, checkSeed };
