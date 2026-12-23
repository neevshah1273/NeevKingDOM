// server.js over HTTP: settings, the Full access gate, Host/Origin/X-Kiroom checks, the page,
// the agent token route and its limits, and applyToAll
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { sleep, until, ok, tempHome, readLog, startServer, floorWithRoom, spec } = require('./helpers');

spec('server.spec', async () => {
  const s = await startServer();
  const { api, settings, threads, status, steer, msgs } = s;

  assert.deepStrictEqual(await settings(), { defaultMode: 'auto', setupDone: false });
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'yolo' })).status, 400);
  assert.strictEqual((await api('PATCH', 'settings', {})).status, 400);
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'plan' }, {})).status, 403);
  assert.deepStrictEqual(await settings(), { defaultMode: 'auto', setupDone: false });
  ok('settings start at Auto with setup pending, and bad or cross-site changes are refused');

  const fullOff = await api('PATCH', 'settings', { defaultMode: 'bypassPermissions' });
  assert.strictEqual(fullOff.status, 400);
  assert(fullOff.body.error.includes('KIROOM_ALLOW_FULL_ACCESS=1'));
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'bypassPermissions', applyToAll: true })).status, 400);
  assert.strictEqual((await s.state()).allowFullAccess, false);
  assert.deepStrictEqual(await settings(), { defaultMode: 'auto', setupDone: false });
  const { floor, room, file, calls } = await floorWithRoom(s);
  // Without KIROOM_ALLOW_FULL_ACCESS, a request with only the page's header (all a local agent
  // needs, with no key) cannot set Full access on a new or existing room either.
  const noKey = { 'X-Kiroom': '1' };
  assert.strictEqual((await api('POST', 'rooms', { floorId: floor.id, name: 'Wide', mode: 'bypassPermissions' }, noKey)).status, 400);
  assert.strictEqual((await api('PATCH', `rooms/${room.id}`, { name: room.name, mode: 'bypassPermissions' }, noKey)).status, 400);
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'bypassPermissions', applyToAll: true }, noKey)).status, 400);
  const st0 = await s.state();
  assert(st0.rooms.every(r => r.mode === 'auto') && !st0.rooms.some(r => r.name === 'Wide'));
  assert(!fs.readFileSync(path.join(s.home, 'data/kiroom.json'), 'utf8').includes('allowFullAccess'));
  ok('without KIROOM_ALLOW_FULL_ACCESS, Full access is refused for settings, new rooms and room edits');

  const page = await s.page();
  assert(page.includes("type: 'search'") && page.includes("'aria-label': 'Search threads'") && page.includes("'aria-label': 'Clear search'") && page.includes('No matching threads'));
  const matches = eval(page.match(/const matches = ([^;]+);/)[1]);
  assert(matches('Fix Login Bug', 'login') && matches('Fix Login Bug', '  BUG ') && matches('Fix Login Bug', '') && matches('Fix Login Bug', '   '));
  assert(!matches('Fix Login Bug', 'logout') && !matches('Fix Login Bug', 'fixlogin'));
  ok('page has thread search, matching ignores case and spaces');
  assert(page.includes('Also apply to all existing rooms') && page.includes("'PATCH', 'settings'") && page.includes('Make Full access the default'));
  assert(page.includes('Full access is off. To allow it, start NeevKingDOM with KIROOM_ALLOW_FULL_ACCESS=1.') && page.includes('state.allowFullAccess'));
  ok('page has the permissions setup, with Full access hidden while it is off');
  const shared = await s.get('/attention.js');
  assert(page.includes('<script src="/attention.js"></script>') && page.includes('Needs attention') && page.includes('All clear'));
  assert.strictEqual(shared[0], 200); assert(shared[1].includes('function attention(state)'));
  ok('page has the Needs attention box and loads its shared code');
  const qr = await s.get('/qr.js');
  assert(page.includes('<script src="/qr.js"></script>')); assert.strictEqual(qr[0], 200); assert(qr[1].includes('function qrCode('));
  for (const text of ["'Remote access'", "'Pair a device'", "'Regenerate secret'", "'Revoke'", "'Sign out this device'", "'Change this on the Mac itself.'",
    "'POST', 'remote/secret'", "'PATCH', 'remote'", '`remote/devices/${', 'can control agents on this Mac', "'Copy'", 'qrCode(shown.link)', "'LAN'", "'Tailscale'"])
    assert(page.includes(text), text);
  assert(page.includes('confirmFullAccess: true') && page.includes('fullFromHere('));
  ok('page has the Remote access panel (settings, pairing link with QR code, devices) and serves qr.js locally');
  const ui = await s.get('/ui.js');
  assert.strictEqual(ui[0], 200); assert(ui[1].includes('function quoteBlock(') && ui[1].includes('function appendToDraft('));
  assert(page.includes('<script src="/ui.js"></script>') && page.indexOf('<script src="/ui.js"></script>') < page.indexOf('<script>\n'));
  for (const text of ["'aria-label': 'Quote selected text'", "'selectionchange'", "'touchend'", 'getBoundingClientRect()', 'onpointerdown', 'preventDefault()',
    'appendToDraft(', 'quoteBlock(q.text, b.comment)', 'drafts[q.threadId] =', "'.msg.user,.msg.assistant", "closest('button,.from')", 'setSelectionRange(box.value.length', '.quotebtn{'])
    assert(page.includes(text), text);
  ok('page has the Quote button for selected message text and serves ui.js locally');
  assert(ui[1].includes('function clampWidth(') && ui[1].includes('function stepWidth('));
  for (const text of ['id="navgrip" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"', 'tabindex="0"', "'aria-valuenow'", "'aria-valuemin'", "'aria-valuemax'",
    'var(--nav-w,270px)', "'kiroom.navWidth'", 'setPointerCapture(', 'ondblclick', 'stepWidth(', 'clampWidth(', "'--nav-w'", ' #navgrip{display:none}', 'body.resizing{', 'user-select:none', '#navgrip:focus-visible'])
    assert(page.includes(text), text);
  ok('page has the sidebar resize handle (separator with aria values, pointer and keyboard, saved width, hidden on phones)');
  assert(page.includes('viewport-fit=cover') && page.includes('@media(max-width:720px)') && page.includes('env(safe-area-inset-bottom)'));
  assert(page.includes("'aria-controls': 'nav'") && page.includes('min-height:44px') && page.includes('prefers-reduced-motion'));
  ok('page has the phone layout: Threads toggle, safe-area insets, 44px targets, reduced motion');

  for (const headers of [{}, { 'X-Kiroom': '1', Origin: 'https://evil.test' }, { 'X-Kiroom': '1', Host: 'evil.test' }])
    assert.strictEqual((await api('POST', 'floors', { name: 'x' }, headers)).status, 403);
  assert.strictEqual((await api('GET', 'state', null, { Host: 'evil.test' })).status, 403);
  for (const folder of ['/', os.homedir(), 'relative', '/nope/nope'])
    assert.strictEqual((await api('POST', 'rooms', { floorId: floor.id, name: 'x', folder })).status, 400);
  ok('other sites and bad folders are refused');

  // A manager's standing thread, to show below that threads made by managers get no key
  const room2 = (await api('POST', 'rooms', { floorId: floor.id, name: 'Second' })).body;
  const mgr = (await threads()).find(x => x.kind === 'manager' && x.roomId === room.id);
  await steer(mgr.id, 'THREADS');
  await status(mgr.id, 'done');
  await until(() => calls().some(c => c.input === 'write standing.txt'), 'standing thread runs');

  const agent = (await api('POST', 'threads', { roomId: room.id, text: 'AGENT' })).body;
  await until(async () => (await msgs(agent.id)).includes('agent ready'), 'agent ready');
  const grant = JSON.parse(fs.readFileSync(file('agent.json'), 'utf8'));
  assert.strictEqual(grant.url, `http://127.0.0.1:${s.port}`);
  // Agents send only their key, never the page's X-Kiroom header
  const ask = (body, token = grant.token, h = {}) => api('POST', 'agent/threads', body, { ...(token && { 'X-Kiroom-Token': token }), ...h });
  const made1 = await ask({ roomId: room2.id, title: 'From Agent', message: 'write agent.txt' });
  assert.strictEqual(made1.status, 200);
  assert.strictEqual((await threads()).find(x => x.id === made1.body.id).roomId, room.id);
  await status(made1.body.id, 'done');
  assert(fs.existsSync(file('agent.txt')) && !fs.existsSync(path.join(room2.folder, 'agent.txt')));
  assert.strictEqual((await ask({ title: 'x', message: 'y' }, null)).status, 401);
  assert.strictEqual((await ask({ title: 'x', message: 'y' }, 'not-a-token')).status, 401);
  assert.strictEqual((await ask({ title: 'x', message: 'y' }, grant.token, { Host: 'evil.test' })).status, 403);
  assert.strictEqual((await ask({ title: 'x', message: 'y' }, grant.token, { Origin: 'https://evil.test' })).status, 403);
  assert.strictEqual((await api('POST', 'agent/nothing', {}, {})).status, 401);
  assert.strictEqual((await api('POST', 'agent/nothing', {}, { 'X-Kiroom': '1' })).status, 401);
  for (const [method, url, body] of [['PATCH', 'settings', { defaultMode: 'plan' }], ['POST', 'rooms', { floorId: floor.id, name: 'x' }], ['PATCH', `rooms/${room.id}`, { name: 'x', mode: 'plan' }], ['GET', 'state']])
    assert.strictEqual((await api(method, url, body, { 'X-Kiroom-Token': grant.token })).status, 403, `${method} ${url}`);
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'bypassPermissions', applyToAll: true }, { 'X-Kiroom': '1', 'X-Kiroom-Token': grant.token })).status, 403);
  assert.strictEqual((await api('POST', 'rooms', { floorId: floor.id, name: 'x' }, { 'X-Kiroom': '1', 'X-Kiroom-Token': grant.token })).status, 403);
  assert.deepStrictEqual(await settings(), { defaultMode: 'auto', setupDone: false });
  assert.strictEqual((await ask({ title: '', message: 'y' })).status, 400);
  for (let i = 2; i <= 8; i++) assert.strictEqual((await ask({ title: `Later ${i}`, start: false })).status, 200);
  const tooMany = await ask({ title: 'Too many', start: false });
  assert.strictEqual(tooMany.status, 429); assert.strictEqual(tooMany.body.error, 'This run already created 8 threads.');
  assert.strictEqual((await threads()).find(x => x.title === 'Later 2').status, 'idle');
  assert((await msgs(agent.id)).includes('🧵 Created thread From Agent'));
  await steer(agent.id, 'wake');
  await status(agent.id, 'done');
  assert.strictEqual((await ask({ title: 'x', message: 'y' })).status, 401);
  ok('agents create threads only in their own room, with a capped token that ends with the turn');

  // Threads made by an agent or manager get no key, so they cannot make more threads
  const tokenOf = input => calls().find(c => c.input === input && !c.steer).token;
  assert.strictEqual(tokenOf('AGENT'), true);
  assert.strictEqual(tokenOf('write agent.txt'), false);
  assert.strictEqual(tokenOf('write standing.txt'), false);
  const keyNow = () => JSON.parse(fs.readFileSync(file('agent.json'), 'utf8')).token;
  const relay = (await api('POST', 'threads', { roomId: room.id, text: 'AGENT relay' })).body;
  const key1 = await until(async () => (await msgs(relay.id)).includes('agent ready') && keyNow() !== grant.token && keyNow(), 'relay ready');
  const child = await ask({ title: 'Child', message: 'TRYSPAWN' }, key1);
  assert.strictEqual(child.status, 200);
  await status(child.body.id, 'done');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file('tryspawn.json'), 'utf8')), { status: 401 });
  assert.strictEqual(tokenOf('TRYSPAWN'), false);
  assert(!(await threads()).some(x => x.title === 'Grandchild'));
  assert.deepStrictEqual((await threads()).find(x => x.id === child.body.id).createdBy, { threadId: relay.id, by: 'agent' });
  ok('a thread made by an agent runs without a key, and the agent route refuses it');

  // The cap of 8 counts every turn of one run: here 5 in the first turn and 3 in a later one
  for (let i = 1; i <= 4; i++) assert.strictEqual((await ask({ title: `Relay ${i}`, start: false }, key1)).status, 200);
  await steer(relay.id, 'LINGER');
  await until(() => calls().some(c => c.steer && c.input === 'LINGER'), 'relay lingers');
  await sleep(500);
  await steer(relay.id, 'AGENT second turn');
  const key2 = await until(() => keyNow() !== key1 && keyNow(), 'second turn of the run');
  assert.strictEqual((await ask({ title: 'x', start: false }, key1)).status, 401); // the first turn's key ended with it
  for (let i = 5; i <= 7; i++) assert.strictEqual((await ask({ title: `Relay ${i}`, start: false }, key2)).status, 200);
  const ninth = await ask({ title: 'Relay 9', start: false }, key2);
  assert.strictEqual(ninth.status, 429); assert.strictEqual(ninth.body.error, 'This run already created 8 threads.');
  await steer(relay.id, 'wake');
  await status(relay.id, 'done');
  assert.strictEqual((await threads()).filter(x => x.createdBy && x.createdBy.threadId === relay.id).length, 8);
  ok('one run can create at most 8 threads across all its turns');

  const setDefault = async b => { const r = await api('PATCH', 'settings', b); assert.strictEqual(r.status, 200); };
  const modes = async () => Object.fromEntries((await s.state()).rooms.map(r => [r.id, r.mode]));
  await setDefault({ defaultMode: 'plan' });
  assert.deepStrictEqual(await settings(), { defaultMode: 'plan', setupDone: true });
  assert.strictEqual((await modes())[room.id], 'auto');
  const planned = (await api('POST', 'rooms', { floorId: floor.id, name: 'Planned' })).body;
  assert.strictEqual(planned.mode, 'plan');
  assert.strictEqual((await api('POST', 'rooms', { floorId: floor.id, name: 'Chosen', mode: 'acceptEdits' })).body.mode, 'acceptEdits');
  assert.strictEqual((await api('PATCH', `rooms/${room.id}`, { name: room.name })).body.mode, 'auto'); // editing keeps the room's own mode
  const empty = (await api('POST', 'floors', { name: 'Empty' })).body;
  const chief = (await threads()).find(x => x.floorId === empty.id);
  await steer(chief.id, 'SETUP');
  await status(chief.id, 'done');
  const made = (await s.state()).rooms.filter(r => r.floorId === empty.id);
  assert.deepStrictEqual(made.map(r => [r.name, r.mode]), [['Build', 'plan'], ['Publish', 'plan']]);
  await setDefault({ defaultMode: 'acceptEdits', applyToAll: true });
  assert(Object.values(await modes()).every(m => m === 'acceptEdits'));
  await setDefault({ defaultMode: 'auto', applyToAll: true });
  assert(Object.values(await modes()).every(m => m === 'auto'));
  assert.deepStrictEqual(await settings(), { defaultMode: 'auto', setupDone: true });
  ok('new rooms and Floor Manager rooms use the default; existing rooms change only with applyToAll');
  await s.stop();

  // A state file saved with Full access, loaded while it is off, runs as Auto and is left as saved.
  const home2 = tempHome();
  const proj = path.join(home2, 'proj'), saved2 = path.join(home2, 'data/kiroom.json'), now = Date.now();
  fs.mkdirSync(proj); fs.mkdirSync(path.join(home2, 'data'));
  fs.writeFileSync(saved2, JSON.stringify({
    floors: [{ id: 'f1', name: 'Saved floor' }],
    rooms: [{ id: 'r1', floorId: 'f1', name: 'Saved room', mode: 'bypassPermissions', model: '', folder: proj, parallel: 1, instructions: '' }],
    threads: [{ id: 'm1', roomId: 'r1', kind: 'manager', title: 'Room Manager', status: 'idle', sessionId: null, cost: 0, createdAt: now, updatedAt: now }],
    settings: { defaultMode: 'bypassPermissions', setupDone: true },
  }));
  const s2 = await startServer({ home: home2 });
  const st2 = await s2.state();
  assert.strictEqual(st2.allowFullAccess, false);
  assert.strictEqual(st2.rooms[0].mode, 'auto'); assert.strictEqual(st2.settings.defaultMode, 'auto');
  const w = (await s2.api('POST', 'threads', { roomId: 'r1', text: 'write wide.txt' })).body;
  await s2.status(w.id, 'done');
  const projCalls = () => readLog(path.join(proj, 'calls.log'));
  assert.strictEqual(projCalls()[0].args[projCalls()[0].args.indexOf('--permission-mode') + 1], 'auto');
  assert.strictEqual((await s2.api('POST', 'rooms', { floorId: 'f1', name: 'Defaulted' })).body.mode, 'auto');
  const fm = (await s2.threads()).find(x => x.kind === 'floor');
  await s2.steer(fm.id, 'FULLROOM');
  await s2.status(fm.id, 'done');
  const fmAsked = fs.readFileSync(path.join(home2, 'data/floors/f1/calls.log'), 'utf8');
  assert(fmAsked.includes('Could not add room \\"Wide\\": Full access is turned off'));
  const roomsNow = (await s2.state()).rooms;
  assert(!roomsNow.some(r => r.name === 'Wide') && roomsNow.find(r => r.name === 'Plain').mode === 'auto');
  assert(projCalls().every(c => c.args[c.args.indexOf('--permission-mode') + 1] === 'auto'));
  const disk = JSON.parse(fs.readFileSync(saved2, 'utf8'));
  assert.strictEqual(disk.rooms[0].mode, 'bypassPermissions'); assert.strictEqual(disk.settings.defaultMode, 'bypassPermissions');
  assert(!('allowFullAccess' in disk));
  assert(Object.values(disk.rooms).filter(r => r.id !== 'r1').every(r => r.mode === 'auto'));
  ok('saved Full access runs and shows as Auto while it is off, and Floor Managers cannot make Full access rooms');
  await s2.stop();

  // With KIROOM_ALLOW_FULL_ACCESS=1, a room can have Full access, but applyToAll never sets it.
  const s3 = await startServer({ env: { KIROOM_ALLOW_FULL_ACCESS: '1' } });
  assert.strictEqual((await s3.state()).allowFullAccess, true);
  const f3 = (await s3.api('POST', 'floors', { name: 'F' })).body;
  const r3 = (await s3.api('POST', 'rooms', { floorId: f3.id, name: 'Open' })).body;
  assert.strictEqual(r3.mode, 'auto');
  const set3 = await s3.api('PATCH', `rooms/${r3.id}`, { name: 'Open', mode: 'bypassPermissions' });
  assert.strictEqual(set3.status, 200); assert.strictEqual(set3.body.mode, 'bypassPermissions');
  assert.strictEqual((await s3.api('POST', 'rooms', { floorId: f3.id, name: 'Also open', mode: 'bypassPermissions' })).body.mode, 'bypassPermissions');
  const t3 = (await s3.api('POST', 'threads', { roomId: r3.id, text: 'write open.txt' })).body;
  await s3.status(t3.id, 'done');
  const c3 = readLog(path.join(r3.folder, 'calls.log'));
  assert.strictEqual(c3[0].args[c3[0].args.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert(c3.every(c => c.allowFull === null)); // the switch is not passed on to agents
  const all3 = await s3.api('PATCH', 'settings', { defaultMode: 'bypassPermissions', applyToAll: true });
  assert.strictEqual(all3.status, 400); assert(/all rooms/.test(all3.body.error));
  const st3 = await s3.state();
  assert.strictEqual(st3.settings.defaultMode, 'auto');
  assert.deepStrictEqual(st3.rooms.map(r => r.mode), ['bypassPermissions', 'bypassPermissions']);
  assert.strictEqual((await s3.api('PATCH', 'settings', { defaultMode: 'bypassPermissions' })).status, 200);
  assert(!fs.readFileSync(path.join(s3.home, 'data/kiroom.json'), 'utf8').includes('allowFullAccess'));
  ok('with KIROOM_ALLOW_FULL_ACCESS=1 a room can have Full access, applyToAll never sets it, and agents never get the switch');
});
