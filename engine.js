// Runs threads and managers. A manager loops: plan -> run jobs -> review -> repeat.
// A Room Manager's jobs are agents; a Floor Manager's jobs are goals for Room Managers.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { runTurn } = require('./claude');

const MAX_TASKS = 8;   // per round
const MAX_ROUNDS = 3;
const ROOMS_AT_ONCE = 2;  // per Floor Manager

function replySchema(extra = {}) {
  const properties = {
    ...extra,
    title: { type: 'string' },
    prompt: { type: 'string' },
    dependsOn: { type: 'array', items: { type: 'integer' } },
  };
  const tasks = { type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
  return {
    type: 'object',
    properties: { summary: { type: 'string' }, done: { type: 'boolean' }, tasks },
    required: ['summary', 'done', 'tasks'],
    additionalProperties: false,
  };
}

const RULES = `- Use as few tasks as the goal needs, at most ${MAX_TASKS}.
- Never plan anything the goal did not ask for, especially publishing, deleting or sending things.
Reply fields: summary (short, for the user), done (true when no more work is needed), tasks (empty when done).`;

const ROOM_MANAGER = `You are the Room Manager. You never do the work yourself: you split a goal into small tasks, and separate agents carry them out in this folder. You can read files to plan and to check results.
Rules for tasks:
- Each agent sees only its own prompt, so make every prompt self-contained: context, exact files, and what done looks like.
- dependsOn lists the zero-based positions of EARLIER tasks in the same list that must finish first. Tasks that touch the same files must depend on each other, because independent tasks can run at the same time.
${RULES}`;

const FLOOR_MANAGER = `You are the Floor Manager. You are in charge of the Room Managers on your floor. You never do the work yourself: you split a goal into one assignment per room that is needed, and each Room Manager plans and runs its own agents. You can read files in every room's folder to plan and to check results.
Rules for tasks (your assignments):
- room is the number of the room, from the list you are given. Pick rooms whose purpose fits, and leave out rooms the goal does not need.
- prompt is the goal for that Room Manager. State the outcome and constraints and let it plan the steps. It sees only this prompt, so include full folder paths for anything it needs from another room.
- dependsOn lists the zero-based positions of EARLIER assignments in the same list that must finish first.
${RULES}`;

module.exports = function createEngine(store, broadcast, floorsDir) {
  const { state } = store;
  const running = new Map();   // threadId -> current run, from runTurn
  const inbox = new Map();     // threadId -> messages that arrived too late for the current turn
  const missions = new Map();  // manager threadId -> { cancelled, notes, children }

  const thread = id => state.threads.find(t => t.id === id);
  const roomOf = t => state.rooms.find(r => r.id === t.roomId);
  const managerOf = room => state.threads.find(t => t.kind === 'manager' && t.roomId === room.id);
  const isBusy = id => inbox.has(id) || missions.has(id);

  function changed() { store.save(); broadcast({ type: 'state' }); }
  function post(t, msg) {
    if (!thread(t.id)) return; // deleted while running
    const m = { id: randomUUID(), at: Date.now(), ...msg };
    store.append(t.id, m);
    broadcast({ type: 'message', threadId: t.id, message: m });
  }
  function setStatus(t, status) { t.status = status; t.updatedAt = Date.now(); changed(); }

  function newThread(room, props) {
    const t = {
      id: randomUUID(), roomId: room ? room.id : null, kind: 'chat', title: 'New thread',
      status: 'idle', sessionId: null, cost: 0, createdAt: Date.now(), updatedAt: Date.now(), ...props,
    };
    state.threads.push(t);
    changed();
    return t;
  }

  // Floor Managers belong to no room, so they work from an empty folder of their own.
  function placeOf(t) {
    if (t.kind !== 'floor') return roomOf(t);
    const folder = path.join(floorsDir, t.floorId);
    fs.mkdirSync(folder, { recursive: true });
    return { folder, mode: 'auto' };
  }

  async function turn(t, prompt, extra = {}) {
    const room = placeOf(t);
    let run;
    try {
      run = runTurn({
        cwd: room.folder, prompt, mode: room.mode, model: room.model, sessionId: t.sessionId,
        system: room.instructions || undefined,
        onSession: id => { if (t.sessionId !== id) { t.sessionId = id; store.save(); } },
        onMessage: m => post(t, m),
        ...extra,
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (run.child) running.set(t.id, run);
    const res = await run.done;
    running.delete(t.id);
    t.cost += res.cost || 0;
    if (run.child && run.child.stoppedByUser) return { ...res, ok: false, stopped: true, error: 'Stopped.' };
    if (res.denied && res.denied.length) {
      post(t, { role: 'system', text: `Blocked by this room's permissions: ${[...new Set(res.denied)].join(', ')}` });
    }
    return res;
  }

  async function runThread(t, prompt) {
    post(t, { role: 'user', text: prompt });
    const late = [], texts = [];
    inbox.set(t.id, late);
    let res, next = prompt;
    do {
      const pending = turn(t, next);
      setStatus(t, 'running');
      res = await pending;
      if (res.text) texts.push(res.text);
      next = late.splice(0).join('\n\n');
    } while (next && !res.stopped);
    inbox.delete(t.id);
    res = { ...res, text: texts.join('\n\n') };
    if (!res.ok) post(t, { role: res.stopped ? 'system' : 'error', text: res.error });
    setStatus(t, res.ok ? 'done' : res.stopped ? 'stopped' : 'failed');
    return res;
  }

  // One round of work. Each job is { deps, gone(), ready(), start(), onSkip(stopped) } and
  // ends up with a state and result. A job whose dependency failed is skipped.
  async function runJobs(mission, jobs, limit) {
    const active = new Set();
    for (;;) {
      for (const j of jobs.filter(x => x.state === 'queued')) {
        const deps = j.deps.map(d => jobs[d].state);
        const gone = j.gone(), replan = mission.notes.length > 0;
        if (mission.cancelled || gone || replan || deps.some(s => s === 'failed' || s === 'skipped')) {
          j.state = 'skipped';
          j.result = gone ? 'Deleted by the user.' : replan ? 'Not started, because the user sent new instructions.' : 'Not run.';
          j.onSkip(mission.cancelled);
        } else if (active.size < limit && deps.every(s => s === 'done') && j.ready()) {
          j.state = 'running';
          mission.children.add(j.threadId);
          const p = j.start().then(res => {
            j.state = res.ok ? 'done' : 'failed';
            j.result = (res.ok ? res.text : res.error) || '';
            if (j.onEnd) j.onEnd(res);
            mission.children.delete(j.threadId);
            active.delete(p);
          });
          active.add(p);
        }
      }
      const waiting = jobs.some(j => j.state === 'queued');
      if (!active.size && !waiting) return;
      // The timer covers changes no job reports: a busy room freeing up, Stop, or new instructions
      await Promise.race([...active, ...(waiting ? [new Promise(r => setTimeout(r, 500))] : [])]);
    }
  }

  const depsOf = (p, i) => (p.dependsOn || []).filter(d => Number.isInteger(d) && d >= 0 && d < i);

  const roomRole = {
    schema: replySchema(),
    brief(mgr) {
      const { instructions } = roomOf(mgr);
      return { system: [ROOM_MANAGER, instructions && `Room instructions:\n${instructions}`].filter(Boolean).join('\n\n') };
    },
    async run(mgr, mission, planned) {
      const room = roomOf(mgr);
      const jobs = planned.map((p, i) => {
        const t = newThread(room, { kind: 'task', parentId: mgr.id, title: p.title.slice(0, 120), status: 'queued' });
        return {
          title: t.title, threadId: t.id, deps: depsOf(p, i), state: 'queued', result: '',
          gone: () => !thread(t.id),
          ready: () => true,
          start: () => runThread(t, [p.prompt, ...(t.notes || [])].join('\n\n')),
          onSkip: stopped => setStatus(t, stopped ? 'stopped' : 'skipped'),
        };
      });
      post(mgr, { role: 'tasks', threadIds: jobs.map(j => j.threadId), text: `Assigned ${jobs.length} task(s)` });
      await runJobs(mission, jobs, room.parallel);
      return jobs;
    },
  };

  const floorRole = {
    schema: replySchema({ room: { type: 'integer' } }),
    brief(mgr) {
      const rooms = state.rooms.filter(r => r.floorId === mgr.floorId);
      if (!rooms.length) throw new Error('This floor has no rooms yet. Add a room first.');
      const list = rooms.map((r, i) => `[${i}] ${r.name}\n    folder: ${r.folder}${r.instructions ? `\n    instructions: ${r.instructions.slice(0, 1000)}` : ''}`);
      return { system: FLOOR_MANAGER, rooms, addDirs: rooms.map(r => r.folder), intro: `Rooms on this floor:\n${list.join('\n')}\n\n` };
    },
    async run(mgr, mission, planned, rooms) {
      const jobs = planned.map((p, i) => {
        const room = rooms[p.room];
        const boss = room && managerOf(room);
        const a = { id: randomUUID(), roomId: room && room.id, title: p.title.slice(0, 120), status: 'queued' };
        const set = status => { a.status = status; changed(); };
        mgr.assignments = [...(mgr.assignments || []), a];
        return {
          title: `${room ? room.name : 'Unknown room'}: ${a.title}`, id: a.id, threadId: boss && boss.id,
          deps: depsOf(p, i), state: 'queued', result: '',
          gone: () => !boss || !thread(boss.id),
          ready: () => !isBusy(boss.id), // you may be using that room yourself
          start: () => { set('running'); return runMission(boss, p.prompt, 'Floor Manager'); },
          onEnd: res => set(res.ok ? 'done' : res.stopped ? 'stopped' : 'failed'),
          onSkip: stopped => set(stopped ? 'stopped' : 'skipped'),
        };
      });
      changed();
      post(mgr, { role: 'assignments', ids: jobs.map(j => j.id), text: `Assigned work to ${jobs.length} room(s)` });
      await runJobs(mission, jobs, ROOMS_AT_ONCE);
      return jobs;
    },
  };

  async function managerTurn(mgr, role, prompt) {
    const { system, addDirs, rooms, intro = '' } = role.brief(mgr);
    const res = await turn(mgr, intro + prompt, { schema: role.schema, tools: 'Read,Glob,Grep', system, addDirs });
    if (!res.ok) return res;
    const reply = res.structured;
    if (!reply || !Array.isArray(reply.tasks)) return { ok: false, error: 'The manager did not return a plan.' };
    post(mgr, { role: 'assistant', text: reply.summary });
    return { ok: true, reply, rooms };
  }

  async function runMission(mgr, goal, from) {
    const role = mgr.kind === 'floor' ? floorRole : roomRole;
    const mission = { cancelled: false, notes: [], children: new Set() };
    const takeNotes = () => mission.notes.length
      ? `\n\nNew instructions from the user. They override the goal and earlier plan where they conflict:\n${mission.notes.splice(0).join('\n')}` : '';
    missions.set(mgr.id, mission);
    post(mgr, { role: 'user', text: goal, from });
    setStatus(mgr, 'running');
    let final = 'failed', summary = '', error = 'The manager did not finish the goal.';
    try {
      let res = await managerTurn(mgr, role, `Goal from the user:\n${goal}\n\nPlan the tasks. If it needs no work, set done to true and answer in summary.`);
      for (let round = 1; ; round++) {
        if (mission.cancelled) { final = 'stopped'; break; }
        if (!res.ok) { error = res.error; post(mgr, { role: 'error', text: error }); break; }
        summary = res.reply.summary;
        let notes = takeNotes();
        if (notes) {
          round = 0; // new direction, fresh set of rounds
          res = await managerTurn(mgr, role, `Your last reply was not acted on.${notes}\n\nReply again with every task still needed.`);
          continue;
        }
        if (res.reply.done || !res.reply.tasks.length) { final = res.reply.done ? 'done' : 'failed'; break; }
        if (round > MAX_ROUNDS) {
          error = `Stopped after ${MAX_ROUNDS} rounds with work left. ${summary}`;
          post(mgr, { role: 'error', text: `Stopped after ${MAX_ROUNDS} rounds with work left. Send a message to continue.` });
          break;
        }
        const jobs = await role.run(mgr, mission, res.reply.tasks.slice(0, MAX_TASKS), res.rooms);
        if (mission.cancelled) { final = 'stopped'; break; }
        const report = jobs.map((j, i) => `[${i}] ${j.title} — ${j.state}\n${j.result.slice(0, 3000)}`).join('\n\n');
        notes = takeNotes();
        if (notes) round = 0;
        res = await managerTurn(mgr, role, `Task reports:\n\n${report}${notes}\n\nCheck the real files against the goal rather than trusting the reports. If the goal is met, set done to true. Otherwise return only the tasks still needed.`);
      }
      if (final === 'stopped') post(mgr, { role: 'system', text: 'Stopped.' });
    } catch (err) {
      error = err.message;
      post(mgr, { role: 'error', text: error });
    } finally {
      missions.delete(mgr.id);
      setStatus(mgr, final);
    }
    if (final === 'done' && api.onFinished) api.onFinished(mgr, summary);
    return { ok: final === 'done', stopped: final === 'stopped', text: summary, error: final === 'stopped' ? 'Stopped by the user.' : error };
  }

  function kill(id) {
    const run = running.get(id);
    if (!run) return;
    const { child } = run;
    child.stoppedByUser = true;
    const signal = s => { try { process.kill(-child.pid, s); } catch { /* already gone */ } };
    signal('SIGTERM');
    setTimeout(() => { if (running.get(id) === run) signal('SIGKILL'); }, 4000).unref();
  }

  function stop(id) {
    const mission = missions.get(id);
    if (mission) {
      mission.cancelled = true;
      mission.children.forEach(stop); // a Floor Manager stops its rooms, and they stop their agents
    }
    kill(id);
  }

  function steer(t, text) {
    if (t.status === 'queued') {
      t.notes = [...(t.notes || []), text];
      store.save();
      post(t, { role: 'system', text: `Added to this task before it starts: ${text}` });
      return;
    }
    post(t, { role: 'user', text });
    const mission = missions.get(t.id);
    if (mission) {
      mission.notes.push(text);
      if (mission.children.size) {
        post(t, { role: 'system', text: 'Waiting work is on hold. The manager will re-plan when the running work finishes. To redirect something already running, open it and message it.' });
      }
      return;
    }
    const run = running.get(t.id);
    if (!run || !run.steer(text)) inbox.get(t.id).push(text);
  }

  // Starts a thread, or steers it if it is already working.
  function send(t, text, from) {
    if (isBusy(t.id) || t.status === 'queued') return steer(t, text);
    (['manager', 'floor'].includes(t.kind) ? runMission : runThread)(t, text, from)
      .catch(err => { console.error(err); setStatus(t, 'failed'); });
  }

  const newFloorManager = floor => newThread(null, { kind: 'floor', floorId: floor.id, title: 'Floor Manager' });
  for (const f of state.floors) if (!state.threads.some(t => t.kind === 'floor' && t.floorId === f.id)) newFloorManager(f);

  // Anything marked active in the saved file was cut off by the last shutdown.
  for (const x of state.threads.flatMap(t => [t, ...(t.assignments || [])])) if (['running', 'queued'].includes(x.status)) x.status = 'stopped';
  store.save();

  const api = {
    newThread, newFloorManager, send, stop, isBusy, changed,
    stopAll() { [...missions.keys(), ...running.keys()].forEach(stop); },
    killNow() { for (const { child } of running.values()) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } } },
  };
  return api;
};
