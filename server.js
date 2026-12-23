const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const openStore = require('./store');
const createEngine = require('./engine');
const { createTriggers } = require('./triggers');
const { checkClaude } = require('./claude');
const { buildReport } = require('./report');
const { createRemote } = require('./remote');

const PORT = Number(process.env.PORT) || 4747;
const HOME = process.env.KIROOM_HOME || __dirname;
const MODES = ['auto', 'acceptEdits', 'plan', 'bypassPermissions'];
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const AGENT_THREADS = 8; // per top-level run of an agent's thread, across all its turns
// Full access (bypassPermissions) is off unless the user starts the server with this set.
// Read once: nothing a running agent does can turn it on.
const ALLOW_FULL = process.env.KIROOM_ALLOW_FULL_ACCESS === '1';
const FULL_OFF = 'Full access is turned off. Start NeevKingDOM with KIROOM_ALLOW_FULL_ACCESS=1 to allow it.';

const store = openStore(path.join(HOME, 'data'));
const { state } = store;
const clients = new Map(); // live event streams -> the remote device that opened it (null on the Mac)
const engine = createEngine(store, e => {
  for (const res of clients.keys()) res.write(`data: ${JSON.stringify(e)}\n\n`);
}, path.join(HOME, 'data/floors'));

// Remote access (see remote.js). Revoking a device ends its live streams at once.
const remote = createRemote({
  state, save: () => store.save(), mainPort: PORT,
  onRevoke: ids => {
    for (const [res, id] of clients) if (id && ids.includes(id)) { clients.delete(res); res.end(); }
  },
});

const triggers = createTriggers(state, engine);

class Bad extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const text = (v, name, max = 200) => {
  if (typeof v !== 'string' || !v.trim()) throw new Bad(`${name} is required.`);
  if (v.length > max) throw new Bad(`${name} is too long.`);
  return v.trim();
};
// A mode asked for in a request: Full access is refused while it is off.
const checkMode = mode => {
  if (!MODES.includes(mode)) throw new Bad('Unknown permission mode.');
  if (mode === 'bypassPermissions' && !ALLOW_FULL) throw new Bad(FULL_OFF);
  return mode;
};
// A mode as it runs: Full access saved earlier runs as Auto while it is off. Never raises a mode.
const effectiveMode = mode => (mode === 'bypassPermissions' && !ALLOW_FULL ? 'auto' : mode);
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
  // A room keeps its own mode when edited; a new one without a mode gets the user's default.
  const mode = b.mode ? checkMode(b.mode) : effectiveMode(room.mode || state.settings.defaultMode);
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

// A plain chat thread. Without start it gets its title only; a message is shown in it, not sent.
// createdBy ({ threadId, by }) marks one made by an agent or manager: it never gets a key itself.
function createThread(room, { title, message, start = true, createdBy }) {
  const name = text(title, 'Title', 120);
  const first = start || message ? text(message, 'Message', 200000) : '';
  const t = engine.newThread(room, { title: name, ...(!start && { waiting: true }), ...(createdBy && { createdBy }) });
  if (start) engine.send(t, first);
  else if (first) engine.post(t, { role: 'system', text: `Ready for you. Suggested first message: ${first}` });
  return t;
}

// What Room Managers and agents use to add threads to their own room.
engine.createThread = createThread;
engine.agentUrl = `http://127.0.0.1:${PORT}`;
engine.allowFullAccess = ALLOW_FULL; // the engine runs saved Full access as Auto without it

// What Floor Managers use to set up their own floor. Rooms they make always get the user's
// default permissions, never a mode of their own choosing, and never Full access while it is off.
engine.createRoom = b => {
  if (b.mode === 'bypassPermissions' && !ALLOW_FULL) throw new Bad(FULL_OFF);
  return createRoom({ ...b, name: String(b.name).slice(0, 80), mode: effectiveMode(state.settings.defaultMode) });
};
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
  // Saved Full access shows as Auto while it is off, as it runs. allowFullAccess is never saved.
  // Remote access has its own route; device token hashes are never sent.
  'GET /api/state': () => {
    const { remoteAuth, ...rest } = state;
    const { remote: _, ...settings } = state.settings;
    return {
      ...rest, allowFullAccess: ALLOW_FULL,
      settings: { ...settings, defaultMode: effectiveMode(state.settings.defaultMode) },
      rooms: state.rooms.map(r => ({ ...r, mode: effectiveMode(r.mode) })),
    };
  },
  'GET /api/health': () => checkClaude(),
  'POST /api/stop-all': () => { engine.stopAll(); return {}; },
  // Only the user changes these: agent tokens are refused below, and Floor Managers have no route to it.
  'PATCH /api/settings': (_, b) => {
    checkMode(b.defaultMode);
    // Full access is only ever given room by room, never to every room at once
    if (b.defaultMode === 'bypassPermissions' && b.applyToAll === true) throw new Bad('Full access cannot be applied to all rooms at once. Set it on each room instead.');
    state.settings = { ...state.settings, defaultMode: b.defaultMode, setupDone: true };
    if (b.applyToAll === true) state.rooms.forEach(r => { r.mode = b.defaultMode; });
    engine.changed(); return { defaultMode: b.defaultMode, setupDone: true };
  },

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
    const message = text(b.text, 'Message', 200000);
    return createThread(room, { title: message.split('\n')[0].slice(0, 80), message });
  },
  // For agents. The room comes only from the token their turn was given, never from the body.
  'POST /api/agent/threads': (_, b, req) => {
    const grant = engine.grantOf(req.headers['x-kiroom-token']);
    if (!grant) throw new Bad('Missing or expired token.', 401);
    if (grant.run.created >= AGENT_THREADS) throw new Bad(`This run already created ${AGENT_THREADS} threads.`, 429);
    const t = createThread(find(state.rooms, grant.thread.roomId, 'Room'), {
      title: b.title, message: b.message, start: b.start !== false, createdBy: { threadId: grant.thread.id, by: 'agent' },
    });
    grant.run.created++;
    engine.post(grant.thread, { role: 'system', text: `🧵 Created thread ${t.title}` });
    return { id: t.id, roomId: t.roomId, title: t.title };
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

  // Read-only briefing from saved state and messages (see report.js); kind is floor, room or thread
  // Asks for the app's header even though it is a GET: it reads out thread history.
  'GET /api/report/:kind/:id': ([kind, id], _, req) => {
    if (req.headers['x-kiroom'] !== '1') throw new Bad('Forbidden.', 403);
    const r = ['floor', 'room', 'thread'].includes(kind) && buildReport(state, store.messages, kind, id);
    if (!r) throw new Bad('Nothing to report on: not found.', 404);
    return r;
  },

  ...remote.routes,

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
  const two = routes[`${method} /${p[1]}/${p[2]}/:kind/:id`];
  if (two) return p.length === 5 && p[3] && p[4] ? [two, [p[3], p[4]]] : [];
  if (p.length === 3 || routes[`${method} ${pathname}`]) return [routes[`${method} ${pathname}`]];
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

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};
// Full access asked for in a body: a room's mode, the default, or a new room that would get a Full access default
const wantsFull = (method, pathname, b) => b.mode === 'bypassPermissions' || b.defaultMode === 'bypassPermissions'
  || (method === 'POST' && pathname === '/api/rooms' && !b.mode && effectiveMode(state.settings.defaultMode) === 'bypassPermissions');

// One handler for both listeners; onRemote is true only for the remote listener's server.
async function handle(req, res, onRemote) {
  const json = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  try {
    // This server can run commands on your Mac, so other websites must not reach it:
    // the Host check stops DNS rebinding; the Origin and header checks stop cross-site requests.
    const hosts = onRemote ? [remote.host()] : HOSTS;
    if (!hosts.includes(req.headers.host)) throw new Bad('Forbidden.', 403);
    const { origin } = req.headers;
    if (origin && !hosts.some(h => origin === `http://${h}`)) throw new Bad('Forbidden.', 403);
    const { pathname } = new URL(req.url, `http://${req.headers.host}`);
    if (onRemote) {
      // Agents only ever use 127.0.0.1: their keys and routes are refused from the network.
      if (pathname.startsWith('/api/agent/') || req.headers['x-kiroom-token']) throw new Bad('Forbidden.', 403);
      // Changes from another device need the page's header and a same-site Origin (plus SameSite=Strict cookies).
      if (req.method !== 'GET' && (req.headers['x-kiroom'] !== '1' || !origin)) throw new Bad('Forbidden.', 403);
      if (pathname === '/pair') {
        if (req.method === 'GET') { res.writeHead(200, PAGE_HEADERS); return res.end(remote.PAIR_PAGE); }
        if (req.method !== 'POST') throw new Bad('Not found.', 404);
        const { device, cookie } = remote.pair(req, await readBody(req) || {});
        return json(200, device, { 'Set-Cookie': cookie });
      }
      // Everything else, the page and static files included, needs a paired device.
      if (!remote.admit(req)) {
        if (req.method === 'GET' && pathname === '/') { res.writeHead(401, PAGE_HEADERS); return res.end(remote.LOGIN_PAGE); }
        throw new Bad('Pair this device first: open a pairing link from the Mac.', 401);
      }
    }
    if (pathname.startsWith('/api/agent/')) {
      // Agent routes need a valid key instead of the page's header; the key is the proof here.
      if (!engine.grantOf(req.headers['x-kiroom-token'])) throw new Bad('Missing or expired token.', 401);
    } else {
      if (req.method !== 'GET' && req.headers['x-kiroom'] !== '1') throw new Bad('Forbidden.', 403);
      // An agent's token is for its own routes only, never for settings or anything else the user does.
      if (req.headers['x-kiroom-token']) throw new Bad('Forbidden.', 403);
    }
    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, PAGE_HEADERS);
      return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
    }
    // Shared with the server: the page works out 'Needs attention' with the same code
    if (req.method === 'GET' && pathname === '/attention.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'attention.js')));
    }
    // The pairing link's QR code is drawn in the page; like every file, it needs a paired device remotely
    if (req.method === 'GET' && pathname === '/qr.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public/qr.js')));
    }
    // Small page helpers (quoting into the message box); like every file, it needs a paired device remotely
    if (req.method === 'GET' && pathname === '/ui.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public/ui.js')));
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('retry: 1500\n\n');
      const device = remote.deviceOf(req);
      clients.set(res, device ? device.id : null);
      req.on('close', () => clients.delete(res));
      return;
    }
    const [handler, id] = match(req.method, pathname);
    if (!handler) throw new Bad('Not found.', 404);
    const body = (req.method === 'GET' ? {} : await readBody(req)) || {};
    // From another device, Full access also needs an explicit confirmation (the page asks first).
    if (remote.isRemote(req) && wantsFull(req.method, pathname, body) && body.confirmFullAccess !== true)
      throw new Bad('Confirm Full access to set it from another device.', 403);
    json(200, await handler(id, body, req));
  } catch (err) {
    if (!err.status) console.error(err);
    if (!res.headersSent) json(err.status || 500, { error: err.status ? err.message : 'Something went wrong in NeevKingDOM.' }, err.headers);
  }
}

const server = http.createServer((req, res) => handle(req, res, false));

server.on('error', err => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is in use. NeevKingDOM may already be running; or try PORT=4748 node server.js` : err);
  process.exit(1);
});
// The main server is for this Mac only: loopback, whatever the remote settings say.
server.listen(PORT, '127.0.0.1', () => console.log(`NeevKingDOM is running at http://localhost:${PORT}`));
// Only when remote access was on at start: a second server on exactly that address and port.
remote.start((req, res) => handle(req, res, true));

for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { engine.killNow(); process.exit(0); });
