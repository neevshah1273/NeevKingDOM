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
// DENY in a prompt makes the room's permissions refuse some tools, as the real CLI reports it
const denials = input => input.includes('DENY') ? { permission_denials: ['Bash', 'WebFetch', 'Bash'].map(tool_name => ({ tool_name, tool_input: {} })) } : {};
let started = false, onSteer = () => {};
require('readline').createInterface({ input: process.stdin }).on('line', l => {
  const input = JSON.parse(l).message.content[0].text;
  // allowFull: whether the server's Full access switch leaked into this agent's environment
  // token: whether this turn was given a key for the agent route
  fs.appendFileSync('calls.log', JSON.stringify({ args: a, input, steer: started, allowFull: process.env.KIROOM_ALLOW_FULL_ACCESS || null, token: !!process.env.KIROOM_TOKEN }) + '\n');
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
      : input.includes('FULLROOM') ? { summary: 'Tried full access', done: true, newTriggers: [], tasks: [],
      newRooms: [{ name: 'Wide', instructions: '', folder: '', mode: 'bypassPermissions' }, { name: 'Plain', instructions: '', folder: '' }] }
      : input.includes('SETUP') ? { summary: 'Floor set up', done: false,
      newRooms: [{ name: 'Build', instructions: 'Builds.', folder: '' }, { name: 'Publish', instructions: 'Publishes.', folder: 'room:0' }, { name: 'Broken', instructions: '', folder: '/nope/nope' }],
      newTriggers: [{ room: 1, start: 'after', afterRoom: 0, time: '', days: '', minutes: 0, goal: 'publish it' }, { room: 0, start: 'after', afterRoom: 1, time: '', days: '', minutes: 0, goal: 'loop' }],
      tasks: [{ room: 0, ...task('Start', 'build it', []) }] }
      : input.includes('Task reports') ? { summary: 'Floor done', done: true, tasks: [] }
      : { summary: 'Floor plan', done: false, tasks: [
        { room: 0, ...task('First', input.includes('LONG') ? 'LONG' : 'first', []) },
        { room: 1, ...task('Second', 'second', [0]) }, { room: 9, ...task('Nowhere', 'x', []) }] };
  } else if (input.includes('Goal from the user')) {
    // Purposes (see engine.js): PURPOSE sends one task to 'Tests' (any case); SAMEROUND sends two
    // napping tasks to 'Tests' and one to 'Docs'; ELEVEN uses 8 new purposes, then 3 more next round (11 in all)
    const pt = (purpose, title, prompt, dependsOn = []) => ({ ...task(title, prompt, dependsOn), purpose });
    r = input.includes('PURPOSE')
      ? { summary: 'Tests', done: false, tasks: [pt(input.includes('again') ? ' tests ' : 'Tests', 'Write tests', input.includes('again') ? 'write t2.txt' : 'write t1.txt')] }
      : input.includes('SAMEROUND')
      ? { summary: 'Same round', done: false, tasks: [pt('Tests', 'Nap one', 'NAP s1'), pt('tests', 'Nap two', 'NAP s2'), pt('Docs', 'Nap docs', 'NAP s3')] }
      : input.includes('ELEVEN')
      ? { summary: 'Eight purposes', done: false, tasks: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'].map(p => pt(p, `ELEVEN ${p}`, 'write eleven.txt')) }
      : input.includes('MANYTHREADS')
      ? { summary: 'Some threads', done: false, tasks: [task('MoreThreads', 'write many.txt', [])],
        newThreads: [1, 2, 3, 4, 5, 6].map(i => ({ title: `Many ${i}`, message: '', start: false })) }
      : input.includes('THREADS')
      ? { summary: 'Threads made', done: false, tasks: [], newThreads: [
        { title: 'Standing One', message: 'write standing.txt', start: true }, { title: 'Standing Two', message: 'later', start: false },
        { title: ' ', message: 'x', start: false }] }
      : input.includes('LONG')
      ? { summary: 'Long plan', done: false, tasks: [task('Sleep', 'SLEEP', []), task('After', 'write after.txt', [0])] }
      : { summary: 'Plan ready', done: false, tasks: [task('A', 'write a.txt', []), task('Bad', 'FAIL', []), task('C', 'write c.txt', [0]), task('D', 'write d.txt', [1])] };
  } else {
    r = input.includes('ELEVEN')
      ? { summary: 'Three more purposes', done: false, tasks: [['Xray', 'More x'], ['Alpha extra', 'More alpha'], ['Yankee', 'More y']].map(([purpose, title]) => ({ ...task(title, 'write extra.txt', []), purpose })) }
      : input.includes('New instructions')
      ? { summary: 'New plan', done: false, tasks: [task('Redirected', 'write redirected.txt', [])] }
      : input.includes('MoreThreads')
      ? { summary: 'More threads', done: true, tasks: [], newThreads: [7, 8, 9, 10, 11, 12].map(i => ({ title: `Many ${i}`, message: '', start: false })) }
      : input.includes('— failed')
      ? { summary: 'One task failed, retrying', done: false, tasks: [task('Retry', 'write retry.txt', [])] }
      : { summary: 'All done', done: true, tasks: [] };
  }
  // Room Manager tasks without a purpose of their own use their title
  if (!floor) r.tasks = r.tasks.map(t => ({ purpose: t.title, ...t }));
  finish({ structured_output: r });
} else if (input.includes('AGENT')) {
  // Hands the test this turn's channel to the app, then waits like SLEEP
  fs.writeFileSync('agent.json', JSON.stringify({ url: process.env.KIROOM_URL, token: process.env.KIROOM_TOKEN }));
  say({ type: 'text', text: 'agent ready' });
  const t = setTimeout(finish, 60000);
  // LINGER: finished, but not exited yet, so a message sent now starts another turn of the same run
  onSteer = s => { clearTimeout(t); finish(); if (s.includes('LINGER')) setTimeout(() => {}, 1500); };
} else if (input.includes('TRYSPAWN')) {
  // Tries the agent route with whatever key this turn has (none, for a thread an agent made)
  const tried = o => { fs.writeFileSync('tryspawn.json', JSON.stringify(o)); finish(); };
  const token = process.env.KIROOM_TOKEN;
  require('http').request({ host: '127.0.0.1', port: process.env.PORT, method: 'POST', path: '/api/agent/threads',
    headers: { 'Content-Type': 'application/json', ...(token && { 'X-Kiroom-Token': token }) } }, res => { res.resume(); tried({ status: res.statusCode }); })
    .on('error', e => tried({ error: e.message })).end(JSON.stringify({ title: 'Grandchild', message: 'x' }));
} else if (input.includes('NAP')) {
  // Logs when it starts and ends, so the test can count how many ran at once
  const log = phase => fs.appendFileSync('nap.log', JSON.stringify({ input, phase, at: Date.now() }) + '\n');
  log('start');
  setTimeout(() => { log('end'); finish(); }, 1200);
} else if (input.includes('SLEEP')) {
  say({ type: 'text', text: 'sleeping' });
  const t = setTimeout(finish, 60000);
  onSteer = s => { clearTimeout(t); say({ type: 'text', text: 'steered: ' + s }); finish(); };
} else if (input.includes('LINGER')) {
  finish();
  setTimeout(() => {}, 1500); // finished, but not exited yet
} else if (input.includes('FAIL')) {
  finish({ is_error: true, result: 'boom', ...denials(input) });
} else {
  const m = input.match(/write (\S+)/);
  setTimeout(() => {
    if (m) { say({ type: 'tool_use', name: 'Write', input: { file_path: m[1] } }); fs.writeFileSync(m[1], 'x'); }
    say({ type: 'text', text: '**Hello** `code` <img src=x onerror=alert(1)>' });
    finish(denials(input));
  }, 300);
}
}
