// Reads of balls + derived match state. State is rebuilt from stored balls and
// cached; only balls newer than the cache are applied.
const C = require('./cricket');

const hydrate = (matchId, row) => ({
  type: 'ball', matchId, seq: row.seq, ...JSON.parse(row.data),
  commentary: row.commentary, commentarySource: row.source,
});

function createStore(db) {
  const cache = new Map();
  const pending = new Map();

  const ballsSince = async (matchId, since, limit) => {
    const sql = `SELECT seq, data, commentary, source FROM balls WHERE match_id=? AND seq>? ORDER BY seq${limit ? ' LIMIT ?' : ''}`;
    const rows = await db.all(sql, limit ? [matchId, since, limit] : [matchId, since]);
    return rows.map((r) => hydrate(matchId, r));
  };
  const lastSeq = async (matchId) => Number((await db.get('SELECT MAX(seq) AS s FROM balls WHERE match_id=?', [matchId]))?.s || 0);

  async function sync(matchId) {
    let state = cache.get(matchId);
    const last = await db.get('SELECT seq, game FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', [matchId]);
    if (!last) { cache.delete(matchId); return C.newState(1); }
    if (!state || state.game !== last.game || state.seq > last.seq) state = C.newState(last.game);
    if (state.seq < last.seq) {
      const rows = await db.all('SELECT seq, data, commentary, source FROM balls WHERE match_id=? AND game=? AND seq>? ORDER BY seq',
        [matchId, last.game, state.seq]);
      for (const r of rows) C.applyBall(state, hydrate(matchId, r));
    }
    cache.set(matchId, state);
    return state;
  }

  /** Concurrent callers share one refresh so no ball is applied twice. */
  function state(matchId) {
    const next = (pending.get(matchId) || Promise.resolve()).catch(() => {}).then(() => sync(matchId));
    pending.set(matchId, next);
    return next;
  }

  return { ballsSince, lastSeq, state };
}
module.exports = { createStore };
