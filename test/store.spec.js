// store.js: saved state survives a restart, and old state files (without settings) still load
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { attention } = require('../attention');
const { ok, startServer, floorWithRoom, spec } = require('./helpers');

spec('store.spec', async () => {
  const s = await startServer();
  const { api, status, steer } = s;
  const { room } = await floorWithRoom(s);
  assert.strictEqual((await api('PATCH', 'settings', { defaultMode: 'auto', applyToAll: true })).status, 200);
  const t = (await api('POST', 'threads', { roomId: room.id, text: 'write one.txt' })).body;
  await status(t.id, 'done');
  await steer(t.id, 'again');
  await status(t.id, 'done');
  const cut = (await api('POST', 'threads', { roomId: room.id, text: 'SLEEP' })).body;
  await status(cut.id, 'running');

  await s.stop();
  const saved = path.join(s.home, 'data/kiroom.json'), db = JSON.parse(fs.readFileSync(saved, 'utf8'));
  assert.deepStrictEqual(db.settings, { defaultMode: 'auto', setupDone: true, remote: { enabled: false, address: '', port: s.port } });
  delete db.settings; // as in state files from before settings existed
  fs.writeFileSync(saved, JSON.stringify(db));
  await s.restart();
  assert.deepStrictEqual(await s.settings(), { defaultMode: 'auto', setupDone: false });
  await status(cut.id, 'stopped');
  assert.strictEqual((attention(await s.state()).find(a => a.id === cut.id) || {}).reason, 'stopped');
  assert((await api('GET', `threads/${t.id}/messages`)).body.length >= 4);
  ok('restart keeps history, marks cut-off work as stopped, and loads old state without settings');

  // Task threads saved before purposes existed still load, show and keep working; they are not reused
  const mgr = (await s.threads()).find(x => x.kind === 'manager');
  await steer(mgr.id, 'PURPOSE');
  await status(mgr.id, 'done');
  await s.stop();
  const db2 = JSON.parse(fs.readFileSync(saved, 'utf8'));
  const old = db2.threads.find(x => x.kind === 'task');
  delete old.purpose; delete old.usedAt;
  fs.writeFileSync(saved, JSON.stringify(db2));
  await s.restart();
  const loaded = (await s.threads()).find(x => x.id === old.id);
  assert.strictEqual(loaded.title, 'Tests'); assert.strictEqual(loaded.purpose, undefined);
  assert((await api('GET', `threads/${old.id}/messages`)).body.some(m => m.text === 'write t1.txt'));
  assert((await s.page()).includes("t.kind === 'task'"));
  await steer(mgr.id, 'PURPOSE again');
  await status(mgr.id, 'done');
  const tasks = (await s.threads()).filter(x => x.kind === 'task');
  assert.strictEqual(tasks.length, 2);
  assert.strictEqual(tasks.find(x => x.id !== old.id).purpose, ' tests '.trim());
  assert.strictEqual((await s.threads()).find(x => x.id === old.id).status, 'done');
  await steer(old.id, 'write later.txt');
  await status(old.id, 'done');
  ok('old task threads without a purpose still load and work, and are not reused');
});
