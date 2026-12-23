// engine.js through the server: threads, managers, limits, steering, Floor Managers and prompts
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { sleep, until, ok, readLog, startServer, floorWithRoom, spec } = require('./helpers');

spec('engine.spec', async () => {
  const s = await startServer();
  const { api, threads, status, steer, msgs } = s;
  const { floor, room, file, calls } = await floorWithRoom(s);
  const sysOf = c => c.args[c.args.indexOf('--append-system-prompt') + 1] || '';

  const t = (await api('POST', 'threads', { roomId: room.id, text: 'write one.txt' })).body;
  await status(t.id, 'done');
  assert(fs.existsSync(file('one.txt')));
  await api('POST', `threads/${t.id}/messages`, { text: 'again' });
  await status(t.id, 'done');
  const [c1, c2] = calls();
  assert(!c1.args.includes('--resume') && c2.args.includes('--resume'));
  assert.strictEqual(c1.args[c1.args.indexOf('--permission-mode') + 1], 'auto');
  assert(c1.args.some(x => x.startsWith('be brief') && x.includes('/api/agent/threads')));
  const sys = sysOf(c1);
  assert(!sys.includes('X-Kiroom: 1') && sys.includes('X-Kiroom-Token: $KIROOM_TOKEN'));
  assert.deepStrictEqual([...new Set(sys.match(/\/api\/[\w/-]*/g))], ['/api/agent/threads']);
  assert(calls().every(c => c.allowFull === null));
  ok('thread runs, then resumes its conversation');

  const mgr = (await threads()).find(x => x.kind === 'manager');
  await api('POST', `threads/${mgr.id}/messages`, { text: 'do it' });
  await status(mgr.id, 'done');
  const by = Object.fromEntries((await threads()).filter(x => x.parentId === mgr.id).map(x => [x.title, x.status]));
  assert.deepStrictEqual(by, { A: 'done', Bad: 'failed', C: 'done', D: 'skipped', Retry: 'done' });
  assert(calls().filter(c => c.args.includes('--json-schema')).every(c => c.args[c.args.indexOf('--tools') + 1] === 'Read,Glob,Grep' && !c.args.join(' ').includes('/api/agent/threads')));
  ok('manager plans, orders, skips, retries and finishes');

  // The rule to keep specs in step reaches Room Managers and every agent, with or without a key
  const specFiles = "the matching spec file (one <module>.spec.js per module in test/, or the project's own test convention if it has one)";
  const specRule = `When your work adds or changes code, also add or update ${specFiles}. The work isn't done until the project's tests pass.`;
  const ruleOk = x => x.includes(specRule);
  const mgrSys = sysOf(calls().find(c => c.args.includes('--json-schema')));
  assert(mgrSys.includes('You are the Room Manager') && ruleOk(mgrSys));
  assert(mgrSys.includes(`its prompt must say to also add or update ${specFiles}, and that the task isn't done until the project's tests pass`));
  const agentSys = calls().filter(c => !c.args.includes('--json-schema')).map(sysOf);
  assert(agentSys.length && agentSys.every(ruleOk));
  ok('Room Manager and agent prompts say to add or update specs and that work is done only when tests pass');

  await api('POST', `threads/${mgr.id}/messages`, { text: 'LONG' });
  await until(async () => (await threads()).some(x => x.title === 'Sleep' && x.status === 'running'), 'sleep running');
  await api('POST', `threads/${mgr.id}/stop`);
  await status(mgr.id, 'stopped');
  assert((await threads()).filter(x => ['Sleep', 'After'].includes(x.title)).every(x => x.status === 'stopped'));
  assert(!fs.existsSync(file('after.txt')));
  ok('stopping the manager stops its tasks');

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
  ok('a running agent can be steered, even as it finishes');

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
  ok('steering the manager holds waiting tasks and re-plans');

  const room2 = (await api('POST', 'rooms', { floorId: floor.id, name: 'Second' })).body;
  const before = (await threads()).length;
  await steer(mgr.id, 'THREADS');
  await status(mgr.id, 'done');
  const standing = (await threads()).slice(before);
  assert.deepStrictEqual(standing.map(x => [x.title, x.roomId, x.kind]), [['Standing One', room.id, 'chat'], ['Standing Two', room.id, 'chat']]);
  await status(standing[0].id, 'done');
  assert(fs.existsSync(file('standing.txt')));
  const keyless = calls().find(c => c.input === 'write standing.txt');
  assert(!keyless.token && !sysOf(keyless).includes('/api/agent/threads') && ruleOk(sysOf(keyless))); // no key, but still the spec rule
  assert.strictEqual((await threads()).find(x => x.id === standing[1].id).status, 'idle');
  assert(!(await api('GET', `threads/${standing[1].id}/messages`)).body.some(m => m.role === 'user'));
  const said = (await msgs(mgr.id)).join('\n');
  assert(said.includes('Created thread Standing One and started it') && said.includes('Created thread Standing Two') && said.includes('Could not add thread'));
  ok('room manager creates standing threads in its own room, started or waiting');
  await steer(mgr.id, 'THREADS again');
  await until(async () => (await msgs(mgr.id)).some(m => (m || '').startsWith('Skipped')), 'duplicates skipped');
  await status(mgr.id, 'done');
  const named = async title => (await threads()).filter(x => x.title === title);
  assert.strictEqual((await named('Standing One')).length, 1); assert.strictEqual((await named('Standing Two')).length, 1);
  assert((await msgs(mgr.id)).includes('Skipped "Standing One", "Standing Two": already created by this manager.'));
  assert.deepStrictEqual((await named('Standing One'))[0].createdBy, { threadId: mgr.id, by: 'manager' });
  assert.strictEqual((await named('Standing Two'))[0].status, 'idle');
  ok('a room manager replying again with the same threads creates each only once');
  // 6 threads in the first reply and 6 more in a later one: only 8 are made for the goal
  await steer(mgr.id, 'MANYTHREADS');
  await until(async () => (await msgs(mgr.id)).some(m => (m || '').startsWith('Left out')), 'threads left out');
  await status(mgr.id, 'done');
  assert.deepStrictEqual((await threads()).filter(x => /^Many \d+$/.test(x.title)).map(x => x.title), [1, 2, 3, 4, 5, 6, 7, 8].map(i => `Many ${i}`));
  assert((await msgs(mgr.id)).includes('Left out 4 thread(s): at most 8 are created for one goal.'));
  ok('a room manager creates at most 8 threads for one goal, across all its replies');

  // At most 4 agent-made threads run at once; the rest wait in order, and Stop and delete work on them
  const crowd = (await api('POST', 'threads', { roomId: room.id, text: 'AGENT crowd' })).body;
  await until(async () => (await msgs(crowd.id)).includes('agent ready'), 'crowd ready');
  const key3 = JSON.parse(fs.readFileSync(file('agent.json'), 'utf8')).token;
  const naps = [];
  for (let i = 1; i <= 7; i++) naps.push((await api('POST', 'agent/threads', { title: `Nap ${i}`, message: `NAP ${i}` }, { 'X-Kiroom-Token': key3 })).body.id);
  const st = await api('GET', 'state'), of = id => st.body.threads.find(x => x.id === id);
  assert.deepStrictEqual(naps.map(id => of(id).status), ['running', 'running', 'running', 'running', 'queued', 'queued', 'queued']);
  assert(!require('../attention').attention(st.body).some(a => naps.includes(a.id))); // waiting to run is not a problem
  assert((await s.page()).includes("t.status === 'queued' && t.createdBy")); // the page offers Stop for one
  await api('POST', `threads/${naps[4]}/stop`);
  assert.strictEqual(of(naps[4]).status, 'queued'); // the snapshot from before
  await status(naps[4], 'stopped');
  assert.strictEqual((await api('DELETE', `threads/${naps[5]}`)).status, 200);
  for (const i of [0, 1, 2, 3, 6]) await status(naps[i], 'done');
  const naplog = readLog(file('nap.log'));
  assert.deepStrictEqual([...new Set(naplog.map(e => e.input))].sort(), ['NAP 1', 'NAP 2', 'NAP 3', 'NAP 4', 'NAP 7']);
  let atOnce = 0, most = 0;
  for (const e of naplog.sort((x, y) => x.at - y.at || (x.phase === 'end' ? -1 : 1))) { atOnce += e.phase === 'start' ? 1 : -1; most = Math.max(most, atOnce); }
  assert.strictEqual(most, 4);
  const napStart = input => naplog.find(e => e.input === input && e.phase === 'start').at;
  assert(napStart('NAP 7') >= Math.min(...naplog.filter(e => e.phase === 'end').map(e => e.at)));
  assert.strictEqual((await threads()).find(x => x.id === naps[4]).status, 'stopped');
  assert(!(await threads()).some(x => x.id === naps[5]));
  assert.strictEqual(require('../attention').reasonOf((await threads()).find(x => x.id === naps[4]), { threads: await threads() }).reason, 'stopped');
  await steer(crowd.id, 'wake');
  await status(crowd.id, 'done');
  ok('at most 4 agent-made threads run at once; the rest wait, then run, and can be stopped or deleted while waiting');

  const { attention } = require('../attention');
  const why = async id => (attention(await s.state()).find(a => a.id === id) || {}).reason;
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
  assert.strictEqual(await why(top.id), 'stopped'); assert.strictEqual(await why(mgr.id), 'stopped');
  assert(/not finished/.test(attention(await s.state()).find(a => a.id === top.id).text));
  assert.deepStrictEqual((await work()).slice(3), ['stopped', 'stopped', 'skipped']);
  assert(!(await threads()).some(x => ['running', 'queued'].includes(x.status)));
  ok('floor manager assigns rooms in order, and stopping it stops everything under it');

  const empty = (await api('POST', 'floors', { name: 'Empty' })).body;
  const chief = (await threads()).find(x => x.floorId === empty.id);
  await steer(chief.id, 'SETUP');
  await status(chief.id, 'done');
  const made = (await s.state()).rooms.filter(r => r.floorId === empty.id);
  assert.deepStrictEqual(made.map(r => r.name), ['Build', 'Publish']);
  assert.strictEqual(made[0].folder, made[1].folder);
  const publisher = (await threads()).find(x => x.kind === 'manager' && x.roomId === made[1].id);
  assert.strictEqual(publisher.triggers.length, 1);
  await until(async () => (await api('GET', `threads/${publisher.id}/messages`)).body.some(m => m.text.startsWith('publish it')), 'publish after build');
  await status(publisher.id, 'done');
  const notes = (await msgs(chief.id)).join('\n');
  assert.strictEqual(notes.match(/Could not add room "Broken"/g).length, 1); // retried once, then reported
  const asked = fs.readFileSync(path.join(s.home, 'data/floors', empty.id, 'calls.log'), 'utf8');
  assert(asked.includes('would make a loop') && asked.includes('is number 2.'));
  await api('DELETE', `floors/${empty.id}`);
  ok('floor manager creates rooms and triggers on an empty floor');

  // Purpose threads: a Room Manager's tasks reuse one thread per purpose, at most 9 per room
  const roomWith = async name => {
    const r = (await api('POST', 'rooms', { floorId: floor.id, name, parallel: 2 })).body;
    return { r, boss: (await threads()).find(x => x.kind === 'manager' && x.roomId === r.id), log: f => readLog(path.join(r.folder, f)) };
  };
  const tasksIn = async r => (await threads()).filter(x => x.kind === 'task' && x.roomId === r.id);
  const pr = await roomWith('Purposes');
  await steer(pr.boss.id, 'PURPOSE');
  await status(pr.boss.id, 'done');
  const [first] = await tasksIn(pr.r);
  assert.strictEqual(first.purpose, 'Tests'); assert.strictEqual(first.title, 'Tests');
  await steer(pr.boss.id, 'PURPOSE again');
  await status(pr.boss.id, 'done');
  assert.deepStrictEqual((await tasksIn(pr.r)).map(x => x.id), [first.id]);
  const prCalls = pr.log('calls.log');
  const t1 = prCalls.find(c => c.input === 'write t1.txt'), t2 = prCalls.find(c => c.input === 'write t2.txt');
  assert(!t1.args.includes('--resume') && t2.args[t2.args.indexOf('--resume') + 1] === first.sessionId);
  assert(fs.existsSync(path.join(pr.r.folder, 't2.txt')));
  const reused = (await api('GET', `threads/${first.id}/messages`)).body.filter(m => m.role === 'user').map(m => m.text);
  assert.deepStrictEqual(reused, ['write t1.txt', 'write t2.txt']);
  const prSys = sysOf(prCalls.filter(c => c.args.includes('--json-schema')).pop());
  assert(/Purpose threads in this room \(1 of 9\):\n- Tests \(thread "Tests", last used \d{4}-/.test(prSys) && prSys.includes('at most 9'));
  ok('two goals with the same purpose reuse one task thread and resume its session');

  await steer(pr.boss.id, 'SAMEROUND');
  await status(pr.boss.id, 'done');
  const span = input => { const e = pr.log('nap.log').filter(x => x.input === input); return [e.find(x => x.phase === 'start').at, e.find(x => x.phase === 'end').at]; };
  const [s1, s2, s3] = ['NAP s1', 'NAP s2', 'NAP s3'].map(span);
  assert(s1[1] <= s2[0] || s2[1] <= s1[0], 'same-purpose tasks overlapped');
  assert(s3[0] < Math.max(s1[1], s2[1]) && s3[1] > Math.min(s1[0], s2[0]), 'the other purpose ran alongside');
  assert.deepStrictEqual((await tasksIn(pr.r)).map(x => x.purpose).sort(), ['Docs', 'Tests']);
  const roundMsg = (await api('GET', `threads/${pr.boss.id}/messages`)).body.filter(m => m.role === 'tasks').pop();
  assert.strictEqual(roundMsg.text, 'Assigned 3 task(s)'); assert.strictEqual(roundMsg.threadIds.length, 2);
  ok('tasks in one round that share a purpose thread run one after the other, with room parallel 2');

  const cap = await roomWith('Capped');
  await steer(cap.boss.id, 'ELEVEN');
  await status(cap.boss.id, 'done');
  const capped = await tasksIn(cap.r);
  // 8 purposes in round one, then Xray (the 9th), Alpha extra and Yankee: 11 in all
  assert.strictEqual(capped.length, 9);
  assert(capped.some(x => x.purpose === 'Xray') && !capped.some(x => ['Alpha extra', 'Yankee'].includes(x.purpose)));
  const capSaid = await msgs(cap.boss.id);
  assert(capSaid.includes('Room has 9 purpose threads; sent "Alpha extra" to "Alpha".')); // shares a word
  assert.strictEqual(capSaid.filter(m => /^Room has 9 purpose threads; sent "Yankee" to "(Alpha|Bravo)"\.$/.test(m || '')).length, 1); // least recently used
  assert((await api('GET', `threads/${capped.find(x => x.purpose === 'Alpha').id}/messages`)).body.filter(m => m.role === 'user').length >= 2);
  ok('a room never has more than 9 purpose threads; extra purposes go to the closest or least recently used one');

  await api('DELETE', `floors/${floor.id}`);
  assert.strictEqual((await threads()).length, 0);
  assert(fs.existsSync(file('one.txt')));
  ok('deleting a floor keeps project files');
});
