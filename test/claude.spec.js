// claude.js: one turn with the stand-in CLI; the server's Full access switch never reaches an agent
const assert = require('assert');
const path = require('path');
const { ok, tempHome, readLog, spec } = require('./helpers');

spec('claude.spec', async () => {
  process.env.CLAUDE_BIN = path.join(__dirname, 'fake-claude.js');
  process.env.KIROOM_ALLOW_FULL_ACCESS = '1';
  const { runTurn } = require('../claude');
  const cwd = tempHome(), said = [];
  const run = (env, prompt) => runTurn({ cwd, prompt, mode: 'auto', system: 'be brief', env, onSession: () => {}, onMessage: m => said.push(m) }).done;

  const res = await run({ KIROOM_TOKEN: 'k' }, 'write one.txt');
  assert(res.ok && res.cost === 0.01 && said.some(m => m.role === 'tool' && m.text === 'one.txt'));
  const [withKey] = readLog(path.join(cwd, 'calls.log'));
  assert.strictEqual(withKey.allowFull, null);
  assert.strictEqual(withKey.token, true);
  assert.strictEqual(withKey.args[withKey.args.indexOf('--append-system-prompt') + 1], 'be brief');
  await run({}, 'hello');
  assert.strictEqual(readLog(path.join(cwd, 'calls.log'))[1].token, false);
  assert.strictEqual(process.env.KIROOM_ALLOW_FULL_ACCESS, '1'); // stripped from the agent's copy only
  ok('a turn runs with the env it is given, never with KIROOM_ALLOW_FULL_ACCESS');
});
