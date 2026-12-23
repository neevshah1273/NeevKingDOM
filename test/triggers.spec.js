// triggers.js: when triggers run next, and triggers through the server (validation, chains, missed runs)
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { nextRun } = require('../triggers');
const { until, ok, startServer, floorWithRoom, spec } = require('./helpers');

spec('triggers.spec', async () => {
  const at = (...a) => new Date(...a).getTime(), daily = (time, days) => ({ type: 'daily', enabled: true, time, days });
  assert.strictEqual(nextRun(daily('09:00', 'all'), at(2026, 11, 22, 8)), at(2026, 11, 22, 9));       // later today
  assert.strictEqual(nextRun(daily('09:00', 'all'), at(2026, 11, 22, 9)), at(2026, 11, 23, 9));       // tomorrow
  assert.strictEqual(nextRun(daily('09:00', 'weekdays'), at(2026, 11, 25, 10)), at(2026, 11, 28, 9)); // Friday to Monday
  assert.strictEqual(nextRun(daily('09:00', '2'), at(2026, 11, 22, 10)), at(2026, 11, 29, 9));        // same weekday, next week
  assert.strictEqual(nextRun({ type: 'every', enabled: true, minutes: 60 }, 0), 3600000);
  ok('trigger times');

  const s = await startServer();
  const { api, threads, status, steer } = s;
  const { floor, room } = await floorWithRoom(s);
  const room2 = (await api('POST', 'rooms', { floorId: floor.id, name: 'Second' })).body;
  const t = (await api('POST', 'threads', { roomId: room.id, text: 'write one.txt' })).body;
  await status(t.id, 'done');
  const all = await threads();
  const mgr = all.find(x => x.kind === 'manager' && x.roomId === room.id);
  const boss2 = all.find(x => x.kind === 'manager' && x.roomId === room2.id);
  const top = all.find(x => x.kind === 'floor');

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
  ok('triggers validate, chain managers and refuse loops');

  await s.stop();
  // Pretend one run was missed an hour ago and another two days ago
  const saved = path.join(s.home, 'data/kiroom.json'), db = JSON.parse(fs.readFileSync(saved, 'utf8'));
  const trig = (d, id) => d.find(x => x.id === id).triggers[0];
  trig(db.threads, mgr.id).nextRun = Date.now() - 3600e3;
  trig(db.threads, top.id).nextRun = Date.now() - 48 * 3600e3;
  fs.writeFileSync(saved, JSON.stringify(db));
  await s.restart();
  await until(async () => trig(await threads(), mgr.id).lastRun, 'missed run');
  await status(mgr.id, 'done');
  const old = trig(await threads(), top.id);
  assert(!old.lastRun && old.nextRun > Date.now());
  assert.strictEqual((await threads()).find(x => x.id === boss2.id).status, 'done');
  assert.strictEqual(trig(await threads(), boss2.id).lastRun, paused.lastRun);
  ok('a missed run catches up, a very old one waits, a paused one stays off');
});
