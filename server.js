const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const openStore = require('./store');
const createEngine = require('./engine');
const { createTriggers } = require('./triggers');
const { checkClaude } = require('./claude');

const PORT = Number(process.env.PORT) || 4747;
const HOME = process.env.KIROOM_HOME || __dirname;
const MODES = ['auto', 'acceptEdits', 'plan', 'bypassPermissions'];
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];

const store = openStore(path.join(HOME, 'data'));
const { state } = store;
const clients = new Set();
const engine = createEngine(store, e => {
  for (const res of clients) res.write(`data: ${JSON.stringify(e)}\n\n`);
}, path.join(HOME, 'data/floors'));

const triggers = createTriggers(state, engine);

class Bad extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const text = (v, name, max = 200) => {
  if (typeof v !== 'string' || !v.trim()) throw new Bad(`${name} is required.`);
  if (v.length > max) throw new Bad(`${name} is too long.`);
  return v.trim();
};
const find = (list, id, what) => list.find(x => x.id === id) || (() => { throw new Bad(`${what} not found.`, 404); })();

function folderFor(input, name) {
  if (!input || !input.trim()) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'room';
    const dir = path.join(HOME, 'workspace', `${slug}-${randomUUID().slice(0, 4)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const dir = path.resolve(input.trim().replace(/^~(?=\/|$)/, os.homedir()));
  if (!path.isAbsolute(input.trim().replace(/^~(?=\/|$)/, os.homedir()))) throw new Bad('Use a full folder path.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Bad('That folder does not exist.');
  if (dir === '/' || dir === os.homedir()) throw new Bad('Pick a project folder, not your whole home folder or disk.');
  return dir;
}

function roomFields(b, room = {}) {
  const name = text(b.name, 'Name');
  const mode = b.mode || 'auto';
  if (!MODES.includes(mode)) throw new Bad('Unknown permission mode.');
  const model = (b.model || '').trim();
  if (model && !/^[a-zA-Z0-9][\w.[\]-]*$/.test(model)) throw new Bad('Unknown model name.');
  return {
    name, mode, model,
    folder: room.folder && (!b.folder || b.folder === room.folder) ? room.folder : folderFor(b.folder, name),
    parallel: Math.min(4, Math.max(1, Math.round(Number(b.parallel)) || 1)),
    instructions: String(b.instructions || '').slice(0, 10000).trim(),
  };
}

function createRoom(b) {
  const room = { id: randomUUID(), floorId: b.floorId, ...roomFields(b) };
  state.rooms.push(room);
  engine.newThread(room, { kind: 'manager', title: 'Room Manager' });
  return room;
}

// What Floor Managers use to set up their own floor. Rooms they make always get Auto permissions.
engine.createRoom = b => createRoom({ ...b, name: String(b.name).slice(0, 80), mode: 'auto' });
engine.createTrigger = (mgr, input) => {
  const error = triggers.save(mgr, input);
  if (error) throw new Bad(error);
  return mgr.triggers[mgr.triggers.length - 1].label;
};
engine.listTriggers = triggers.listFor;
engine.appNote = `If, and only if, the goal is about improving or publishing the NeevKingDOM app itself: its code is in ${__dirname}. Rooms working on it use that folder. Tell them never to stop or restart the running app, and never to read, change, commit or publish its data/ and workspace/ folders, which hold the user's private rooms.`;

function removeThreads(match) {
  const gone = state.threads.filter(match);
  gone.forEach(t => engine.stop(t.id));
  state.threads = state.threads.filter(t => !gone.includes(t));
  gone.forEach(t => store.dropMessages(t.id));
  triggers.tidy();
}

const saved = error => { if (error) throw new Bad(error); return {}; };
const trigger = id => triggers.find(id) || (() => { throw new Bad('Trigger not found.', 404); })();

const routes = {
  'GET /api/state': () => state,
  'GET /api/health': () => checkClaude(),
  'POST /api/stop-all': () => { engine.stopAll(); return {}; },

  'POST /api/floors': (_, b) => {
    const floor = { id: randomUUID(), name: text(b.name, 'Name') };
    state.floors.push(floor); engine.newFloorManager(floor); return floor;
  },
  'PATCH /api/floors/:id': (id, b) => {
    find(state.floors, id, 'Floor').name = text(b.name, 'Name'); triggers.tidy(); engine.changed(); return {};
  },
  'DELETE /api/floors/:id': id => {
    find(state.floors, id, 'Floor');
    const rooms = state.rooms.filter(r => r.floorId === id).map(r => r.id);
    removeThreads(t => t.floorId === id || rooms.includes(t.roomId));
    state.rooms = state.rooms.filter(r => r.floorId !== id);
    state.floors = state.floors.filter(f => f.id !== id);
    engine.changed(); return {};
  },

  'POST /api/rooms': (_, b) => {
    find(state.floors, b.floorId, 'Floor');
    return createRoom(b);
  },
  'PATCH /api/rooms/:id': (id, b) => {
    const room = find(state.rooms, id, 'Room');
    const next = roomFields(b, room);
    if (next.folder !== room.folder) {
      if (state.threads.some(t => t.roomId === id && engine.isBusy(t.id))) throw new Bad('Stop the running threads before changing the folder.', 409);
      // The CLI stores sessions per folder, so old ones cannot be resumed from a new one
      state.threads.filter(t => t.roomId === id).forEach(t => { t.sessionId = null; });
    }
    Object.assign(room, next); triggers.tidy(); engine.changed(); return room;
  },
  'DELETE /api/rooms/:id': id => {
    find(state.rooms, id, 'Room');
    removeThreads(t => t.roomId === id);
    state.rooms = state.rooms.filter(r => r.id !== id);
    engine.changed(); return {};
  },

  'POST /api/threads': (_, b) => {
    const room = find(state.rooms, b.roomId, 'Room');
    const prompt = text(b.text, 'Message', 200000);
    const t = engine.newThread(room, { title: prompt.split('\n')[0].slice(0, 80) });
    engine.send(t, prompt);
    return t;
  },
  'DELETE /api/threads/:id': id => {
    if (['manager', 'floor'].includes(find(state.threads, id, 'Thread').kind)) throw new Bad('Managers cannot be deleted.');
    removeThreads(t => t.id === id); engine.changed(); return {};
  },
  'GET /api/threads/:id/messages': id => { find(state.threads, id, 'Thread'); return store.messages(id); },
  'POST /api/threads/:id/messages': (id, b) => {
    const t = find(state.threads, id, 'Thread');
    engine.send(t, text(b.text, 'Message', 200000));
    return {};
  },
  'POST /api/threads/:id/stop': id => { find(state.threads, id, 'Thread'); engine.stop(id); return {}; },

  'POST /api/triggers': (_, b) => saved(triggers.save(find(state.threads, b.threadId, 'Manager'), b)),
  'PATCH /api/triggers/:id': (id, b) => { const { t, tr } = trigger(id); return saved(triggers.save(t, { ...tr, ...b }, tr)); },
  'DELETE /api/triggers/:id': id => { trigger(id); triggers.remove(id); return {}; },
  'POST /api/triggers/:id/run': id => {
    trigger(id);
    if (!triggers.run(id)) throw new Bad('This manager is still working.', 409);
    return {};
  },
};

function match(method, pathname) {
  const p = pathname.split('/');
  const id = p[3];
  if (p.length === 3) return [routes[`${method} ${pathname}`]];
  return [routes[`${method} /${p[1]}/${p[2]}/:id${p[4] ? '/' + p[4] : ''}`], id];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > 1e6) { reject(new Bad('Too large.', 413)); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Bad('Invalid JSON.')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    // This server can run commands on your Mac, so other websites must not reach it:
    // the Host check stops DNS rebinding; the Origin and header checks stop cross-site requests.
    if (!HOSTS.includes(req.headers.host)) throw new Bad('Forbidden.', 403);
    const { origin } = req.headers;
    if (origin && !HOSTS.some(h => origin === `http://${h}`)) throw new Bad('Forbidden.', 403);
    if (req.method !== 'GET' && req.headers['x-kiroom'] !== '1') throw new Bad('Forbidden.', 403);

    const { pathname } = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('retry: 1500\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    const [handler, id] = match(req.method, pathname);
    if (!handler) throw new Bad('Not found.', 404);
    const body = req.method === 'GET' ? {} : await readBody(req);
    json(200, await handler(id, body || {}));
  } catch (err) {
    if (!err.status) console.error(err);
    if (!res.headersSent) json(err.status || 500, { error: err.status ? err.message : 'Something went wrong in NeevKingDOM.' });
  }
});

server.on('error', err => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is in use. NeevKingDOM may already be running; or try PORT=4748 node server.js` : err);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log(`NeevKingDOM is running at http://localhost:${PORT}`));

for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { engine.killNow(); process.exit(0); });
