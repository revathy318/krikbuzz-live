// Events fan out locally, or through Redis pub/sub when REDIS_URL is set.
// With Redis, one instance holds a short lease and runs the simulator.
const crypto = require('node:crypto');

async function createBus(config) {
  const handlers = [];
  const emit = (event) => handlers.forEach((h) => h(event));
  if (!config.redisUrl) {
    const hits = new Map();
    return {
      subscribe: (h) => handlers.push(h),
      publish: async (event) => emit(event),
      isLeader: async () => true,
      // sliding window: true if this hit is allowed
      async allow(key, max, windowMs) {
        const now = Date.now();
        const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
        const ok = list.length < max;
        if (ok) list.push(now);
        hits.set(key, list);
        if (hits.size > 10000) for (const [k, v] of hits) if (now - v.at(-1) > 60000) hits.delete(k);
        return ok;
      },
      close: async () => {},
    };
  }
  const Redis = require('ioredis');
  const pub = new Redis(config.redisUrl);
  const sub = new Redis(config.redisUrl);
  for (const c of [pub, sub]) c.on('error', (e) => console.error('redis:', e.message));
  await sub.subscribe('kb:events');
  sub.on('message', (_channel, raw) => emit(JSON.parse(raw)));
  const me = crypto.randomUUID();
  const lease = Math.max(config.ballMs * 3, 3000);
  const RENEW = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end";
  const ALLOW = `redis.call('zremrangebyscore',KEYS[1],0,ARGV[1]-ARGV[2])
    if redis.call('zcard',KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
    redis.call('zadd',KEYS[1],ARGV[1],ARGV[4]) redis.call('pexpire',KEYS[1],ARGV[2]) return 1`;
  return {
    subscribe: (h) => handlers.push(h),
    publish: (event) => pub.publish('kb:events', JSON.stringify(event)),
    async isLeader() {
      if (await pub.set('kb:leader', me, 'PX', lease, 'NX')) return true;
      return (await pub.eval(RENEW, 1, 'kb:leader', me, lease)) === 1;
    },
    async allow(key, max, windowMs) {
      return (await pub.eval(ALLOW, 1, `kb:rl:${key}`, Date.now(), windowMs, max, crypto.randomUUID())) === 1;
    },
    async close() { pub.disconnect(); sub.disconnect(); },
  };
}
module.exports = { createBus };
