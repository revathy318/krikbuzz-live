# Krikbuzz Live

Real-time match centre with an always-live simulated match (id `demo`, fictional teams).

## Run
Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env   # set ADMIN_*, and GROQ_API_KEY or GEMINI_API_KEY for AI
npm start              # http://localhost:3000
npm test               # unit + contract tests
npm run load -- http://localhost:3000 50   # fan-out and replay check
```

## Folders
| Path | What |
|---|---|
| `public/` | HTML, CSS, JS client, service worker (PWA) |
| `server/` | API, WebSocket hub, simulator, storage |
| `server/ai/` | commentary, ask, moderation, innings summary, LLM client |
| `test/`, `scripts/` | tests and load test |

## Architecture
```
simulator (one leader) -> DB (balls) -> bus (in-process or Redis) -> hub on each instance -> fans
                              |-> score predictions, AI commentary, summary, push (never block the ball)
```
The ball log is the source of truth. Scoreboard, scorecard and answers are all derived from it by one reducer (`server/cricket.js`).

## API
| Method and path | Auth | Notes |
|---|---|---|
| GET `/api/health` | - | `{"status":"ok"}` |
| POST `/api/auth/signup`, `/api/auth/login` | - | `{token, user}`; signup is always `fan` |
| GET `/api/matches`, `/api/matches/demo` | - | list; scorecard and open over |
| GET `/api/matches/demo/balls?since=n` | - | every ball after `n` |
| WS `/ws?matchId=demo&since=n` | - | `ball`, `commentary`, `chat`, `leaderboard`, `summary`, `ready`, `reset` |
| POST `.../predictions` | fan | `{innings, over, bucket}`; 409 if locked or repeated |
| GET `.../predictions/me`, `.../leaderboard` | fan / - | |
| GET, POST `.../chat` | - / fan | 429 over 5 per 10 s, 422 if abusive |
| POST `.../ask` | fan | `{question}` -> `{answer, grounded}`; 10 per minute |
| POST `.../simulate` | admin | `{action: "ball"\|"wicket"\|"pause"\|"resume"\|"reset"}`; pause lasts at most 60 s |

## Rules and choices
- `over` is 1-based. Only the first over that has not started is open; its first delivery (legal or not) locks it.
- Points: 10 for the right bucket, 3 for an adjacent one. An over cut short by the innings ending is scored on the runs made. An over never started is not scored.
- `seq` keeps increasing when a new game starts; `game` tells games apart.
- No free hits, DRS or super over.

## Walkthrough answers

**How does a reconnecting fan get missed balls?**
The client remembers the last `seq` and connects with `since`. The hub adds the socket first and buffers live events, sends stored balls after `since` in order, then flushes the buffer, skipping any `seq` already sent. The flush is synchronous, so there is no gap and no duplicate. If Redis pub/sub drops a message, the hub spots the jump in `seq` and fills it from the database.

**How is the AI stopped from inventing stats?**
- Ask: the LLM never writes the answer. Rules (or the LLM as a classifier only) pick an intent and player from a fixed list; code computes the numbers from stored balls. Unknown words or out-of-scope questions are refused.
- Commentary: the model sees only that delivery. A line with other numbers, milestones, other players or a false wicket is discarded and the template stays.
- Summary: highlights are computed in code; the model's sentence is rejected if it has a number not in them.

**What breaks first at 100,000 fans?**
1. Socket fan-out. Each ball is 100k writes of about 700 bytes (about 28 MB/s at one ball per 2.5 s), and one Node process cannot hold them all. Run many hub instances behind a load balancer (about 10k each, as a starting estimate to load test) with Redis pub/sub.
2. Reconnect storms. Each replay reads the database. Jittered backoff is in place; next would be an in-memory ring of recent balls.
3. Read APIs. Clients refetch the match state at each over and wicket. Cache that response for a second or serve it from a CDN.
4. Predictions and chat writes spike between overs; broadcasting every chat message to everyone needs sampling or rooms.
5. Web Push sends from the app process; move it to a queue.

## Limits to know
- LLM free tiers are rate limited: past `LLM_COMMENTARY_RPM`, balls keep their template line (`commentarySource: "auto"`, otherwise `"ai"`).
- Without an LLM key, moderation is the word list only and Ask handles the common phrasings only.
- Tokens are kept in `localStorage`; a strict CSP and text-only rendering reduce the XSS risk.
- The ball log is never pruned (about 35,000 rows a day).

## Deploy (Render)
1. Push this folder to GitHub.
2. Create a free Postgres database (for example Neon) and copy its URL.
3. In Render, New > Blueprint, pick the repo, fill the variables.
4. Run `npm run load -- https://your-app.onrender.com 50`.

A free instance sleeps when idle, so use an uptime pinger or a paid instance to stay always live. SQLite on a free host is wiped on redeploy; use `DATABASE_URL`. Push alerts and offline mode need HTTPS (or localhost).
