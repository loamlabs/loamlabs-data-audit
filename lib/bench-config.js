// My Component Bench: every limit and list lives here, none in the handler. A paid tier is a new entry in PLANS plus a plan value on the person's profile row.
const PLANS = {
  free: { caps: { part: 6, build: 3, custom: 3, history: 20 } },   // 6 saved parts (rims and hubs together); was 5 until Dec 25 2026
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
  spoke_result: { group: 'history', data: 'required', ref: 'text', rolling: true }, // a spoke length result; past the cap the oldest is retired
};

const LIMITS = {
  bodyBytes: 8 * 1024,
  noteChars: 500,
  refChars: 200,
  dataBytes: 2048,
  dataDepth: 3,
  dataKeys: 40,
  dataStringChars: 200,
  listMax: 500,
  perIpHour: 600,                       // every action, per IP
  linkPerEmailHour: 3, linkPerEmailDay: 8,
  linkPerIpHour: 10,
  linkGlobalDay: 80,                    // Resend's free plan sends 100 a day; keep room
};
const DELETE_CONFIRM = 'DELETE MY DATA';
const PURGE_DAYS = 30;                  // soft-deleted rows are removed for good after this
const ALLOWED_ORIGINS = ['https://loamlabsusa.com', 'https://www.loamlabsusa.com'];

module.exports = { PLANS, DEFAULT_PLAN, KINDS, LIMITS, DELETE_CONFIRM, PURGE_DAYS, ALLOWED_ORIGINS };
