// The live match: bowls balls, stores them, scores predictions, triggers AI and push.
const C = require('./cricket');
const { template, createCommentator } = require('./ai/commentary');
const { summarise } = require('./ai/summary');

const MATCH_ID = 'demo';

function createMatchService({ db, store, bus, llm, push, config }) {
  let chain = Promise.resolve();
  let timer = null;
  let stopped = false;
  const background = new Set();
  const later = (promise) => {
    const p = promise.catch((err) => console.error('background:', err.message)).finally(() => background.delete(p));
    background.add(p);
  };

  const commentator = createCommentator(llm, config, async (ball, line) => {
    await db.run("UPDATE balls SET commentary=?, source='ai' WHERE match_id=? AND seq=?", [line, ball.matchId, ball.seq]);
    await bus.publish({ type: 'commentary', matchId: ball.matchId, seq: ball.seq, text: line });
  });

  const getFlag = async (k) => (await db.get('SELECT v FROM kv WHERE k=?', [k]))?.v;
  const setFlag = (k, v) => db.run('INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT (k) DO UPDATE SET v=excluded.v', [k, String(v)]);

  async function scoreOver(game, innings, over, runs) {
    const where = 'WHERE match_id=? AND game=? AND innings=? AND over_no=? AND points IS NULL';
    let changed = 0;
    for (const bucket of C.BUCKETS) {
      changed += await db.run(`UPDATE predictions SET points=?, runs=? ${where} AND bucket=?`,
        [C.pointsFor(bucket, runs), runs, MATCH_ID, game, innings, over, bucket]);
    }
    if (changed) await bus.publish({ type: 'leaderboard', matchId: MATCH_ID });
  }

  /** Scores any finished over that was missed (for example after a restart). */
  async function scorePending() {
    const state = await store.state(MATCH_ID);
    for (const inn of state.innings) {
      for (const [over, runs] of Object.entries(inn.overs)) {
        if (inn.done || Number(over) * 6 <= inn.legal) await scoreOver(state.game, inn.innings, Number(over), runs);
      }
    }
  }

  async function bowl({ forceWicket = false } = {}) {
    let state = await store.state(MATCH_ID);
    if (state.seq && (state.done || (await getFlag('reset')) === '1')) {
      state = { ...C.newState(state.game + 1), seq: state.seq };
    }
    await setFlag('reset', 0);
    const delivery = C.generateDelivery(state, Math.random, forceWicket);
    const seq = state.seq + 1;
    const next = C.applyBall(structuredClone(state), { ...delivery, seq });
    const data = { ...delivery, score: C.snapshot(next), ts: Date.now() };
    const commentary = template(delivery, seq);
    await db.run('INSERT INTO balls (match_id, seq, game, innings, over_no, data, commentary, source) VALUES (?,?,?,?,?,?,?,?)',
      [MATCH_ID, seq, data.game, data.innings, data.over, JSON.stringify(data), commentary, 'auto']);
    const ball = { type: 'ball', matchId: MATCH_ID, seq, ...data, commentary, commentarySource: 'auto' };
    await bus.publish(ball); // fans get the ball before anything slow happens

    commentator.request(ball);
    const inn = C.current(next);
    if (inn.done || (C.isLegal(ball) && inn.legal % 6 === 0)) await scoreOver(ball.game, ball.innings, ball.over, inn.overs[ball.over]);
    if (inn.done) {
      later(summarise(llm, next, inn.innings).then(async (summary) => {
        await db.run('INSERT INTO summaries (match_id, game, innings, data) VALUES (?,?,?,?) ON CONFLICT (match_id, game, innings) DO NOTHING',
          [MATCH_ID, summary.game, summary.innings, JSON.stringify(summary)]);
        await bus.publish({ type: 'summary', matchId: MATCH_ID, summary });
      }));
    }
    if (ball.wicket && push) {
      later(push.notify({ title: `Wicket! ${ball.wicket.player}`, body: `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} ov)` }));
    }
    return ball;
  }

  /** All writes to the ball log go through one queue. */
  function tick(options) {
    const run = chain.then(() => bowl(options));
    chain = run.catch(() => {});
    return run;
  }

  async function loop() {
    const started = Date.now();
    try {
      if (await bus.isLeader()) {
        if (Date.now() >= Number(await getFlag('pausedUntil') || 0)) await tick();
      }
    } catch (err) {
      console.error('simulator:', err.message); // keep looping forever
    }
    if (!stopped) timer = setTimeout(loop, Math.max(config.ballMs - (Date.now() - started), 0));
  }

  return {
    MATCH_ID,
    tick,
    async start() { await scorePending(); loop(); },
    async stop() { stopped = true; clearTimeout(timer); await chain; await Promise.all(background); },
    pause: (ms) => setFlag('pausedUntil', Date.now() + ms),
    resume: () => setFlag('pausedUntil', 0),
    reset: () => setFlag('reset', 1),
  };
}
module.exports = { createMatchService, MATCH_ID };
