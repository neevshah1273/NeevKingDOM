const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn } = require('child_process');
const PORT = 4799, HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kiroom-'));
const start = () => spawn(process.execPath, [path.join(__dirname, '../server.js')], {
  env: { ...process.env, PORT, KIROOM_HOME: HOME, CLAUDE_BIN: path.join(__dirname, 'fake-claude.js') }, stdio: 'inherit' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = (method, url, body, headers = { 'X-Kiroom': '1' }) => new Promise((ok, no) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: '/api/' + url, headers }, res => {
    let s = ''; res.on('data', d => s += d); res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(s) }));
  }); r.on('error', no); r.end(body && JSON.stringify(body));
});
const until = async (fn, what) => { for (let i = 0; i < 150; i++) { try { const v = await fn(); if (v) return v; } catch {} await sleep(100); } throw new Error('Timed out: ' + what); };
const threads = async () => (await api('GET', 'state')).body.threads;
const status = async (id, s) => until(async () => (await threads()).find(t => t.id === id).status === s, `${id} -> ${s}`);

const { nextRun } = require('../triggers');
const at = (...a) => new Date(...a).getTime(), daily = (time, days) => ({ type: 'daily', enabled: true, time, days });
assert.strictEqual(nextRun(daily('09:00', 'all'), at(2026, 11, 22, 8)), at(2026, 11, 22, 9));       // later today
assert.strictEqual(nextRun(daily('09:00', 'all'), at(2026, 11, 22, 9)), at(2026, 11, 23, 9));       // tomorrow
assert.strictEqual(nextRun(daily('09:00', 'weekdays'), at(2026, 11, 25, 10)), at(2026, 11, 28, 9)); // Friday to Monday
assert.strictEqual(nextRun(daily('09:00', '2'), at(2026, 11, 22, 10)), at(2026, 11, 29, 9));        // same weekday, next week
assert.strictEqual(nextRun({ type: 'every', enabled: true, minutes: 60 }, 0), 3600000);
console.log('ok  trigger times');

(async () => {
  let srv = start();
  try {
    await until(() => api('GET', 'state'), 'server start');
    const floor = (await api('POST', 'floors', { name: 'F' })).body;
    const room = (await api('POST', 'rooms', { floorId: floor.id, name: 'My Room', parallel: 2, instructions: 'be brief' })).body;
    const file = f => path.join(room.folder, f), calls = () => fs.readFileSync(file('calls.log'), 'utf8').trim().split('\n').map(JSON.parse);

    const page = await new Promise((ok, no) => http.get({ host: '127.0.0.1', port: PORT, path: '/' }, res => { let s = ''; res.on('data', d => s += d); res.on('end', () => ok(s)); }).on('error', no));
    assert(page.includes("type: 'search'") && page.includes("'aria-label': 'Search threads'") && page.includes("'aria-label': 'Clear search'") && page.includes('No matching threads'));
    const matches = eval(page.match(/const matches = ([^;]+);/)[1]);
    assert(matches('Fix Login Bug', 'login') && matches('Fix Login Bug', '  BUG ') && matches('Fix Login Bug', '') && matches('Fix Login Bug', '   '));
    assert(!matches('Fix Login Bug', 'logout') && !matches('Fix Login Bug', 'fixlogin'));
    console.log('ok  page has thread search, matching ignores case and spaces');

    for (const headers of [{}, { 'X-Kiroom': '1', Origin: 'https://evil.test' }, { 'X-Kiroom': '1', Host: 'evil.test' }])
      assert.strictEqual((await api('POST', 'floors', { name: 'x' }, headers)).status, 403);
    assert.strictEqual((await api('GET', 'state', null, { Host: 'evil.test' })).status, 403);
    for (const folder of ['/', os.homedir(), 'relative', '/nope/nope'])
      assert.strictEqual((await api('POST', 'rooms', { floorId: floor.id, name: 'x', folder })).status, 400);
    console.log('ok  other sites and bad folders are refused');

    const t = (await api('POST', 'threads', { roomId: room.id, text: 'write one.txt' })).body;
    await status(t.id, 'done');
    assert(fs.existsSync(file('one.txt')));
    await api('POST', `threads/${t.id}/messages`, { text: 'again' });
    await status(t.id, 'done');
    const [c1, c2] = calls();
    assert(!c1.args.includes('--resume') && c2.args.includes('--resume'));
    assert.strictEqual(c1.args[c1.args.indexOf('--permission-mode') + 1], 'auto');
    assert(c1.args.includes('be brief'));
    console.log('ok  thread runs, then resumes its conversation');

    const mgr = (await threads()).find(x => x.kind === 'manager');
    await api('POST', `threads/${mgr.id}/messages`, { text: 'do it' });
    await status(mgr.id, 'done');
    const by = Object.fromEntries((await threads()).filter(x => x.parentId === mgr.id).map(x => [x.title, x.status]));
    assert.deepStrictEqual(by, { A: 'done', Bad: 'failed', C: 'done', D: 'skipped', Retry: 'done' });
    assert(calls().filter(c => c.args.includes('--json-schema')).every(c => c.args[c.args.indexOf('--tools') + 1] === 'Read,Glob,Grep'));
    console.log('ok  manager plans, orders, skips, retries and finishes');

    await api('POST', `threads/${mgr.id}/messages`, { text: 'LONG' });
    await until(async () => (await threads()).some(x => x.title === 'Sleep' && x.status === 'running'), 'sleep running');
    await api('POST', `threads/${mgr.id}/stop`);
    await status(mgr.id, 'stopped');
    assert((await threads()).filter(x => ['Sleep', 'After'].includes(x.title)).every(x => x.status === 'stopped'));
    assert(!fs.existsSync(file('after.txt')));
    console.log('ok  stopping the manager stops its tasks');

    const msgs = async id => (await api('GET', `threads/${id}/messages`)).body.map(m => m.text);
    const steer = (id, text) => api('POST', `threads/${id}/messages`, { text });
    const live = (await api('POST', 'threads', { roomId: room.id, text: 'SLEEP' })).body;
    await until(async () => (await msgs(live.id)).includes('sleeping'), 'agent working');
    await steer(live.id, 'go left');
    await status(live.id, 'done');
    assert((await msgs(live.id)).includes('steered: go left'));
    assert(calls().some(c => c.steer && c.input === 'go left'));

    const late = (await api('POST', 'threads', { roomId: room.id, text: 'LINGER' })).body;
    await until(() => calls().some(c => c.input === 'LINGER'), 'linger');
    await sleep(500);
    await steer(late.id, 'write late.txt');
    await status(late.id, 'done');
    assert(fs.existsSync(file('late.txt')));
    console.log('ok  a running agent can be steered, even as it finishes');

    await steer(mgr.id, 'LONG again');
    const kids = async title => (await threads()).filter(x => x.parentId === mgr.id && x.title === title);
    const nap = await until(async () => (await kids('Sleep')).find(x => x.status === 'running'), 'second sleep');
    const waiting = (await kids('After')).find(x => x.status === 'queued');
    await steer(waiting.id, 'extra');
    assert((await threads()).find(x => x.id === waiting.id).notes.includes('extra'));
    await steer(mgr.id, 'new direction');
    await steer(nap.id, 'wake');
    await until(async () => (await kids('Redirected')).some(x => x.status === 'done'), 'redirected task');
    await status(mgr.id, 'done');
    assert.strictEqual((await threads()).find(x => x.id === waiting.id).status, 'skipped');
    assert(!fs.existsSync(file('after.txt')) && fs.existsSync(file('redirected.txt')));
    console.log('ok  steering the manager holds waiting tasks and re-plans');

    const room2 = (await api('POST', 'rooms', { floorId: floor.id, name: 'Second' })).body;
    const top = (await threads()).find(x => x.kind === 'floor');
    const boss2 = (await threads()).find(x => x.kind === 'manager' && x.roomId === room2.id);
    await steer(top.id, 'whole floor');
    await status(top.id, 'done');
    const work = async () => (await threads()).find(x => x.id === top.id).assignments.map(a => a.status);
    assert.deepStrictEqual(await work(), ['done', 'done', 'skipped']);
    assert((await api('GET', `threads/${boss2.id}/messages`)).body.some(m => m.from === 'Floor Manager' && m.text === 'second'));
    assert(fs.existsSync(path.join(room2.folder, 'retry.txt')));
    await steer(top.id, 'LONG');
    await until(async () => (await threads()).some(x => x.title === 'Sleep' && x.status === 'running'), 'floor work running');
    await api('POST', `threads/${top.id}/stop`);
    await status(top.id, 'stopped'); await status(mgr.id, 'stopped');
    assert.deepStrictEqual((await work()).slice(3), ['stopped', 'stopped', 'skipped']);
    assert(!(await threads()).some(x => ['running', 'queued'].includes(x.status)));
    console.log('ok  floor manager assigns rooms in order, and stopping it stops everything under it');

    const empty = (await api('POST', 'floors', { name: 'Empty' })).body;
    const chief = (await threads()).find(x => x.floorId === empty.id);
    await steer(chief.id, 'SETUP');
    await status(chief.id, 'done');
    const made = (await api('GET', 'state')).body.rooms.filter(r => r.floorId === empty.id);
    assert.deepStrictEqual(made.map(r => [r.name, r.mode]), [['Build', 'auto'], ['Publish', 'auto']]);
    assert.strictEqual(made[0].folder, made[1].folder);
    const publisher = (await threads()).find(x => x.kind === 'manager' && x.roomId === made[1].id);
    assert.strictEqual(publisher.triggers.length, 1);
    await until(async () => (await api('GET', `threads/${publisher.id}/messages`)).body.some(m => m.text.startsWith('publish it')), 'publish after build');
    await status(publisher.id, 'done');
    const notes = (await msgs(chief.id)).join('\n');
    assert.strictEqual(notes.match(/Could not add room "Broken"/g).length, 1); // retried once, then reported
    const asked = fs.readFileSync(path.join(HOME, 'data/floors', empty.id, 'calls.log'), 'utf8');
    assert(asked.includes('would make a loop') && asked.includes('is number 2.'));
    await api('DELETE', `floors/${empty.id}`);
    console.log('ok  floor manager creates rooms and triggers on an empty floor');

    const add = (threadId, o) => api('POST', 'triggers', { threadId, goal: 'triggered', ...o });
    assert.strictEqual((await add(t.id, { type: 'every', minutes: 60 })).status, 400);
    assert.strictEqual((await add(mgr.id, { type: 'every', minutes: 1 })).status, 400);
    assert.strictEqual((await add(mgr.id, { type: 'daily', time: '25:00', days: 'all' })).status, 400);
    assert.strictEqual((await add(boss2.id, { type: 'after', managerId: mgr.id })).status, 200);
    for (const [who, managerId] of [[mgr.id, boss2.id], [mgr.id, mgr.id], [top.id, boss2.id]])
      assert(/loop/.test((await add(who, { type: 'after', managerId })).body.error));
    await steer(mgr.id, 'chain');
    const chained = await until(async () => (await api('GET', `threads/${boss2.id}/messages`)).body.find(m => m.from === 'After My Room Room Manager finishes'), 'chained run');
    assert(chained.text.startsWith('triggered') && chained.text.includes('just finished'));
    await status(boss2.id, 'done');
    await add(top.id, { type: 'daily', time: '09:00', days: 'all' });
    await add(mgr.id, { type: 'every', minutes: 60 });
    const paused = (await threads()).find(x => x.id === boss2.id).triggers[0];
    await api('PATCH', `triggers/${paused.id}`, { enabled: false });
    console.log('ok  triggers validate, chain managers and refuse loops');

    const s = (await api('POST', 'threads', { roomId: room.id, text: 'SLEEP' })).body;
    await status(s.id, 'running');
    srv.kill(); await new Promise(r => srv.once('exit', r));
    // Pretend one run was missed an hour ago and another two days ago
    const saved = path.join(HOME, 'data/kiroom.json'), db = JSON.parse(fs.readFileSync(saved, 'utf8'));
    const trig = (d, id) => d.find(x => x.id === id).triggers[0];
    trig(db.threads, mgr.id).nextRun = Date.now() - 3600e3;
    trig(db.threads, top.id).nextRun = Date.now() - 48 * 3600e3;
    fs.writeFileSync(saved, JSON.stringify(db));
    srv = start();
    await until(() => api('GET', 'state'), 'restart');
    await until(async () => trig(await threads(), mgr.id).lastRun, 'missed run');
    await status(mgr.id, 'done');
    const old = trig(await threads(), top.id);
    assert(!old.lastRun && old.nextRun > Date.now());
    assert.strictEqual((await threads()).find(x => x.id === boss2.id).status, 'done');
    assert.strictEqual(trig(await threads(), boss2.id).lastRun, paused.lastRun);
    console.log('ok  a missed run catches up, a very old one waits, a paused one stays off');
    await status(s.id, 'stopped');
    assert((await api('GET', `threads/${t.id}/messages`)).body.length >= 4);
    console.log('ok  restart keeps history and marks cut-off work as stopped');

    await api('DELETE', `floors/${floor.id}`);
    assert.strictEqual((await threads()).length, 0);
    assert(fs.existsSync(file('one.txt')));
    console.log('ok  deleting a floor keeps project files\n\nAll passed');
  } catch (e) { console.error('FAILED', e); process.exitCode = 1; }
  finally { srv.kill(); fs.rmSync(HOME, { recursive: true, force: true }); }
})();
