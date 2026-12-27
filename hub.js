// WebSocket fan-out with gap-free replay.
const { WebSocketServer } = require('ws');

const MAX_BUFFERED = 1024 * 1024; // drop clients that cannot keep up
const PAGE = 500;

function createHub(server, store, matchIds) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const rooms = new Map(matchIds.map((id) => [id, { clients: new Set(), lastSeq: 0 }]));
  let chain = Promise.resolve(); // keeps incoming events in order

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const matchId = url.searchParams.get('matchId');
    if (url.pathname !== '/ws' || !rooms.has(matchId)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => connect(ws, matchId, url.searchParams.get('since')));
  });

  async function connect(ws, matchId, sinceRaw) {
    const room = rooms.get(matchId);
    const client = { ws, sentSeq: 0, live: false, queue: [] };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => room.clients.delete(client));
    room.clients.add(client); // from here on, live events are buffered
    try {
      if (sinceRaw !== null && /^\d+$/.test(sinceRaw)) {
        let since = Number(sinceRaw);
        const latest = await store.lastSeq(matchId);
        if (since > latest) { // client is ahead of us (database was reset)
          await send(ws, JSON.stringify({ type: 'reset', seq: latest }));
          since = latest;
        }
        client.sentSeq = since;
        for (;;) {
          const balls = await store.ballsSince(matchId, client.sentSeq, PAGE);
          for (const ball of balls) {
            client.sentSeq = ball.seq;
            const done = send(ws, JSON.stringify(ball));
            if (ws.bufferedAmount > MAX_BUFFERED / 2) await done;
          }
          if (balls.length < PAGE || ws.readyState !== 1) break;
        }
      }
      // Synchronous from here: nothing can slip in between flush and going live.
      for (const event of client.queue) deliver(client, event, JSON.stringify(event));
      client.queue = [];
      client.live = true;
      send(ws, JSON.stringify({ type: 'ready', seq: client.sentSeq }));
    } catch (err) {
      console.error('replay failed:', err.message);
      ws.close(1011, 'replay failed');
    }
  }

  const send = (ws, data) => new Promise((resolve) => (ws.readyState === 1 ? ws.send(data, () => resolve()) : resolve()));

  function deliver(client, event, data) {
    if (event.type === 'ball') {
      if (event.seq <= client.sentSeq) return; // already replayed
      client.sentSeq = event.seq;
    }
    if (client.ws.bufferedAmount > MAX_BUFFERED) return client.ws.terminate();
    if (client.ws.readyState === 1) client.ws.send(data);
  }

  function fanOut(room, event) {
    const data = JSON.stringify(event); // serialise once for everyone
    for (const client of room.clients) {
      if (client.live) deliver(client, event, data);
      else client.queue.push(event);
    }
  }

  function broadcast({ matchId, ...rest }) {
    const room = rooms.get(matchId);
    if (!room) return;
    const event = rest.type === 'ball' ? { ...rest, matchId } : rest;
    chain = chain.then(async () => {
      if (event.type === 'ball') {
        // pub/sub is at-most-once: fill any hole from the database first
        if (room.lastSeq && event.seq > room.lastSeq + 1) {
          for (const b of await store.ballsSince(matchId, room.lastSeq, PAGE)) if (b.seq < event.seq) fanOut(room, b);
        }
        room.lastSeq = event.seq;
      }
      fanOut(room, event);
    }).catch((err) => console.error('broadcast:', err.message));
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20000);

  return {
    broadcast,
    count: () => wss.clients.size,
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
module.exports = { createHub };
