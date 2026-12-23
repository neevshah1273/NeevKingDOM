// remote.js through server.js: off by default (loopback only), settings that wait for a restart,
// the remote listener's Host/Origin checks and auth, pairing, rate limits, revoking devices,
// what remote devices may not do, and old state files without remote settings.
// The "remote" address here is a loopback one, allowed only through KIROOM_TEST_REMOTE_ADDRESS.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { until, ok, tempHome, freePort, startServer, spec } = require('./helpers');

const ADDR = '127.0.0.1';

// One request: { status, headers, text, json }
const rq = (port, method, p, { headers = {}, body, host = ADDR } = {}) => new Promise((done, no) => {
  const r = http.request({ host, port, method, path: p, headers }, res => {
    let t = ''; res.on('data', d => t += d);
    res.on('end', () => { let json; try { json = JSON.parse(t); } catch {} done({ status: res.statusCode, headers: res.headers, text: t, json }); });
  });
  r.on('error', no); r.end(body && JSON.stringify(body));
});
// Resolves with the error code if nothing accepts connections there
const refused = (port, host = ADDR) => rq(port, 'GET', '/api/state', { host }).then(() => false, e => e.code || true);
// An event stream: { status, data(), ended }
const stream = (port, headers) => new Promise((done, no) => {
  const r = http.request({ host: ADDR, port, path: '/api/events', headers }, res => {
    let t = '';
    const ended = new Promise(e => { res.on('end', e); res.on('close', e); });
    res.on('data', d => t += d);
    done({ status: res.statusCode, data: () => t, ended, close: () => r.destroy() });
  });
  r.on('error', no); r.end();
});
const lanAddress = () => Object.values(os.networkInterfaces()).flat().find(i => i && !i.internal && (i.family === 'IPv4' || i.family === 4));

spec('remote.spec', async () => {
  // (h) A state file from before remote access existed
  const home = tempHome();
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.writeFileSync(path.join(home, 'data/kiroom.json'), JSON.stringify({ floors: [], rooms: [], threads: [], settings: { defaultMode: 'auto', setupDone: true } }));
  const s = await startServer({ home, env: { KIROOM_TEST_REMOTE_ADDRESS: ADDR, KIROOM_ALLOW_FULL_ACCESS: '1' } });
  const { api } = s;
  const rp = await freePort();
  let st = (await api('GET', 'remote')).body;
  assert.strictEqual(st.enabled, false); assert.strictEqual(st.address, ''); assert.strictEqual(st.listening, false);
  assert.strictEqual(st.restartNeeded, false); assert.strictEqual(st.remote, false); assert.deepStrictEqual(st.devices, []);
  assert(st.addresses.some(a => a.address === ADDR));
  assert(st.addresses.every(a => a.label && !['0.0.0.0', '::'].includes(a.address)));
  assert.deepStrictEqual((await s.state()).settings, { defaultMode: 'auto', setupDone: true });
  ok('old state without remote settings loads with remote access off');

  // (a) Off: only loopback, the remote port refuses, a bad Host is refused
  assert(await refused(rp));
  const lan = lanAddress();
  if (lan) assert(await refused(s.port, lan.address), 'main server must not be reachable on a network address');
  assert.strictEqual((await api('GET', 'state', null, { Host: 'evil.test' })).status, 403);
  assert.strictEqual((await api('GET', 'state', null, { Host: `${ADDR}:${rp}` })).status, 403);
  ok(`remote off: loopback only${lan ? ' (network address refused)' : ''}, remote port closed, bad Host refused`);

  for (const b of [{ enabled: true, address: '0.0.0.0', port: rp }, { enabled: true, address: '::', port: rp }, { enabled: true, address: '', port: rp },
    { enabled: true, address: '203.0.113.9', port: rp }, { enabled: true, address: ADDR, port: 80 }, { enabled: true, address: ADDR, port: s.port }, { enabled: 'yes' }])
    assert.strictEqual((await api('PATCH', 'remote', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await api('PATCH', 'remote', { enabled: true, address: ADDR, port: rp }, {})).status, 403);
  st = (await api('PATCH', 'remote', { enabled: true, address: ADDR, port: rp })).body;
  assert.strictEqual(st.enabled, true); assert.strictEqual(st.restartNeeded, true); assert.strictEqual(st.listening, false);
  assert(await refused(rp));
  const secret1 = (await api('POST', 'remote/secret', {})).body;
  assert(/^[A-Za-z0-9_-]{43}$/.test(secret1.secret));
  assert.strictEqual(secret1.link, `http://${ADDR}:${rp}/pair#${secret1.secret}`);
  const disk = fs.readFileSync(path.join(home, 'data/kiroom.json'), 'utf8');
  assert(!disk.includes(secret1.secret) && JSON.parse(disk).remoteAuth.secretHash.length === 64);
  assert(!JSON.stringify(await s.state()).includes(JSON.parse(disk).remoteAuth.secretHash));
  ok('remote settings are validated, wait for a restart, and only the secret\'s hash is stored');

  await s.restart();
  await until(async () => !(await refused(rp)), 'remote listener');
  st = (await api('GET', 'remote')).body;
  assert.strictEqual(st.listening, true); assert.strictEqual(st.restartNeeded, false); assert.strictEqual(st.url, `http://${ADDR}:${rp}`);
  if (lan) assert(await refused(s.port, lan.address));

  // (b) Remote, not paired
  const R = (method, p, o = {}) => rq(rp, method, p, o);
  const origin = `http://${ADDR}:${rp}`;
  const home401 = await R('GET', '/');
  assert.strictEqual(home401.status, 401); assert(home401.text.includes('not paired') && !home401.text.includes('Needs attention'));
  for (const p of ['/api/state', '/api/remote', '/attention.js', '/qr.js', '/ui.js', '/api/threads/x/messages']) assert.strictEqual((await R('GET', p)).status, 401, p);
  assert.strictEqual((await stream(rp, {})).status, 401);
  assert.strictEqual((await R('GET', '/api/state', { headers: { Host: 'evil.test' } })).status, 403);
  assert.strictEqual((await R('GET', '/api/state', { headers: { Host: `127.0.0.1:${s.port}` } })).status, 403);
  assert.strictEqual((await R('GET', '/api/state', { headers: { Host: `localhost:${rp}` } })).status, 403);
  assert.strictEqual((await R('GET', '/', { headers: { Origin: 'https://evil.test' } })).status, 403);
  assert.strictEqual((await R('POST', '/api/agent/threads', { headers: { 'X-Kiroom-Token': 'x' } })).status, 403);
  ok('remote listener: unpaired requests (qr.js and ui.js too) get 401 (a login page for /), bad Host or Origin gets 403');

  // (c) Pairing
  let fails = 0;
  const pair = (secret, extra = {}, name = 'Phone') => R('POST', '/pair', { headers: { 'X-Kiroom': '1', Origin: origin, 'Content-Type': 'application/json', ...extra }, body: { secret, deviceName: name } });
  const pairPage = await R('GET', '/pair');
  assert.strictEqual(pairPage.status, 200); assert(pairPage.text.includes('location.hash') && !pairPage.text.includes(secret1.secret));
  assert(pairPage.text.includes('r.status === 429') && pairPage.text.includes('Too many tries') && pairPage.text.includes('wrong or has been replaced'));
  assert(pairPage.text.includes('viewport-fit=cover') && pairPage.text.includes('min-height:44px'));
  assert.strictEqual((await pair(secret1.secret, { 'X-Kiroom': '' })).status, 403);
  assert.strictEqual((await pair(secret1.secret, { Origin: 'https://evil.test' })).status, 403);
  assert.strictEqual((await rq(rp, 'POST', '/pair', { headers: { 'X-Kiroom': '1' }, body: { secret: secret1.secret } })).status, 403); // no Origin
  assert.strictEqual((await pair('wrong')).status, 401); fails++;
  const pa = await pair(secret1.secret);
  assert.strictEqual(pa.status, 200);
  const setCookie = pa.headers['set-cookie'][0];
  assert(/^kiroom_session=[A-Za-z0-9_-]{43};/.test(setCookie), setCookie);
  for (const part of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=']) assert(setCookie.includes(part), part);
  assert(!setCookie.includes('Secure')); // plain HTTP here
  const cookieA = { Cookie: setCookie.split(';')[0] };
  const stA = await R('GET', '/api/state', { headers: cookieA });
  assert.strictEqual(stA.status, 200); assert(Array.isArray(stA.json.floors));
  assert(!stA.text.includes('tokenHash') && !stA.text.includes('remoteAuth'));
  assert.strictEqual((await R('GET', '/', { headers: cookieA })).status, 200);
  assert.strictEqual((await R('GET', '/attention.js', { headers: cookieA })).status, 200);
  const qrA = await R('GET', '/qr.js', { headers: cookieA });
  assert.strictEqual(qrA.status, 200); assert(qrA.text.includes('function qrCode('));
  const uiA = await R('GET', '/ui.js', { headers: cookieA });
  assert.strictEqual(uiA.status, 200); assert(uiA.text.includes('function quoteBlock('));
  const pageA = await R('GET', '/', { headers: cookieA });
  assert(pageA.text.includes('Remote access') && pageA.text.includes('Change this on the Mac itself.') && pageA.text.includes('Sign out this device'));
  const meA = (await R('GET', '/api/remote', { headers: cookieA })).json;
  assert.strictEqual(meA.remote, true); assert.strictEqual(meA.thisDevice, pa.json.id); assert.strictEqual(meA.devices[0].name, 'Phone');
  assert(!JSON.stringify(meA).includes('tokenHash'));
  const sseA = await stream(rp, cookieA);
  assert.strictEqual(sseA.status, 200);
  await api('POST', 'floors', { name: 'F' });
  await until(() => sseA.data().includes('"type":"state"'), 'remote device gets events');
  const disk2 = fs.readFileSync(path.join(home, 'data/kiroom.json'), 'utf8');
  assert(!disk2.includes(cookieA.Cookie.split('=')[1]) && disk2.includes('tokenHash'));
  assert.strictEqual((await api('GET', 'remote')).body.devices.length, 1);
  ok('pairing sets an HttpOnly SameSite=Strict cookie that works for the page, qr.js, ui.js, state and events; a wrong secret gets 401');

  // (f) What a remote device may not do
  const W = (method, p, body, c = cookieA) => R(method, p, { headers: { ...c, 'X-Kiroom': '1', Origin: origin, 'Content-Type': 'application/json' }, body });
  const patchRemote = await W('PATCH', '/api/remote', { enabled: false });
  assert.strictEqual(patchRemote.status, 403); assert.strictEqual(patchRemote.json.error, 'Change this on the Mac itself.');
  assert.strictEqual((await W('POST', '/api/remote/secret', {})).status, 403);
  assert.strictEqual((await W('POST', '/api/remote/secret', { revokeDevices: true })).status, 403);
  assert.strictEqual((await api('GET', 'remote')).body.enabled, true);
  assert.strictEqual((await R('POST', '/api/floors', { headers: { ...cookieA, Origin: origin }, body: { name: 'x' } })).status, 403); // no X-Kiroom
  assert.strictEqual((await R('POST', '/api/floors', { headers: { ...cookieA, 'X-Kiroom': '1' }, body: { name: 'x' } })).status, 403); // no Origin
  const floor = (await W('POST', '/api/floors', { name: 'From phone' })).json;
  assert(floor.id);
  assert.strictEqual((await W('PATCH', '/api/settings', { defaultMode: 'bypassPermissions' })).status, 403);
  assert.strictEqual((await W('POST', '/api/rooms', { floorId: floor.id, name: 'Wide', mode: 'bypassPermissions' })).status, 403);
  const room = (await W('POST', '/api/rooms', { floorId: floor.id, name: 'Narrow' })).json;
  assert.strictEqual(room.mode, 'auto');
  assert.strictEqual((await W('PATCH', `/api/rooms/${room.id}`, { name: 'Narrow', mode: 'bypassPermissions' })).status, 403);
  assert((await s.state()).rooms.every(r => r.mode === 'auto'));
  assert.strictEqual((await W('PATCH', `/api/rooms/${room.id}`, { name: 'Narrow', mode: 'bypassPermissions', confirmFullAccess: true })).json.mode, 'bypassPermissions');
  assert.strictEqual((await api('PATCH', `rooms/${room.id}`, { name: 'Narrow', mode: 'auto' })).status, 200);
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'bypassPermissions' })).status, 200); // on the Mac, as before
  assert.strictEqual((await W('POST', '/api/rooms', { floorId: floor.id, name: 'Inherits' })).status, 403); // would get the Full access default
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'auto' })).status, 200);
  const pb = await pair(secret1.secret, {}, 'Tablet');
  const cookieB = { Cookie: pb.headers['set-cookie'][0].split(';')[0] };
  assert.strictEqual((await W('DELETE', `/api/remote/devices/${pb.json.id}`, undefined, cookieA)).status, 403);
  assert.strictEqual((await R('GET', '/api/state', { headers: cookieB })).status, 200);
  ok('a remote device cannot change remote settings, the secret or other devices, and Full access needs confirmFullAccess');

  // (e) Revoking
  assert.strictEqual((await api('DELETE', `remote/devices/${pa.json.id}`)).status, 200);
  await sseA.ended;
  assert.strictEqual((await R('GET', '/api/state', { headers: cookieA })).status, 401);
  assert.strictEqual((await stream(rp, cookieA)).status, 401);
  const sseB = await stream(rp, cookieB);
  assert.strictEqual((await W('DELETE', `/api/remote/devices/${pb.json.id}`, undefined, cookieB)).status, 200);
  await sseB.ended;
  assert.strictEqual((await R('GET', '/api/state', { headers: cookieB })).status, 401);
  assert.deepStrictEqual((await api('GET', 'remote')).body.devices, []);
  assert.strictEqual((await api('DELETE', 'remote/devices/nope')).status, 404);
  ok('revoking a device (from the Mac or itself) fails its cookie and ends its event stream at once');

  // (g) A new secret replaces the old one; optionally it signs every device out
  const secret2 = (await api('POST', 'remote/secret', {})).body.secret;
  assert.strictEqual((await pair(secret1.secret)).status, 401); fails++;
  const pc = await pair(secret2);
  assert.strictEqual(pc.status, 200);
  const cookieC = { Cookie: pc.headers['set-cookie'][0].split(';')[0] };
  const sseC = await stream(rp, cookieC);
  const secret3 = (await api('POST', 'remote/secret', { revokeDevices: true })).body;
  assert.strictEqual(secret3.devicesRevoked, 1);
  await sseC.ended;
  assert.strictEqual((await R('GET', '/api/state', { headers: cookieC })).status, 401);
  assert.strictEqual((await pair(secret2)).status, 401); fails++;
  ok('regenerating the secret invalidates the old one, and can sign out all devices');

  // (d) Rate limit: 5 failures in 15 minutes, then 429 even with the right secret
  while (fails < 5) { assert.strictEqual((await pair('wrong-' + fails)).status, 401); fails++; }
  const limited = await pair(secret3.secret);
  assert.strictEqual(limited.status, 429);
  assert(Number(limited.headers['retry-after']) > 0);
  assert.deepStrictEqual((await api('GET', 'remote')).body.devices, []);
  assert.strictEqual((await api('GET', 'state')).status, 200); // the Mac is unaffected
  ok('after 5 failed pairings the next try gets 429 with Retry-After, even with the right secret');

  // Turning it off waits for a restart too, then the remote port closes
  assert.strictEqual((await api('PATCH', 'remote', { enabled: false })).body.restartNeeded, true);
  await s.restart();
  assert(await refused(rp));
  assert.strictEqual((await api('GET', 'remote')).body.listening, false);
  ok('turned off, the remote listener is gone after the next start');
});
