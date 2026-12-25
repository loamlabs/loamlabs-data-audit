// POST /api/bench : My Component Bench (free version). See lib/bench-handler.js and the contract in the report.
const { Redis } = require('@upstash/redis');
const { createSupabase } = require('../lib/bench-store');
const { createBenchHandler } = require('../lib/bench-handler');

let handler = null;
function build() {
  const supabase = createSupabase({ url: process.env.BENCH_SUPABASE_URL, anonKey: process.env.BENCH_SUPABASE_ANON_KEY, serviceKey: process.env.BENCH_SUPABASE_SERVICE_KEY });
  const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return createBenchHandler({ supabase, redis, env: process.env });
}
module.exports = async (req, res) => {
  try { handler = handler || build(); return await handler(req, res); }
  catch (e) { handler = null; console.error('bench setup failed:', e.message); if (req.headers && /^https:\/\/(www\.)?loamlabsusa\.com$/.test(req.headers.origin || '')) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    return res.status(503).json({ ok: false, error: { code: 'service_unavailable', message: 'The bench is not available right now.' } }); }
};
