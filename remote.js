// Remote access: lets a paired phone or computer on your network (or Tailscale) use NeevKingDOM.
// Agents can run commands on this Mac, so it is off by default and stays tight when on:
// - it listens on one chosen address and port only, with a second server that shares the handler;
//   a request is remote because it arrived on that server, never because of a header;
// - every remote request needs a paired device's session cookie, even the page and static files;
// - pairing needs a secret made on the Mac; only its sha256 is saved, and failed tries are limited;
// - remote settings, the secret and device admin (apart from a device revoking itself) are Mac-only.
// Settings take effect the next time the app starts; nothing here restarts the main server.
const http = require('http');
const os = require('os');
const crypto = require('crypto');

const COOKIE = 'kiroom_session';
const MAX_AGE = 60 * 60 * 24 * 90; // seconds a session cookie lasts: 90 days
const WINDOW = 15 * 60 * 1000, PER_IP = 5, GLOBAL = 20; // failed pairings allowed per 15 minutes
const LOCAL_ONLY = 'Change this on the Mac itself.';
const NOTE = 'Remote access settings take effect the next time NeevKingDOM starts.';
const UNSPECIFIED = new Set(['', '0.0.0.0', '::', '[::]', '::0']);

const fail = (message, status, headers) => Object.assign(new Error(message), { status, headers });
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const sameHash = (hex, buf) => {
  const a = Buffer.from(String(hex || ''), 'hex');
  return a.length === buf.length && crypto.timingSafeEqual(a, buf);
};
const hostOf = (address, port) => (address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`);
const validPort = p => Number.isInteger(p) && p >= 1024 && p <= 65535;
// Tailscale hands out 100.64.0.0/10 (and fd7a:115c:a1e0::/48 for IPv6)
const isTailscale = a => {
  const m = /^100\.(\d+)\./.exec(a);
  return (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) || /^fd7a:115c:a1e0:/i.test(a);
};

// This machine's current non-internal addresses. Tests may add one loopback address with
// KIROOM_TEST_REMOTE_ADDRESS; anything that is not 127.x.y.z there is ignored.
function addresses() {
  const list = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const i of infos || []) {
      const family = i.family === 4 || i.family === 'IPv4' ? 4 : i.family === 6 || i.family === 'IPv6' ? 6 : 0;
      if (i.internal || !family || UNSPECIFIED.has(i.address)) continue;
      if (family === 6 && /^fe80:/i.test(i.address)) continue; // link-local needs a zone id; not usable in a URL
      list.push({ address: i.address, family, interface: name, label: isTailscale(i.address) ? 'Tailscale' : 'Wi-Fi/LAN' });
    }
  }
  const test = process.env.KIROOM_TEST_REMOTE_ADDRESS;
  if (test && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(test) && !list.some(a => a.address === test))
    list.push({ address: test, family: 4, interface: 'loopback', label: 'Test (loopback)' });
  return list;
}

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${title}</title>
<style>:root{color-scheme:light dark}
body{font:16px system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 max(1rem,env(safe-area-inset-right)) 0 max(1rem,env(safe-area-inset-left))}
input,button{font:inherit;padding:.6rem;width:100%;min-height:44px;box-sizing:border-box;margin:.3rem 0}</style></head>
<body><h1>${title}</h1>${body}</body></html>`;

const LOGIN_PAGE = page('NeevKingDOM', `<p>This device is not paired yet.</p>
<p>On the Mac, open Remote access, make a pairing link and open it on this device.</p>`);

// The secret travels in the link's #fragment, which browsers never send to the server or in a Referer.
const PAIR_PAGE = page('Pair this device', `<p id="msg" role="status">Name this device so you can recognise it on the Mac.</p>
<form id="f"><input id="name" maxlength="60" placeholder="My phone" aria-label="Device name" required>
<button>Pair</button></form>
<script>
const msg = document.getElementById('msg'), form = document.getElementById('f'), btn = form.querySelector('button');
let secret = '';
// Reads the secret from the link and takes it out of the address bar; again if another link is opened in this tab.
const take = () => {
  if (location.hash.length > 1) { secret = location.hash.slice(1); msg.textContent = 'Name this device so you can recognise it on the Mac.'; }
  history.replaceState(null, '', '/pair');
  form.hidden = !secret;
  if (!secret) msg.textContent = 'Open the pairing link shown on the Mac.';
};
take();
window.onhashchange = take;
form.onsubmit = async e => {
  e.preventDefault();
  btn.disabled = true; msg.textContent = 'Pairing…';
  try {
    const r = await fetch('/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kiroom': '1' },
      body: JSON.stringify({ secret, deviceName: document.getElementById('name').value }) });
    if (r.ok) return location.replace('/');
    if (r.status === 401) msg.textContent = 'This pairing link is wrong or has been replaced. On the Mac, open Remote access and make a new link.';
    else if (r.status === 429) {
      const mins = Math.max(1, Math.ceil(Number(r.headers.get('Retry-After') || 900) / 60));
      msg.textContent = 'Too many tries. Wait about ' + mins + ' minute' + (mins === 1 ? '' : 's') + ', then try again.';
    } else msg.textContent = (await r.json().catch(() => ({}))).error || 'Pairing failed. Try again.';
  } catch { msg.textContent = 'Could not reach NeevKingDOM. Check that this device is on the same network (or Tailscale) and try again.'; }
  btn.disabled = false;
};
</script>`);

function createRemote({ state, save, mainPort, onRevoke = () => {} }) {
  // Defaults for state files from before remote access existed: off.
  const r = state.settings.remote || {};
  state.settings.remote = {
    enabled: r.enabled === true,
    address: typeof r.address === 'string' ? r.address : '',
    port: validPort(r.port) ? r.port : mainPort,
  };
  // Secrets are kept apart from settings and never sent to the page: only hashes are stored.
  const a = state.remoteAuth || {};
  state.remoteAuth = { secretHash: typeof a.secretHash === 'string' ? a.secretHash : '', devices: Array.isArray(a.devices) ? a.devices : [] };
  const auth = state.remoteAuth;

  const started = JSON.stringify(state.settings.remote); // what this run of the app uses
  let target = null, listening = false, startError = '';
  const remoteReqs = new WeakMap(); // request -> its paired device, for requests on the remote listener
  const failures = new Map(); // ip -> times of failed pairings
  let globalFailures = [];
  const savedSeen = new Map(); // device id -> when lastSeen was last written to disk

  function checkTarget(address, port) {
    if (typeof address !== 'string' || UNSPECIFIED.has(address.trim())) return 'Pick one of this Mac\'s network addresses.';
    if (!addresses().some(x => x.address === address)) return 'That address is not on this Mac right now.';
    if (!validPort(port)) return 'Use a port from 1024 to 65535.';
    if (port === mainPort && address.startsWith('127.')) return 'That port is already used by NeevKingDOM.';
    return '';
  }

  // Starts the remote listener if remote access was on when the app started. Its errors never
  // stop the main server.
  function start(handler) {
    const { enabled, address, port } = state.settings.remote;
    if (!enabled) return null;
    startError = checkTarget(address, port);
    if (startError) { console.error(`Remote access is off for now: ${startError}`); return null; }
    target = { address, port, host: hostOf(address, port) };
    const server = http.createServer(handler);
    server.on('error', err => {
      listening = false;
      startError = err.code === 'EADDRINUSE' ? `Port ${port} is in use.` : `Could not listen on ${target.host}.`;
      console.error(`Remote access is off for now: ${startError}`);
    });
    server.listen(port, address, () => { listening = true; console.log(`Remote access is on at http://${target.host}`); });
    return server;
  }

  const host = () => (listening ? target.host : null);
  const isRemote = req => remoteReqs.has(req);
  const deviceOf = req => remoteReqs.get(req) || null;
  const localOnly = req => { if (isRemote(req)) throw fail(LOCAL_ONLY, 403); };

  function readCookie(req) {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
    }
    return '';
  }

  // For a request on the remote listener: its paired device, or null. Records it as remote either way.
  function admit(req) {
    const token = readCookie(req);
    const h = token && token.length <= 200 ? sha(token) : null;
    const device = (h && auth.devices.find(d => sameHash(d.tokenHash, h))) || null;
    remoteReqs.set(req, device);
    if (device) {
      device.lastSeen = Date.now();
      if (Date.now() - (savedSeen.get(device.id) || 0) > 60000) { savedSeen.set(device.id, Date.now()); save(); }
    }
    return device;
  }

  const recent = list => list.filter(t => Date.now() - t < WINDOW);
  function retryAfter(ip) {
    globalFailures = recent(globalFailures);
    const mine = recent(failures.get(ip) || []);
    if (mine.length) failures.set(ip, mine); else failures.delete(ip);
    const full = [mine.length >= PER_IP && mine, globalFailures.length >= GLOBAL && globalFailures].filter(Boolean);
    if (!full.length) return 0;
    return Math.max(...full.map(l => Math.ceil((l[0] + WINDOW - Date.now()) / 1000)), 1);
  }

  // POST /pair on the remote listener. The rate limit is checked first, so even the right secret waits.
  function pair(req, body) {
    const ip = req.socket.remoteAddress || '';
    const wait = retryAfter(ip);
    if (wait) throw fail('Too many tries. Wait a while and try again.', 429, { 'Retry-After': String(wait) });
    const secret = body && body.secret;
    const right = typeof secret === 'string' && secret.length <= 200 && auth.secretHash && sameHash(auth.secretHash, sha(secret));
    if (!right) {
      failures.set(ip, [...(failures.get(ip) || []), Date.now()]);
      globalFailures.push(Date.now());
      throw fail('That pairing link is not valid. Make a new one on the Mac.', 401);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const name = (typeof body.deviceName === 'string' && body.deviceName.trim().slice(0, 60)) || 'Device';
    const device = { id: crypto.randomUUID(), name, createdAt: Date.now(), lastSeen: Date.now(), tokenHash: sha(token).toString('hex') };
    auth.devices.push(device);
    save();
    // Secure only when the request came over HTTPS: a browser drops a Secure cookie sent over plain
    // HTTP. Plain HTTP on a LAN is readable by others on it; Tailscale encrypts the link itself.
    const secure = req.socket.encrypted ? '; Secure' : '';
    return { device: { id: device.id, name }, cookie: `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE}${secure}` };
  }

  function revoke(ids) {
    auth.devices = auth.devices.filter(d => !ids.includes(d.id));
    save();
    onRevoke(ids); // closes their live event streams
  }

  function status(req) {
    const s = state.settings.remote;
    const device = deviceOf(req);
    return {
      ...s,
      listening,
      url: listening ? `http://${target.host}` : '',
      error: startError,
      restartNeeded: JSON.stringify(s) !== started,
      note: NOTE,
      addresses: addresses(),
      devices: auth.devices.map(({ id, name, createdAt, lastSeen }) => ({ id, name, createdAt, lastSeen })),
      hasSecret: !!auth.secretHash,
      remote: isRemote(req),
      thisDevice: device ? device.id : null,
    };
  }

  const routes = {
    'GET /api/remote': (_, __, req) => status(req),
    'PATCH /api/remote': (_, b, req) => {
      localOnly(req);
      const cur = state.settings.remote;
      const next = {
        enabled: b.enabled === undefined ? cur.enabled : b.enabled,
        address: b.address === undefined ? cur.address : b.address,
        port: b.port === undefined ? cur.port : Number(b.port),
      };
      if (typeof next.enabled !== 'boolean') throw fail('enabled must be true or false.', 400);
      if (typeof next.address !== 'string') throw fail('Pick one of this Mac\'s network addresses.', 400);
      next.address = next.address.trim();
      // Turning it off keeps working when the saved address has since left this Mac (a new Wi-Fi address).
      const problem = next.enabled || (next.address && next.address !== cur.address) ? checkTarget(next.address, next.port) : (validPort(next.port) ? '' : 'Use a port from 1024 to 65535.');
      if (problem) throw fail(problem, 400);
      state.settings.remote = next;
      save();
      return status(req);
    },
    // The secret is shown once and only its hash is kept; a new one replaces the old.
    'POST /api/remote/secret': (_, b, req) => {
      localOnly(req);
      const secret = crypto.randomBytes(32).toString('base64url');
      auth.secretHash = sha(secret).toString('hex');
      const ids = b.revokeDevices === true ? auth.devices.map(d => d.id) : [];
      if (ids.length) revoke(ids); else save();
      const { address, port } = state.settings.remote;
      return { secret, link: address ? `http://${hostOf(address, port)}/pair#${secret}` : '', devicesRevoked: ids.length, note: NOTE };
    },
    // From the Mac any device; from a remote device only itself.
    'DELETE /api/remote/:kind/:id': ([kind, id], _, req) => {
      if (kind !== 'devices') throw fail('Not found.', 404);
      const me = deviceOf(req);
      if (isRemote(req) && (!me || me.id !== id)) throw fail(LOCAL_ONLY, 403);
      if (!auth.devices.some(d => d.id === id)) throw fail('Device not found.', 404);
      revoke([id]);
      return {};
    },
  };

  return { start, host, admit, isRemote, deviceOf, pair, routes, LOGIN_PAGE, PAIR_PAGE };
}

module.exports = { createRemote, addresses, isTailscale };
