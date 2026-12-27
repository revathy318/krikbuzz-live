const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Load .env (no dependency needed on Node 22).
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function load(overrides = {}) {
  const e = { ...process.env, ...overrides };
  if (e.NODE_ENV === 'production' && !e.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
  return {
    port: Number(e.PORT ?? 3000),
    jwtSecret: e.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
    databaseUrl: e.DATABASE_URL || '',
    sqliteFile: e.SQLITE_FILE || path.join(__dirname, '..', 'data', 'krikbuzz.db'),
    redisUrl: e.REDIS_URL || '',
    adminEmail: (e.ADMIN_EMAIL || '').toLowerCase(),
    adminPassword: e.ADMIN_PASSWORD || '',
    ballMs: Math.min(Number(e.BALL_MS || 2500), 3000), // contract: at least one ball every 3 s
    groqKey: e.GROQ_API_KEY || '',
    groqModel: e.GROQ_MODEL || 'openai/gpt-oss-20b',
    geminiKey: e.GEMINI_API_KEY || '',
    geminiModel: e.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    commentaryRpm: Number(e.LLM_COMMENTARY_RPM || 20),
    vapidPublic: e.VAPID_PUBLIC_KEY || '',
    vapidPrivate: e.VAPID_PRIVATE_KEY || '',
    vapidSubject: e.VAPID_SUBJECT || 'mailto:admin@example.com',
  };
}
module.exports = { load };
