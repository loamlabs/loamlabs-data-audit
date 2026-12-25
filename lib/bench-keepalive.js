// Bench keep-alive: one cheap read on the Bench Supabase project each day so a free project never pauses.
// Two failed days in a row => ONE alert email to Jerry (system alert, not a customer message). A good day resets the count.
const FAIL_KEY = 'bench:keepalive:fails';
const FAIL_TTL_S = 14 * 24 * 3600;

function createKeepAlive({ env, redis, fetchImpl = globalThis.fetch }) {
  async function ping() {
    const base = String(env.BENCH_SUPABASE_URL || '').replace(/\/+$/, ''); const key = env.BENCH_SUPABASE_SERVICE_KEY || env.BENCH_SUPABASE_ANON_KEY;
    if (!base || !key) throw new Error('bench supabase not configured');
    const r = await fetchImpl(base + '/rest/v1/bench_profiles?select=user_id&limit=1', { headers: { apikey: key, Authorization: 'Bearer ' + key } });
    if (r.status !== 200) throw new Error('supabase ' + r.status);
  }
  async function alert(count, reason) {
    if (!env.RESEND_API_KEY || !env.REPORT_EMAIL_TO) throw new Error('alert email not configured');
    const r = await fetchImpl('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'LoamLabs Bench <info@loamlabsusa.com>', to: [env.REPORT_EMAIL_TO], subject: 'Bench keep-alive failed',
        text: 'The daily keep-alive read on the Bench Supabase project failed ' + count + ' days in a row (' + reason + '). A free project pauses after 7 quiet days: open the Supabase dashboard for the Bench project and check it.' }) });
    if (!r.ok) throw new Error('resend ' + r.status);
  }
  return async function run() {
    try { await ping(); await redis.del(FAIL_KEY); return { ok: true, alerted: false }; }
    catch (e) {
      const reason = String(e && e.message || 'error').slice(0, 80);
      let count = 1; try { count = await redis.incr(FAIL_KEY); await redis.expire(FAIL_KEY, FAIL_TTL_S); } catch (_) { /* counter down: treat as first failure */ }
      let alerted = false;
      if (count === 2) { try { await alert(count, reason); alerted = true; } catch (m) { console.error('bench keep-alive alert failed:', m.message); } }
      console.error('bench keep-alive failed (' + count + '):', reason);
      return { ok: false, failures: count, alerted };
    }
  };
}
module.exports = { createKeepAlive, FAIL_KEY };
