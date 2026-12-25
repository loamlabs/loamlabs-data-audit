// GET /api/bench-keepalive : called once a day by the Vercel cron (see vercel.json). See lib/bench-keepalive.js.
const { Redis } = require('@upstash/redis');
const { createKeepAlive } = require('../lib/bench-keepalive');
module.exports = async (req, res) => {
  if (process.env.VERCEL_ENV === 'production' && (!process.env.CRON_SECRET || req.headers.authorization !== 'Bearer ' + process.env.CRON_SECRET)) return res.status(401).json({ message: 'Unauthorized' });
  const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  const out = await createKeepAlive({ env: process.env, redis })();
  return res.status(out.ok ? 200 : 502).json(out);
};
