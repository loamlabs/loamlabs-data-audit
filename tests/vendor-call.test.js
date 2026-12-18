// Run with: npm test   (no network)
// The daily clock calls the Watcher once more for BOX, in its own request, as it already does for Project321.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { callVendorRun, vendorCallUrl } = require('../lib/vendor-call');

test('the address names the vendor, encoded', () => {
  assert.equal(vendorCallUrl('BOX'), 'https://loamlabs-ops-dashboard.vercel.app/api/sync?vendor=BOX');
  assert.equal(vendorCallUrl('Phil Wood'), 'https://loamlabs-ops-dashboard.vercel.app/api/sync?vendor=Phil%20Wood');
});

test('a good answer is a success and the secret goes only in the header', async () => {
  let seen = null;
  const fetchFn = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ updated: 0 }) }; };
  const r = await callVendorRun({ vendor: 'BOX', secret: 'S3CRET', fetchFn });
  assert.equal(r.result.status, 'success');
  assert.equal(seen.init.method, 'GET');
  assert.equal(seen.init.headers['x-loam-secret'], 'S3CRET');
  assert.equal(seen.url.includes('S3CRET'), false);
  assert.equal(JSON.stringify(r).includes('S3CRET'), false);
});

test('a refused or failed call is an error result, never a throw', async () => {
  const refused = await callVendorRun({ vendor: 'BOX', secret: 'x', fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) }) });
  assert.equal(refused.result.status, 'error');
  assert.match(refused.result.message, /401/);
  const down = await callVendorRun({ vendor: 'BOX', secret: 'x', fetchFn: async () => { throw new Error('network down'); } });
  assert.equal(down.result.status, 'error');
  assert.match(down.result.message, /network down/);
  const none = await callVendorRun({ vendor: '  ', secret: 'x', fetchFn: async () => { throw new Error('must not be called'); } });
  assert.equal(none.result.status, 'error');
});

test('the daily task list calls BOX next to Project321, and Project321 is untouched', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'run-daily-tasks.js'), 'utf8');
  assert.ok(src.includes("sync?vendor=Project321"));
  assert.ok(/triggerProject321Watcher\(\),[^\n]*\n\s*triggerBoxWatcher\(\),/.test(src));
  assert.ok(src.includes("'Project321 Watcher Trigger', 'BOX Watcher Trigger', 'Library SEO'"));
});
