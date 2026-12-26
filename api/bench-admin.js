// POST /api/bench-admin : server to server (the ops dashboard). See lib/bench-admin.js.
const { Redis } = require('@upstash/redis');
const { createSupabase } = require('../lib/bench-store');
const { createAdminHandler } = require('../lib/bench-admin');

let handler = null;
module.exports = async (req, res) => {
  try {
    if (!handler) {
      const { store } = createSupabase({ url: process.env.BENCH_SUPABASE_URL, anonKey: process.env.BENCH_SUPABASE_ANON_KEY, serviceKey: process.env.BENCH_SUPABASE_SERVICE_KEY });
      const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
      handler = createAdminHandler({ store, redis, env: process.env });
    }
    return await handler(req, res);
  } catch (e) { handler = null; console.error('bench-admin setup failed:', e.message); return res.status(503).json({ ok: false, error: { code: 'service_unavailable', message: 'Not available.' } }); }
};
