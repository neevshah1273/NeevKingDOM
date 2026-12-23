// report.js: plain, read-only reports on a thread, room and floor
const assert = require('assert');
const fs = require('fs');
const { until, ok, startServer, floorWithRoom, spec } = require('./helpers');

spec('report.spec', async () => {
  const s = await startServer();
  const { api, threads, status, steer, msgs } = s;
  const { floor, room, file } = await floorWithRoom(s);
  const room2 = (await api('POST', 'rooms', { floorId: floor.id, name: 'Second' })).body;
  const thread = async text => (await api('POST', 'threads', { roomId: room.id, text })).body;

  const t = await thread('write one.txt');
  await status(t.id, 'done');
  await steer(t.id, 'again');
  await status(t.id, 'done');
  const mgr = (await threads()).find(x => x.kind === 'manager' && x.roomId === room.id);
  await steer(mgr.id, 'do it');
  await status(mgr.id, 'done');
  const fail = await thread('FAIL');
  await status(fail.id, 'failed');
  // An agent leaves a thread that has never run
  const agent = await thread('AGENT');
  await until(async () => (await msgs(agent.id)).includes('agent ready'), 'agent ready');
  const grant = JSON.parse(fs.readFileSync(file('agent.json'), 'utf8'));
  assert.strictEqual((await api('POST', 'agent/threads', { title: 'Later 3', start: false }, { 'X-Kiroom-Token': grant.token })).status, 200);
  await steer(agent.id, 'wake');
  await status(agent.id, 'done');
  // The Floor Manager finishes one goal, then is stopped during a second
  const top = (await threads()).find(x => x.kind === 'floor');
  await steer(top.id, 'whole floor');
  await status(top.id, 'done');
  await steer(top.id, 'LONG');
  await until(async () => (await threads()).some(x => x.title === 'Sleep' && x.status === 'running'), 'floor work running');
  await api('POST', `threads/${top.id}/stop`);
  await status(top.id, 'stopped'); await status(mgr.id, 'stopped');

  const report = (kind, id, h) => api('GET', `report/${kind}/${id}`, null, h);
  const lines = r => r.body.sections.flatMap(x => x.lines).join('\n');
  const snap = async () => Promise.all([t, mgr, top].map(async x => {
    const y = (await threads()).find(z => z.id === x.id);
    return [y.status, y.sessionId, y.cost, JSON.stringify((await api('GET', `threads/${x.id}/messages`)).body)];
  }));
  const was = await snap();
  const tr = await report('thread', t.id);
  assert.strictEqual(tr.status, 200);
  assert.strictEqual(tr.body.title, 'Report: write one.txt');
  assert.deepStrictEqual(tr.body.sections.map(x => x.heading), ['What it was asked', 'Where it stands', 'What needs you', 'Cost']);
  assert(lines(tr).includes('First: write one.txt') && lines(tr).includes('Latest: again') && lines(tr).includes('Finished.'));
  assert(lines(tr).includes('$0.02 so far') && tr.body.text.includes('Nothing needs you right now.'));
  const failRep = lines(await report('thread', fail.id));
  assert(failRep.includes('Failed.') && failRep.includes('What went wrong: boom') && failRep.includes('FAIL: Failed'));
  const blank = lines(await report('thread', (await threads()).find(x => x.title === 'Later 3').id));
  assert(blank.includes('Nothing yet') && blank.includes('Ready, not started yet') && blank.includes('No cost recorded yet.'));
  const rr = await report('room', room.id);
  assert.strictEqual(rr.status, 200);
  assert.strictEqual(rr.body.title, 'Report: My Room');
  assert(lines(rr).includes('First: do it') && /Tasks: \d+ in total; \d+ done, \d+ failed/.test(lines(rr)) && lines(rr).includes('Failed: Bad'));
  assert(lines(rr).includes('Room Manager: Stopped before finishing.') && lines(rr).includes('Stopped with work left'));
  const roomCost = (await threads()).filter(x => x.roomId === room.id).reduce((a, x) => a + x.cost, 0);
  assert(lines(rr).includes(`$${roomCost.toFixed(2)} so far`));
  assert.deepStrictEqual((await report('thread', mgr.id)).body, rr.body); // a manager's report is its room's
  const fr = await report('floor', floor.id);
  assert.strictEqual(fr.status, 200);
  assert(lines(fr).includes('First: whole floor') && lines(fr).includes('Latest: LONG'));
  assert(lines(fr).includes('Assignments to rooms: 6 in total; 2 done, 2 stopped, 2 skipped.') && lines(fr).includes('My Room: Room Manager stopped'));
  const floorCost = (await threads()).filter(x => x.id === top.id || [room.id, room2.id].includes(x.roomId)).reduce((a, x) => a + x.cost, 0);
  assert(floorCost > roomCost && lines(fr).includes(`$${floorCost.toFixed(2)} so far`));
  assert.deepStrictEqual((await report('thread', top.id)).body, fr.body);
  const quiet = (await api('POST', 'rooms', { floorId: floor.id, name: 'Quiet' })).body;
  const qr = await report('room', quiet.id);
  assert(qr.status === 200 && lines(qr).includes('Nothing yet') && lines(qr).includes('Nothing is running or stuck.') && lines(qr).includes('No cost recorded yet.'));
  await api('DELETE', `rooms/${quiet.id}`);
  for (const [kind, id] of [['thread', 'nope'], ['room', 'nope'], ['floor', 'nope'], ['room', t.id], ['user', t.id]])
    assert.strictEqual((await report(kind, id)).status, 404, `${kind}/${id}`);
  assert.strictEqual((await api('GET', `report/thread`)).status, 404);
  assert.strictEqual((await api('GET', `report/thread/${t.id}/extra`)).status, 404);
  for (const h of [{}, { 'X-Kiroom': '1', Origin: 'https://evil.test' }, { 'X-Kiroom': '1', Host: 'evil.test' }, { 'X-Kiroom': '1', 'X-Kiroom-Token': grant.token }])
    assert.strictEqual((await report('thread', t.id, h)).status, 403);
  assert.deepStrictEqual(await snap(), was);
  const page = await s.page();
  assert(page.includes("'Report'") && page.includes('reportView') && page.includes("reportButton('room', r.id)"));
  ok('reports on a thread, room and floor are plain, read-only, refused to other sites and agents, and 404 when unknown');
});
