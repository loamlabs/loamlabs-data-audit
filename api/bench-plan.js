// POST /api/bench-plan : server to server (the spoke-automation project). See lib/bench-plan.js.
const { Redis } = require('@upstash/redis');
const { createSupabase } = require('../lib/bench-store');
const { createPlanHandler } = require('../lib/bench-plan');

let handler = null;
module.exports = async (req, res) => {
  try {
    if (!handler) {
      const { store } = createSupabase({ url: process.env.BENCH_SUPABASE_URL, anonKey: process.env.BENCH_SUPABASE_ANON_KEY, serviceKey: process.env.BENCH_SUPABASE_SERVICE_KEY });
      const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
      handler = createPlanHandler({ store, redis, env: process.env });
    }
    return await handler(req, res);
  } catch (e) { handler = null; console.error('bench-plan setup failed:', e.message); return res.status(503).json({ ok: false, error: { code: 'service_unavailable', message: 'Not available.' } }); }
};
