// One tiny SQL interface, two drivers: Postgres (DATABASE_URL) or built-in SQLite.
// SQL uses "?" placeholders everywhere.
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
     pass_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('fan','admin')), created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS balls (match_id TEXT NOT NULL, seq INTEGER NOT NULL, game INTEGER NOT NULL,
     innings INTEGER NOT NULL, over_no INTEGER NOT NULL, data TEXT NOT NULL, commentary TEXT NOT NULL,
     source TEXT NOT NULL, PRIMARY KEY (match_id, seq))`,
  `CREATE INDEX IF NOT EXISTS balls_over ON balls (match_id, game, innings, over_no)`,
  `CREATE TABLE IF NOT EXISTS predictions (user_id TEXT NOT NULL REFERENCES users(id), match_id TEXT NOT NULL,
     game INTEGER NOT NULL, innings INTEGER NOT NULL, over_no INTEGER NOT NULL, bucket TEXT NOT NULL,
     points INTEGER, runs INTEGER, created_at BIGINT NOT NULL,
     PRIMARY KEY (user_id, match_id, game, innings, over_no))`,
  `CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, match_id TEXT NOT NULL, user_id TEXT NOT NULL,
     name TEXT NOT NULL, text TEXT NOT NULL, ts BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS chat_recent ON chat (match_id, ts)`,
  `CREATE TABLE IF NOT EXISTS summaries (match_id TEXT NOT NULL, game INTEGER NOT NULL, innings INTEGER NOT NULL,
     data TEXT NOT NULL, PRIMARY KEY (match_id, game, innings))`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, sub TEXT NOT NULL)`,
];

async function openDb(config) {
  let db;
  if (config.databaseUrl) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
    pool.on('error', (err) => console.error('postgres pool:', err.message));
    const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
    db = {
      all: async (sql, p = []) => (await pool.query(toPg(sql), p)).rows,
      run: async (sql, p = []) => (await pool.query(toPg(sql), p)).rowCount,
      close: () => pool.end(),
    };
  } else {
    const { DatabaseSync } = require('node:sqlite');
    if (config.sqliteFile !== ':memory:') fs.mkdirSync(path.dirname(config.sqliteFile), { recursive: true });
    const sql3 = new DatabaseSync(config.sqliteFile);
    sql3.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000');
    db = {
      all: async (sql, p = []) => sql3.prepare(sql).all(...p),
      run: async (sql, p = []) => Number(sql3.prepare(sql).run(...p).changes),
      close: async () => sql3.close(),
    };
  }
  db.get = async (sql, p) => (await db.all(sql, p))[0];
  for (const statement of SCHEMA) await db.run(statement);
  return db;
}
module.exports = { openDb };
