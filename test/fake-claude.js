#!/usr/bin/env node
// Stand-in for the Claude CLI: same stream-json shape, no network.
const fs = require('fs');
const a = process.argv.slice(2);
const arg = n => a.includes(n) ? a[a.indexOf(n) + 1] : null;
if (a[0] === 'auth') { console.log('{"loggedIn":true}'); process.exit(0); }
const session_id = arg('--resume') || 'sess-' + process.pid;
const out = o => console.log(JSON.stringify({ session_id, ...o }));
const say = c => out({ type: 'assistant', parent_tool_use_id: null, message: { model: 'fake', content: [c] } });
const finish = (o = {}) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, ...o });
let started = false, onSteer = () => {};
require('readline').createInterface({ input: process.stdin }).on('line', l => {
  const input = JSON.parse(l).message.content[0].text;
  fs.appendFileSync('calls.log', JSON.stringify({ args: a, input, steer: started }) + '\n');
  if (started) return onSteer(input);
  started = true;
  run(input);
});

function run(input) {
if (arg('--json-schema')) {
  const task = (title, prompt, dependsOn) => ({ title, prompt, dependsOn });
  let r;
  const floor = (arg('--append-system-prompt') || '').includes('You are the Floor Manager');
  if (floor) {
    r = input.includes('Part of your setup failed') ? { summary: 'Fixed', done: false, newTriggers: [],
      newRooms: [{ name: 'Broken', instructions: '', folder: '/nope/nope' }], tasks: [{ room: 0, ...task('Start', 'build it', []) }] }
      : input.includes('SETUP') ? { summary: 'Floor set up', done: false,
      newRooms: [{ name: 'Build', instructions: 'Builds.', folder: '' }, { name: 'Publish', instructions: 'Publishes.', folder: 'room:0' }, { name: 'Broken', instructions: '', folder: '/nope/nope' }],
      newTriggers: [{ room: 1, start: 'after', afterRoom: 0, time: '', days: '', minutes: 0, goal: 'publish it' }, { room: 0, start: 'after', afterRoom: 1, time: '', days: '', minutes: 0, goal: 'loop' }],
      tasks: [{ room: 0, ...task('Start', 'build it', []) }] }
      : input.includes('Task reports') ? { summary: 'Floor done', done: true, tasks: [] }
      : { summary: 'Floor plan', done: false, tasks: [
        { room: 0, ...task('First', input.includes('LONG') ? 'LONG' : 'first', []) },
        { room: 1, ...task('Second', 'second', [0]) }, { room: 9, ...task('Nowhere', 'x', []) }] };
  } else if (input.includes('Goal from the user')) {
    r = input.includes('LONG')
      ? { summary: 'Long plan', done: false, tasks: [task('Sleep', 'SLEEP', []), task('After', 'write after.txt', [0])] }
      : { summary: 'Plan ready', done: false, tasks: [task('A', 'write a.txt', []), task('Bad', 'FAIL', []), task('C', 'write c.txt', [0]), task('D', 'write d.txt', [1])] };
  } else {
    r = input.includes('New instructions')
      ? { summary: 'New plan', done: false, tasks: [task('Redirected', 'write redirected.txt', [])] }
      : input.includes('— failed')
      ? { summary: 'One task failed, retrying', done: false, tasks: [task('Retry', 'write retry.txt', [])] }
      : { summary: 'All done', done: true, tasks: [] };
  }
  finish({ structured_output: r });
} else if (input.includes('SLEEP')) {
  say({ type: 'text', text: 'sleeping' });
  const t = setTimeout(finish, 60000);
  onSteer = s => { clearTimeout(t); say({ type: 'text', text: 'steered: ' + s }); finish(); };
} else if (input.includes('LINGER')) {
  finish();
  setTimeout(() => {}, 1500); // finished, but not exited yet
} else if (input.includes('FAIL')) {
  finish({ is_error: true, result: 'boom' });
} else {
  const m = input.match(/write (\S+)/);
  setTimeout(() => {
    if (m) { say({ type: 'tool_use', name: 'Write', input: { file_path: m[1] } }); fs.writeFileSync(m[1], 'x'); }
    say({ type: 'text', text: '**Hello** `code` <img src=x onerror=alert(1)>' });
    finish();
  }, 300);
}
}
