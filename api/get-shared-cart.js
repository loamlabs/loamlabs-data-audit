const { Redis } = require('@upstash/redis');
const { createGetHandler } = require('../lib/share-cart');

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
module.exports = createGetHandler({ redis });
