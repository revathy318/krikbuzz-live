// Web Push for wickets.
const webpush = require('web-push');

const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

async function createPush(db, config) {
  let keys = { publicKey: config.vapidPublic, privateKey: config.vapidPrivate };
  if (!keys.publicKey) {
    await db.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING', ['vapid', JSON.stringify(webpush.generateVAPIDKeys())]);
    keys = JSON.parse((await db.get('SELECT v FROM kv WHERE k=?', ['vapid'])).v);
  }
  webpush.setVapidDetails(config.vapidSubject, keys.publicKey, keys.privateKey);

  return {
    publicKey: keys.publicKey,
    async subscribe(userId, sub) {
      let url;
      try { url = new URL(sub?.endpoint); } catch { return false; }
      // only real push services, so the server cannot be pointed at arbitrary hosts
      if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || !sub.keys?.p256dh || !sub.keys?.auth) return false;
      await db.run(`INSERT INTO push_subs (endpoint, user_id, sub) VALUES (?,?,?)
        ON CONFLICT (endpoint) DO UPDATE SET user_id=excluded.user_id, sub=excluded.sub`,
        [sub.endpoint, userId, JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys })]);
      return true;
    },
    async notify(payload) {
      const rows = await db.all('SELECT endpoint, sub FROM push_subs');
      for (let i = 0; i < rows.length; i += 100) {
        await Promise.all(rows.slice(i, i + 100).map((r) =>
          webpush.sendNotification(JSON.parse(r.sub), JSON.stringify(payload), { TTL: 60, timeout: 5000 }).catch((err) => {
            if (err.statusCode === 404 || err.statusCode === 410) return db.run('DELETE FROM push_subs WHERE endpoint=?', [r.endpoint]);
          })));
      }
    },
  };
}
module.exports = { createPush };
