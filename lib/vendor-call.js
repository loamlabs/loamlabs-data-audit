// lib/vendor-call.js
// One call to the ops dashboard's Watcher for a single vendor: GET /api/sync?vendor=<name> with the clock secret in a header.
// Never throws: a failure comes back as { status: 'error', message }. The secret is only put in the header, never logged or returned.
const DASHBOARD_SYNC = 'https://loamlabs-ops-dashboard.vercel.app/api/sync';
const vendorCallUrl = (vendor, base = DASHBOARD_SYNC) => `${base}?vendor=${encodeURIComponent(String(vendor || '').trim())}`;

async function callVendorRun({ vendor, secret, fetchFn = fetch, base = DASHBOARD_SYNC }) {
    const name = String(vendor || '').trim();
    if (!name) return { httpStatus: null, body: {}, result: { status: 'error', message: 'No vendor name given.' } };
    try {
        const response = await fetchFn(vendorCallUrl(name, base), { method: 'GET', headers: { 'x-loam-secret': secret } });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) return { httpStatus: response.status, body, result: { status: 'error', message: `${name} Watcher answered ${response.status}` } };
        return { httpStatus: response.status, body, result: { status: 'success', message: `${name} Watcher triggered successfully.` } };
    } catch (err) {
        return { httpStatus: null, body: {}, result: { status: 'error', message: `Trigger failed: ${err.message}` } };
    }
}

module.exports = { callVendorRun, vendorCallUrl, DASHBOARD_SYNC };
