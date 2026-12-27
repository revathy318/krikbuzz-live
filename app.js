const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const C = require('./cricket');
const auth = require('./auth');
const { openDb } = require('./db');
const { createStore } = require('./store');
const { createBus } = require('./bus');
const { createHub } = require('./hub');
const { createLlm } = require('./ai/llm');
const { createModerator } = require('./ai/moderation');
const { createAsker } = require('./ai/ask');
const { createPush } = require('./push');
const { createMatchService, MATCH_ID } = require('./match');

async function createApp(config, { simulate = true } = {}) {
  const db = await openDb(config);
  await auth.seedAdmin(db, config);
  const store = createStore(db);
  const bus = await createBus(config);
  const llm = createLlm(config);
  const push = await createPush(db, config);
  const moderate = createModerator(llm);
  const ask = createAsker(llm);
  const match = createMatchService({ db, store, bus, llm, push, config });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    });
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  const user = auth.requireUser(db, config.jwtSecret);
  const fail = (res, status, error) => res.status(status).json({ error });
  const limit = (name, max, ms) => async (req, res, next) => {
    if (await bus.allow(`${name}:${req.user.id}`, max, ms)) return next();
    res.set('Retry-After', String(Math.ceil(ms / 1000)));
    fail(res, 429, `Slow down: at most ${max} per ${ms / 1000} seconds`);
  };
  app.param('id', (req, res, next, id) => (id === MATCH_ID ? next() : fail(res, 404, 'Match not found')));

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

  app.post('/api/auth/signup', async (req, res) => {
    const { email, password, name } = req.body || {};
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return fail(res, 400, 'Enter a valid email');
    if (typeof password !== 'string' || password.length < 6 || password.length > 200) return fail(res, 400, 'Password must be 6 to 200 characters');
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) return fail(res, 400, 'Name must be 1 to 40 characters');
    if (!(await moderate(name))) return fail(res, 422, 'Please choose another name');
    const row = { id: crypto.randomUUID(), email: email.toLowerCase(), name: name.trim(), role: 'fan' }; // role is never read from the body
    const added = await db.run('INSERT INTO users (id,email,name,pass_hash,role,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT (email) DO NOTHING',
      [row.id, row.email, row.name, await auth.hashPassword(password), row.role, Date.now()]);
    if (!added) return fail(res, 409, 'That email is already registered');
    res.status(201).json({ token: auth.sign(row, config.jwtSecret), user: row });
  });

  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || password.length > 200) return fail(res, 400, 'Email and password required');
    if (!(await bus.allow(`login:${req.ip}:${email.toLowerCase()}`, 10, 60000))) return fail(res, 429, 'Too many attempts, wait a minute');
    const row = await db.get('SELECT * FROM users WHERE email=?', [email.toLowerCase()]);
    if (!row || !(await auth.verifyPassword(password, row.pass_hash))) return fail(res, 401, 'Wrong email or password');
    res.json({ token: auth.sign(row, config.jwtSecret), user: auth.publicUser(row) });
  });

  app.get('/api/me', user, (req, res) => res.json({ user: req.user }));

  const matchInfo = (state) => ({
    id: MATCH_ID, title: `${C.TEAMS[0].name} vs ${C.TEAMS[1].name}`, teams: C.TEAMS.map((t) => t.name),
    status: 'live', score: state.seq ? { team: C.current(state).team, ...C.snapshot(state) } : null,
  });
  app.get('/api/matches', async (req, res) => res.json({ matches: [matchInfo(await store.state(MATCH_ID))] }));

  app.get('/api/matches/:id', async (req, res) => {
    const state = await store.state(MATCH_ID);
    const lastSeq = state.seq;
    const card = C.scorecard(state);
    const open = C.openOver(state);
    const recent = (await store.ballsSince(MATCH_ID, Math.max(lastSeq - 40, 0))).filter((b) => b.seq <= lastSeq);
    const summaries = (await db.all('SELECT data FROM summaries WHERE match_id=? ORDER BY game DESC, innings DESC LIMIT 2', [MATCH_ID])).map((r) => JSON.parse(r.data));
    res.json({ match: matchInfo(state), scorecard: card, lastSeq, balls: recent, openOver: open, summaries });
  });

  app.get('/api/matches/:id/balls', async (req, res) => {
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) return fail(res, 400, 'since must be a non-negative integer');
    res.json({ balls: await store.ballsSince(MATCH_ID, since) });
  });

  app.post('/api/matches/:id/predictions', user, async (req, res) => {
    const { innings, over, bucket } = req.body || {};
    if (![1, 2].includes(innings) || !Number.isInteger(over) || over < 1 || over > 20) return fail(res, 400, 'innings must be 1-2 and over 1-20');
    if (!C.BUCKETS.includes(bucket)) return fail(res, 400, 'bucket must be 0-5, 6-10 or 11+');
    const open = C.openOver(await store.state(MATCH_ID));
    if (innings !== open.innings || over !== open.over) {
      return res.status(409).json({ error: `Locked: only innings ${open.innings}, over ${open.over} is open`, openOver: open });
    }
    // Single statement: refuses if the over already has a ball, and the primary key stops doubles.
    const added = await db.run(`INSERT INTO predictions (user_id, match_id, game, innings, over_no, bucket, created_at)
      SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS TEXT), CAST(? AS BIGINT)
      WHERE NOT EXISTS (SELECT 1 FROM balls WHERE match_id=? AND game=? AND innings=? AND over_no=?)
      ON CONFLICT (user_id, match_id, game, innings, over_no) DO NOTHING`,
      [req.user.id, MATCH_ID, open.game, innings, over, bucket, Date.now(), MATCH_ID, open.game, innings, over]);
    if (!added) return fail(res, 409, 'You already predicted this over, or it has started');
    res.status(201).json({ prediction: { game: open.game, innings, over, bucket } });
  });

  app.get('/api/matches/:id/predictions/me', user, async (req, res) => {
    const rows = await db.all('SELECT game, innings, over_no AS over, bucket, points, runs FROM predictions WHERE user_id=? AND match_id=? ORDER BY created_at DESC LIMIT 20', [req.user.id, MATCH_ID]);
    res.json({ predictions: rows, openOver: C.openOver(await store.state(MATCH_ID)) });
  });

  const leaderboard = async () => (await db.all(`SELECT u.id AS id, u.name AS name, COALESCE(SUM(p.points),0) AS points,
      COUNT(*) AS total, SUM(CASE WHEN p.points=10 THEN 1 ELSE 0 END) AS exact
      FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=?
      GROUP BY u.id, u.name ORDER BY points DESC, exact DESC, u.name LIMIT 50`, [MATCH_ID]))
    .map((r, i) => ({ rank: i + 1, userId: r.id, name: r.name, points: Number(r.points), predictions: Number(r.total), exact: Number(r.exact) }));
  app.get('/api/matches/:id/leaderboard', async (req, res) => res.json({ leaderboard: await leaderboard() }));

  app.get('/api/matches/:id/chat', async (req, res) => {
    const rows = await db.all('SELECT id, user_id, name, text, ts FROM chat WHERE match_id=? ORDER BY ts DESC LIMIT 50', [MATCH_ID]);
    res.json({ messages: rows.reverse().map((r) => ({ id: r.id, userId: r.user_id, name: r.name, text: r.text, ts: Number(r.ts) })) });
  });

  const chatText = (req, res, next) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 300) return fail(res, 400, 'Message must be 1 to 300 characters');
    req.text = text;
    next();
  };
  app.post('/api/matches/:id/chat', user, chatText, limit('chat', 5, 10000), async (req, res) => {
    if (!(await moderate(req.text))) return fail(res, 422, 'Message blocked by moderation');
    const message = { id: crypto.randomUUID(), userId: req.user.id, name: req.user.name, text: req.text, ts: Date.now() };
    await db.run('INSERT INTO chat (id, match_id, user_id, name, text, ts) VALUES (?,?,?,?,?,?)',
      [message.id, MATCH_ID, message.userId, message.name, message.text, message.ts]);
    await bus.publish({ type: 'chat', matchId: MATCH_ID, message });
    res.status(201).json({ message });
  });

  app.post('/api/matches/:id/ask', user, limit('ask', 10, 60000), async (req, res) => {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 200) return fail(res, 400, 'Question must be 1 to 200 characters');
    res.json(await ask(question, await store.state(MATCH_ID), await leaderboard()));
  });

  app.post('/api/matches/:id/simulate', user, auth.requireAdmin, async (req, res) => {
    const { action = 'ball' } = req.body || {};
    if (action === 'pause') await match.pause(60000); // auto-resumes: the demo is always live
    else if (action === 'resume') await match.resume();
    else if (action === 'reset') await match.reset();
    else if (action === 'ball' || action === 'wicket') return res.json({ ok: true, ball: await match.tick({ forceWicket: action === 'wicket' }) });
    else return fail(res, 400, 'action must be ball, wicket, pause, resume or reset');
    res.json({ ok: true, action });
  });

  app.get('/api/push/key', (req, res) => res.json({ publicKey: push.publicKey }));
  app.post('/api/push/subscribe', user, async (req, res) =>
    ((await push.subscribe(req.user.id, req.body)) ? res.status(201).json({ ok: true }) : fail(res, 400, 'Unsupported subscription')));

  app.use(express.static(path.join(__dirname, '..', 'public'), {
    setHeaders: (res) => res.set('Cache-Control', 'no-cache'),
  }));
  app.use('/api', (req, res) => fail(res, 404, 'Not found'));
  app.use((err, req, res, _next) => {
    if (err.status && err.status < 500) return fail(res, err.status, 'Bad request');
    console.error(err);
    fail(res, 500, 'Something went wrong');
  });

  const server = http.createServer(app);
  const hub = createHub(server, store, [MATCH_ID]);
  bus.subscribe(hub.broadcast);

  return {
    server, match, db, hub, llmEnabled: llm.enabled,
    async start(port = config.port) {
      await new Promise((resolve) => server.listen(port, resolve));
      if (simulate) await match.start();
      return server.address().port;
    },
    async stop() {
      await match.stop();
      hub.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await bus.close();
      await db.close();
    },
  };
}
module.exports = { createApp };
