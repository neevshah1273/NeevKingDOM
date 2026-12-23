// attention.js: the Needs attention list, built from a running server's state
const assert = require('assert');
const fs = require('fs');
const { attention } = require('../attention');
const { until, ok, startServer, floorWithRoom, spec } = require('./helpers');

spec('attention.spec', async () => {
  const s = await startServer();
  const { api, threads, status, steer, msgs } = s;
  const { room, file } = await floorWithRoom(s);
  const thread = async text => (await api('POST', 'threads', { roomId: room.id, text })).body;

  // Healthy threads: a direct one, a steered one, a manager's goal and standing threads
  const t = await thread('write one.txt');
  const live = await thread('SLEEP');
  await until(async () => (await msgs(live.id)).includes('sleeping'), 'agent working');
  await steer(live.id, 'go left');
  await status(t.id, 'done'); await status(live.id, 'done');
  const mgr = (await threads()).find(x => x.kind === 'manager');
  await steer(mgr.id, 'do it'); // one of its tasks fails and is retried
  await status(mgr.id, 'done');
  const before = (await threads()).length;
  await steer(mgr.id, 'THREADS');
  await status(mgr.id, 'done');
  const standing = (await threads()).slice(before);
  await status(standing[0].id, 'done');
  // An agent makes one thread that runs and one that waits for the user
  const agent = await thread('AGENT');
  await until(async () => (await msgs(agent.id)).includes('agent ready'), 'agent ready');
  const { token } = JSON.parse(fs.readFileSync(file('agent.json'), 'utf8'));
  const ask = body => api('POST', 'agent/threads', body, { 'X-Kiroom-Token': token });
  const made1 = (await ask({ title: 'From Agent', message: 'write agent.txt' })).body;
  assert.strictEqual((await ask({ title: 'Later 2', start: false })).status, 200);
  await status(made1.id, 'done');
  await steer(agent.id, 'wake');
  await status(agent.id, 'done');

  const needs = async () => attention(await s.state());
  const why = async id => ((await needs()).find(a => a.id === id) || {}).reason;
  const fail = await thread('FAIL');
  const deny = await thread('DENY write denied.txt');
  const both = await thread('DENY FAIL');
  const halt = await thread('SLEEP');
  await status(fail.id, 'failed'); await status(deny.id, 'done'); await status(both.id, 'failed');
  await until(async () => (await msgs(halt.id)).includes('sleeping'), 'halt working');
  assert.strictEqual(await why(halt.id), undefined); // working now, so not yet
  await api('POST', `threads/${halt.id}/stop`);
  await status(halt.id, 'stopped');
  assert((await msgs(deny.id)).includes("Blocked by this room's permissions: Bash, WebFetch"));
  const list = await needs(), item = id => list.find(a => a.id === id);
  assert.deepStrictEqual(item(fail.id), { id: fail.id, title: 'FAIL', floor: 'F', room: 'My Room', updatedAt: item(fail.id).updatedAt, reason: 'failed', text: 'Failed' });
  assert.deepStrictEqual([item(deny.id).reason, item(deny.id).text], ['blocked', 'Blocked by permissions: Bash, WebFetch']);
  assert.strictEqual(list.filter(a => a.id === both.id).length, 1); // failed and blocked: shown once, as blocked
  assert.strictEqual(item(both.id).reason, 'blocked');
  assert.deepStrictEqual([item(halt.id).reason, item(halt.id).text], ['stopped', 'Stopped with work left']);
  assert.deepStrictEqual([item(standing[1].id).reason, item(standing[1].id).text], ['waiting', 'Waiting for your input']);
  assert.strictEqual(item((await threads()).find(x => x.title === 'Later 2').id).reason, 'waiting');
  for (const healthy of [t, live, standing[0], made1, mgr]) assert(!item(healthy.id), `healthy ${healthy.title || healthy.id} listed`);
  const ids = new Set((await threads()).filter(x => x.kind === 'task').map(x => x.id));
  assert(ids.size && !list.some(a => ids.has(a.id))); // tasks are covered by their manager
  const RANK = ['blocked', 'failed', 'stopped', 'waiting'];
  assert(list.every((a, i) => !i || RANK.indexOf(list[i - 1].reason) <= RANK.indexOf(a.reason)));
  await steer(deny.id, 'all good now');
  await status(deny.id, 'done');
  assert.strictEqual(await why(deny.id), undefined);
  await steer(standing[1].id, 'write waited.txt');
  await status(standing[1].id, 'done');
  assert.strictEqual(await why(standing[1].id), undefined);
  assert.strictEqual(await why(fail.id), 'failed'); // still failed, though it has been seen
  ok('needs attention lists failed, blocked, stopped and waiting threads once each, and clears when fixed');
});
