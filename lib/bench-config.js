// My Component Bench: every limit and list lives here, none in the handler. A paid tier is a new entry in PLANS plus a plan value on the person's profile row.
const PLANS = {
  free: { caps: { part: 6, build: 3, custom: 3, history: 3 } },   // history = saved builds (one calculation: one wheel or one wheelset), hard limit 3 since Dec 2026; 6 saved parts (rims and hubs together); was 5 until Dec 25 2026
  unlimited: { unlimited: true, caps: { part: null, build: null, custom: null, history: null } },   // no caps (null = no limit); set on a profile row by SQL, never by an email address in code
  plus: { plus: true, caps: { part: 500, build: 500, custom: 500, history: 500 } },   // Bench Plus: $30 for 12 months, or 12 months free with a wheel build order; 500 is a quiet fair-use limit (the page shows no 'of N')
  paid: { caps: { part: 100, build: 100, custom: 100, history: 500 } },   // designed in, not built: nothing sets this plan yet
};
const DEFAULT_PLAN = 'free';

// Allowed kinds. The database column is free text; this list is what the server accepts. A new kind = a new entry here (no migration).
// group: which cap the kind counts against. data: 'required' | 'optional' | 'name' | 'none' ('name' = only { name: text }, so a saved part or build keeps its readable name apart from the person's note). ref: what the ref must look like.
const KINDS = {
  rim: { group: 'part', data: 'name', ref: 'text' },            // saved rim: store variant id (digits) or a library key text
  hub: { group: 'part', data: 'name', ref: 'text' },            // saved hub
  custom_part: { group: 'custom', data: 'required', ref: 'text' }, // a part the person measured: data = { name, ...numbers }
  build: { group: 'build', data: 'name', ref: 'share' },        // a saved build: ref = a share snapshot id (10 letters/digits)
  spoke_result: { group: 'history', data: 'spoke_result', ref: 'text' }, // a saved build (one spoke result: one wheel or one wheelset); at the cap a new one is refused, nothing is retired
};

// What each cap group is called in the messages people read ('build' = a saved cart build with a share id, so the two cannot be confused).
const GROUP_LABELS = { part: 'saved parts', build: 'saved cart builds', custom: 'saved own parts', history: 'saved builds' };

const LIMITS = {
  bodyBytes: 8 * 1024,
  noteChars: 500,
  refChars: 200,
  dataBytes: 2048,
  dataDepth: 3,
  dataKeys: 40,
  dataStringChars: 200,
  listMax: 500,
  exportMax: 800,                       // one export page (items can be 4 KB; a Vercel reply may not pass about 4.5 MB)
  resultBytes: 2048,                    // one saved spoke result, single wheel
  wheelsetBytes: 4096,                  // a saved wheelset (front + rear together)
  jobChars: 120,                        // the Build / Job Name text
  perIpHour: 600,                       // every action, per IP
  linkPerEmailHour: 3, linkPerEmailDay: 8,
  linkPerIpHour: 10,
  linkGlobalDay: 80,                    // Resend's free plan sends 100 a day; keep room
};
// A saved spoke result: the ONLY fields allowed per wheel (text = max chars, num = a finite number, bool, enum = one of the listed words). Everything else is refused.
const T = (n) => ({ t: 'text', n }); const NUM = { t: 'num' }; const BOOL = { t: 'bool' };
const WHEEL_FIELDS = {
  // shown on the result (as before)
  position: { t: 'enum', v: ['Front', 'Rear'] }, rim: T(100), hub: T(100), spoke: T(100), spokeCount: NUM, hubType: T(40), crossL: NUM, crossR: NUM,
  leftMm: NUM, rightMm: NUM, geoLeftMm: NUM, geoRightMm: NUM, tensionRatio: NUM, tensionLeftKgf: NUM, tensionRightKgf: NUM, bracingLeftDeg: NUM, bracingRightDeg: NUM, weightG: NUM, erdMm: NUM,
  // v2: what the calculator needs to run the same numbers again
  rimRef: T(120), hubRef: T(120), spokeRef: T(120), nippleRef: T(120), nipple: T(100), nippleHeadHeightMm: NUM, washerMm: NUM,
  erdMode: { t: 'enum', v: ['erd', 'nsd'] }, nsdMm: NUM, asymMm: NUM, rimHoleOffsetMm: NUM, rimWeightG: NUM, hubWeightG: NUM, targetTensionKgf: NUM,
  pcdLeftMm: NUM, pcdRightMm: NUM, flangeLeftMm: NUM, flangeRightMm: NUM, holeDiaMm: NUM, spOffsetLeftMm: NUM, spOffsetRightMm: NUM,
  pairedHub: BOOL, pairedAngleDeg: NUM, rimManual: T(100), hubManual: T(100),
};
// Top level of data.  Single wheel: { wheel?: 'Front'|'Rear', ...WHEEL_FIELDS, job?, name? }   Wheelset: { wheel: 'Both', front: {...}, rear: {...}, job?, name? }
const RESULT_TOP = { wheel: { t: 'enum', v: ['Front', 'Rear', 'Both'] }, job: T(120), name: T(200) };
const DELETE_CONFIRM = 'DELETE MY DATA';
const PURGE_DAYS = 30;                  // soft-deleted rows are removed for good after this
const ALLOWED_ORIGINS = ['https://loamlabsusa.com', 'https://www.loamlabsusa.com'];

const PLAN_ROUTE = { maxBodyBytes: 2048, perIpHour: 60, monthsMin: 1, monthsMax: 24, orderRefChars: 64, sources: ['purchase', 'build_order'] };
const ADMIN_ROUTE = { maxBodyBytes: 2048, perIpHour: 120, listMax: 100 };
module.exports = { ADMIN_ROUTE, PLAN_ROUTE, GROUP_LABELS, WHEEL_FIELDS, RESULT_TOP, PLANS, DEFAULT_PLAN, KINDS, LIMITS, DELETE_CONFIRM, PURGE_DAYS, ALLOWED_ORIGINS };
