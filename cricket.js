// Pure cricket rules. The same reducer (applyBall) drives the simulator, the
// scorecard and "Ask the match", so there is exactly one source of truth.
const TEAMS = [
  { name: 'Chennai Chargers', short: 'CHC', players: ['Arjun Rao', 'Vikram Selvan', 'Karthik Mani', 'Rahul Menon', 'Surya Devan', 'Imran Shaikh', 'Naveen Prabhu', 'Ashwin Balu', 'Deepak Raj', 'Faizal Khan', 'Manoj Pillai'] },
  { name: 'Mumbai Mavericks', short: 'MUM', players: ['Rohan Kulkarni', 'Aditya Shinde', 'Sameer Joshi', 'Harsh Vora', 'Nikhil Sawant', 'Pranav Desai', 'Yusuf Merchant', 'Kunal Patil', 'Tejas More', 'Zubin Irani', 'Omkar Naik'] },
];
const BALLS_PER_INNINGS = 120;

const teamsFor = (game, innings) => {
  const first = (game - 1) % 2; // sides alternate batting first
  const bat = innings === 1 ? first : 1 - first;
  return { batting: TEAMS[bat], bowling: TEAMS[1 - bat] };
};

function newInnings(game, innings, target = null) {
  const { batting, bowling } = teamsFor(game, innings);
  return {
    innings, target, team: batting.name, short: batting.short, bowlingTeam: bowling.name,
    runs: 0, wickets: 0, legal: 0, fours: 0, sixes: 0,
    extras: { wd: 0, nb: 0, lb: 0, total: 0 },
    batters: {}, bowlers: {}, overs: {}, fallOfWickets: [],
    striker: batting.players[0], nonStriker: batting.players[1], nextIn: 2, done: false,
  };
}
const newState = (game = 1) => ({ game, seq: 0, innings: [newInnings(game, 1)], done: false, lastBall: null });
const current = (state) => state.innings[state.innings.length - 1];

const batterRow = (inn, name) => (inn.batters[name] ||= { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
const bowlerRow = (inn, name) => (inn.bowlers[name] ||= { name, balls: 0, runs: 0, wickets: 0 });
const isLegal = (ball) => ball.extraType !== 'wd' && ball.extraType !== 'nb';
const oversText = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
const runRate = (runs, legal) => (legal ? Number(((runs * 6) / legal).toFixed(2)) : 0);

function applyBall(state, ball) {
  if (current(state).innings !== ball.innings) state.innings.push(newInnings(state.game, ball.innings, current(state).runs + 1));
  const inn = current(state);
  inn.striker = ball.batter;
  inn.nonStriker = ball.nonStriker;
  const bat = batterRow(inn, ball.batter);
  batterRow(inn, ball.nonStriker);
  const bowl = bowlerRow(inn, ball.bowler);
  const legal = isLegal(ball);

  inn.runs += ball.total;
  inn.overs[ball.over] = (inn.overs[ball.over] || 0) + ball.total;
  if (ball.extraType) {
    inn.extras[ball.extraType] += ball.extras;
    inn.extras.total += ball.extras;
  }
  if (ball.extraType !== 'wd') bat.balls += 1;
  bat.runs += ball.runs;
  if (ball.runs === 4) { bat.fours += 1; inn.fours += 1; }
  if (ball.runs === 6) { bat.sixes += 1; inn.sixes += 1; }
  bowl.runs += ball.total - (ball.extraType === 'lb' ? ball.extras : 0);
  if (legal) { bowl.balls += 1; inn.legal += 1; }

  const ran = ball.extraType === 'wd' ? ball.extras - 1 : ball.extraType === 'lb' ? ball.extras : ball.runs;
  if (ball.wicket) {
    inn.wickets += 1;
    const credited = ball.wicket.type !== 'run out';
    if (credited) bowl.wickets += 1;
    batterRow(inn, ball.wicket.player).out = credited ? `${ball.wicket.type}, b ${ball.bowler}` : 'run out';
    inn.fallOfWickets.push({ player: ball.wicket.player, score: inn.runs, over: oversText(inn.legal) });
    const { batting } = teamsFor(state.game, inn.innings);
    if (inn.wickets < 10) inn.striker = batting.players[inn.nextIn++];
  }
  if (ran % 2 === 1) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  if (legal && inn.legal % 6 === 0) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];

  inn.done = inn.wickets >= 10 || inn.legal >= BALLS_PER_INNINGS || (inn.target !== null && inn.runs >= inn.target);
  state.done = inn.done && inn.innings === 2;
  state.seq = ball.seq;
  state.lastBall = ball;
  return state;
}

/** Next delivery for a game that is not finished. */
function generateDelivery(state, rng = Math.random, forceWicket = false) {
  let inn = current(state);
  if (inn.done) inn = newInnings(state.game, 2, inn.runs + 1);
  const { bowling } = teamsFor(state.game, inn.innings);
  const overIndex = Math.floor(inn.legal / 6);
  const ball = {
    game: state.game, innings: inn.innings, over: overIndex + 1, ball: (inn.legal % 6) + 1,
    batter: inn.striker, nonStriker: inn.nonStriker, bowler: bowling.players[6 + (overIndex % 5)],
    runs: 0, extras: 0, extraType: null, total: 0, wicket: null,
    battingTeam: inn.team, bowlingTeam: inn.bowlingTeam,
  };
  const r = forceWicket ? 0 : rng();
  if (r < 0.05) {
    const kinds = ['bowled', 'caught', 'caught', 'lbw', 'run out', 'stumped'];
    ball.wicket = { type: forceWicket ? 'bowled' : kinds[Math.floor(rng() * kinds.length)], player: ball.batter };
  } else if (r < 0.09) { ball.extraType = 'wd'; ball.extras = 1; }
  else if (r < 0.10) { ball.extraType = 'nb'; ball.extras = 1; ball.runs = [0, 1, 4][Math.floor(rng() * 3)]; }
  else if (r < 0.12) { ball.extraType = 'lb'; ball.extras = 1; }
  else {
    const x = rng();
    ball.runs = x < 0.34 ? 0 : x < 0.70 ? 1 : x < 0.80 ? 2 : x < 0.81 ? 3 : x < 0.93 ? 4 : 6;
  }
  ball.total = ball.runs + ball.extras;
  return ball;
}

function snapshot(state) {
  const inn = current(state);
  const out = { runs: inn.runs, wickets: inn.wickets, overs: oversText(inn.legal), runRate: runRate(inn.runs, inn.legal), target: inn.target };
  if (inn.target !== null) {
    out.need = Math.max(inn.target - inn.runs, 0);
    out.ballsLeft = BALLS_PER_INNINGS - inn.legal;
  }
  return out;
}

function resultText(state) {
  if (!state.done) return null;
  const [a, b] = state.innings;
  if (b.runs >= b.target) return `${b.team} won by ${10 - b.wickets} wickets`;
  if (b.runs === a.runs) return 'Match tied';
  return `${a.team} won by ${a.runs - b.runs} runs`;
}

function scorecard(state) {
  return {
    game: state.game, result: resultText(state),
    innings: state.innings.map((inn) => ({
      innings: inn.innings, team: inn.team, bowlingTeam: inn.bowlingTeam, target: inn.target, done: inn.done,
      runs: inn.runs, wickets: inn.wickets, overs: oversText(inn.legal), runRate: runRate(inn.runs, inn.legal),
      extras: inn.extras, fallOfWickets: inn.fallOfWickets,
      striker: inn.striker, nonStriker: inn.nonStriker,
      batters: Object.values(inn.batters),
      bowlers: Object.values(inn.bowlers).map((w) => ({ ...w, overs: oversText(w.balls), economy: runRate(w.runs, w.balls) })),
    })),
  };
}

/** First over that has not started yet: the only one open for predictions. */
function openOver(state) {
  if (state.done) return { game: state.game + 1, innings: 1, over: 1 };
  const inn = current(state);
  if (inn.done) return { game: state.game, innings: 2, over: 1 };
  const index = Math.floor(inn.legal / 6) + 1;
  const started = inn.overs[index] !== undefined;
  const over = started ? index + 1 : index;
  if (over <= BALLS_PER_INNINGS / 6) return { game: state.game, innings: inn.innings, over };
  return inn.innings === 1 ? { game: state.game, innings: 2, over: 1 } : { game: state.game + 1, innings: 1, over: 1 };
}

const BUCKETS = ['0-5', '6-10', '11+'];
const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
function pointsFor(predicted, runs) {
  const distance = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketFor(runs)));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

module.exports = {
  TEAMS, BUCKETS, newState, current, applyBall, generateDelivery, snapshot, scorecard, openOver,
  bucketFor, pointsFor, isLegal, oversText, runRate, resultText,
};
