const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { load } = require('../server/config');
const { createApp } = require('../server/app');

let app; let base; let port; let fan; let admin;

const call = async (path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const simulate = () => call('/api/matches/demo/simulate', { token: admin, body: {} });

test.before(async () => {
  const config = load({ SQLITE_FILE: ':memory:', DATABASE_URL: process.env.TEST_DATABASE_URL || '', REDIS_URL: '', GROQ_API_KEY: '', GEMINI_API_KEY: '', ADMIN_EMAIL: 'admin@test.in', ADMIN_PASSWORD: 'adminpass1' });
  app = await createApp(config, { simulate: false });
  port = await app.start(0);
  base = `http://127.0.0.1:${port}`;
  fan = (await call('/api/auth/signup', { body: { email: 'fan@test.in', password: 'secret123', name: 'Fan', role: 'admin' } })).data;
  admin = (await call('/api/auth/login', { body: { email: 'admin@test.in', password: 'adminpass1' } })).data.token;
});
test.after(() => app.stop());

test('health', async () => assert.deepStrictEqual((await call('/api/health')).data, { status: 'ok' }));

test('auth and roles are enforced on the server', async () => {
  assert.strictEqual(fan.user.role, 'fan');
  assert.strictEqual((await call('/api/matches/demo/simulate', { token: fan.token, body: {} })).status, 403);
  assert.strictEqual((await call('/api/matches/demo/chat', { body: { text: 'hi' } })).status, 401);
  assert.strictEqual((await call('/api/auth/login', { body: { email: 'fan@test.in', password: 'nope-nope' } })).status, 401);
});

test('predictions: one per over, locked once started, scored after the over', async () => {
  const post = (over) => call('/api/matches/demo/predictions', { token: fan.token, body: { innings: 1, over, bucket: '6-10' } });
  assert.strictEqual((await post(1)).status, 201);
  assert.strictEqual((await post(1)).status, 409);
  await simulate();
  assert.strictEqual((await post(1)).status, 409);
  assert.strictEqual((await post(2)).status, 201);
  for (let legal = 0; legal < 6;) legal = Number((await simulate()).data.ball.score.overs.replace('.', '')) >= 10 ? 6 : 0;
  const [row] = (await call('/api/matches/demo/leaderboard')).data.leaderboard;
  assert.ok([10, 3].includes(row.points));
});

test('balls?since returns every later ball in order', async () => {
  const all = (await call('/api/matches/demo/balls?since=0')).data.balls;
  assert.deepStrictEqual(all.map((b) => b.seq), all.map((_, i) => i + 1));
  assert.strictEqual((await call('/api/matches/demo/balls?since=3')).data.balls[0].seq, 4);
});

test('websocket replays missed balls first, then live, with no gaps or duplicates', async () => {
  const got = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=2`);
  const ready = new Promise((resolve) => ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'ball') got.push(m.seq);
    if (m.type === 'ready') resolve();
  }));
  const racing = [simulate(), simulate(), simulate()]; // balls bowled during the replay
  await Promise.all([ready, ...racing]);
  await new Promise((r) => setTimeout(r, 100));
  ws.close();
  const latest = (await call('/api/matches/demo/balls?since=0')).data.balls.at(-1).seq;
  assert.deepStrictEqual(got, Array.from({ length: latest - 2 }, (_, i) => i + 3));
});

test('chat: moderation 422, rate limit 429', async () => {
  const send = (text) => call('/api/matches/demo/chat', { token: fan.token, body: { text } });
  assert.strictEqual((await send('you bastard')).status, 422);
  for (let i = 0; i < 4; i++) assert.strictEqual((await send(`hello ${i}`)).status, 201);
  assert.strictEqual((await send('one too many')).status, 429);
});

test('ask returns { answer }', async () => {
  const res = await call('/api/matches/demo/ask', { token: fan.token, body: { question: 'who is the top scorer?' } });
  assert.match(res.data.answer, /Top scorer/);
});
