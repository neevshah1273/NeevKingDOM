// Shared test helpers: each server runs on a free port with its own temporary KIROOM_HOME
// and the stand-in CLI (fake-claude.js). spec() runs a spec, sets the exit code and always
// stops the servers and removes the homes it made.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn } = require('child_process');

const servers = new Set(), homes = [];
const baseEnv = { ...process.env };
delete baseEnv.KIROOM_ALLOW_FULL_ACCESS; // Full access off unless a test turns it on

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 150; i++) { try { const v = await fn(); if (v) return v; } catch {} await sleep(100); } throw new Error('Timed out: ' + what); };
const ok = label => console.log('ok  ' + label);
const tempHome = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'kiroom-')); homes.push(h); return h; };
const freePort = () => new Promise((done, no) => {
  const s = http.createServer().on('error', no).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});
// Lines of a calls.log or nap.log, one JSON object each
const readLog = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

// Starts server.js; returns helpers bound to its port. restart() keeps the home and port.
async function startServer({ home = tempHome(), env = {} } = {}) {
  const port = await freePort();
  let child;
  const launch = async () => {
    child = spawn(process.execPath, [path.join(__dirname, '../server.js')], {
      env: { ...baseEnv, PORT: port, KIROOM_HOME: home, CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'), ...env }, stdio: 'inherit' });
    servers.add(child);
    await until(() => s.api('GET', 'state'), 'server start');
  };
  const s = {
    home, port,
    api: (method, url, body, headers = { 'X-Kiroom': '1' }) => new Promise((done, no) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: '/api/' + url, headers }, res => {
        let t = ''; res.on('data', d => t += d); res.on('end', () => done({ status: res.statusCode, body: JSON.parse(t) }));
      }); r.on('error', no); r.end(body && JSON.stringify(body));
    }),
    // A plain GET of a page or file: [status, text]
    get: p => new Promise((done, no) => http.get({ host: '127.0.0.1', port, path: p }, res => {
      let t = ''; res.on('data', d => t += d); res.on('end', () => done([res.statusCode, t]));
    }).on('error', no)),
    page: async () => (await s.get('/'))[1],
    state: async () => (await s.api('GET', 'state')).body,
    settings: async () => (await s.state()).settings,
    threads: async () => (await s.state()).threads,
    status: (id, st) => until(async () => (await s.threads()).find(t => t.id === id).status === st, `${id} -> ${st}`),
    msgs: async id => (await s.api('GET', `threads/${id}/messages`)).body.map(m => m.text),
    steer: (id, text) => s.api('POST', `threads/${id}/messages`, { text }),
    stop: async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise(r => child.once('exit', r)); } servers.delete(child); },
    restart: async () => { await s.stop(); await launch(); },
  };
  await launch();
  return s;
}

// A floor named F with a room "My Room" (2 at once, instructions "be brief"); file() is a path
// in the room's folder and calls() reads the stand-in CLI's log there.
async function floorWithRoom(s) {
  const floor = (await s.api('POST', 'floors', { name: 'F' })).body;
  const room = (await s.api('POST', 'rooms', { floorId: floor.id, name: 'My Room', parallel: 2, instructions: 'be brief' })).body;
  const file = f => path.join(room.folder, f);
  return { floor, room, file, calls: () => readLog(file('calls.log')) };
}

function cleanup() {
  for (const c of servers) c.kill();
  servers.clear();
  homes.splice(0).forEach(h => fs.rmSync(h, { recursive: true, force: true }));
}
process.on('exit', cleanup);

async function spec(name, fn) {
  try { await fn(); console.log(`\n${name}: all passed`); }
  catch (e) { console.error('FAILED', e); process.exitCode = 1; }
  finally { cleanup(); }
}

module.exports = { sleep, until, ok, tempHome, freePort, readLog, startServer, floorWithRoom, spec };
