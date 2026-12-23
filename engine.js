// Runs threads and managers. A manager loops: plan -> run jobs -> review -> repeat.
// A Room Manager's jobs are agents; a Floor Manager's jobs are goals for Room Managers.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { runTurn } = require('./claude');

const MAX_TASKS = 8;   // per round
const MAX_ROUNDS = 3;
const ROOMS_AT_ONCE = 2;  // per Floor Manager
const MAX_NEW_ROOMS = 5;  // per reply
const MAX_NEW_THREADS = 8;  // per Room Manager goal, across all its replies
const SPAWNED_AT_ONCE = 4;  // threads made by agents or managers, running at once across the app
const MAX_PURPOSES = 9;  // task threads per room, one per purpose, reused by later tasks

function replySchema(extra = {}, top = {}) {
  const properties = {
    ...extra,
    title: { type: 'string' },
    prompt: { type: 'string' },
    dependsOn: { type: 'array', items: { type: 'integer' } },
  };
  const tasks = { type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
  return {
    type: 'object',
    properties: { summary: { type: 'string' }, done: { type: 'boolean' }, ...top, tasks },
    required: ['summary', 'done', ...Object.keys(top), 'tasks'],
    additionalProperties: false,
  };
}

const list = properties => ({ type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });
const FLOOR_SETUP = {
  newRooms: list({ name: { type: 'string' }, instructions: { type: 'string' }, folder: { type: 'string' } }),
  newTriggers: list({
    room: { type: 'integer' }, start: { type: 'string', enum: ['after', 'daily', 'every'] }, afterRoom: { type: 'integer' },
    time: { type: 'string' }, days: { type: 'string' }, minutes: { type: 'integer' }, goal: { type: 'string' },
  }),
};

const RULES = `- Use as few tasks as the goal needs, at most ${MAX_TASKS}.
- Never plan anything the goal did not ask for, especially publishing, deleting or sending things.
Reply fields: summary (short, for the user), done, tasks. There are three ways to reply:
- Work left: done false, with tasks.
- Goal met: done true, no tasks. Anything waiting for you to succeed, such as publishing, starts right away.
- Goal failed: done false, no tasks. Use this when the goal cannot be met, or when it was to check something and the check did not pass, even though the checking itself is complete. Anything waiting for you to succeed then stays off. Say what is wrong in summary.`;

// Every project keeps its tests in step with its code; given to Room Managers and to every agent.
const SPEC_FILES = 'the matching spec file (one <module>.spec.js per module in test/, or the project\'s own test convention if it has one)';
const SPEC_RULE = `When your work adds or changes code, also add or update ${SPEC_FILES}. The work isn't done until the project's tests pass.`;

const ROOM_MANAGER = `You are the Room Manager. You never do the work yourself: you split a goal into small tasks, and separate agents carry them out in this folder. You can read files to plan and to check results.
Rules for tasks:
- Each agent sees only its own prompt and its purpose thread's earlier work, so make every prompt self-contained: context, exact files, and what done looks like.
- dependsOn lists the zero-based positions of EARLIER tasks in the same list that must finish first. Tasks that touch the same files must depend on each other, because independent tasks can run at the same time.
- purpose: a short label for the kind of work, such as UI, Server, Tests or Docs. Tasks with the same purpose go to the same agent thread in this room, which keeps its conversation and history from earlier tasks, and run one after another. Reuse an existing purpose (listed below) whenever the work fits it. Keep purposes few and broad: a room has at most ${MAX_PURPOSES}, and work for a new purpose beyond that goes to the closest existing one.
- When a task adds or changes code, its prompt must say to also add or update ${SPEC_FILES}, and that the task isn't done until the project's tests pass.
You can also create standing threads in this room: named conversations the user keeps coming back to. The app saves them; never try to write its files yourself.
Rules for newThreads:
- Create them only when the user asks for threads (for example "a thread for bug reports"). Work to be done now and checked by you belongs in tasks. Otherwise leave it empty.
- title: a short name. message: the thread's first message, self-contained. start: true runs it now with that message; false leaves it waiting for the user.
- At most ${MAX_NEW_THREADS} for one goal, across all your replies. They are created once, in this room, from the reply that lists them, so never list them again.
- When the user only wants threads, return them with done true and no tasks.
${RULES}
${SPEC_RULE}`;

const AGENT_NOTE = `To create a thread in this room, only when the user asks for one, run: curl -s -X POST "$KIROOM_URL/api/agent/threads" -H "X-Kiroom-Token: $KIROOM_TOKEN" -H "Content-Type: application/json" -d '{"title":"Short name","message":"Its first message","start":true}'. start false leaves it waiting for the user. Never write NeevKingDOM's data/ folder yourself.`;

const FLOOR_MANAGER = `You are the Floor Manager. You are in charge of the Room Managers on your floor. You never do the work yourself: you split a goal into one assignment per room that is needed, and each Room Manager plans and runs its own agents. You can read files in every room's folder to plan and to check results.
Rules for tasks (your assignments):
- room is the number of the room, from the list you are given or one you are creating. Pick rooms whose purpose fits, and leave out rooms the goal does not need.
- prompt is the goal for that Room Manager. State the outcome and constraints and let it plan the steps. It sees only this prompt, so include full folder paths for anything it needs from another room.
- dependsOn lists the zero-based positions of EARLIER assignments in the same list that must finish first.
You also set up the floor. Never tell the user to add rooms or triggers: do it yourself in the same reply.
Rules for newRooms:
- Create a room when no existing room fits the goal, or when the user asks for rooms. Otherwise leave it empty. Prefer 2 to 4 rooms with clearly different jobs, never more than ${MAX_NEW_ROOMS}.
- The list you are given says which number your first new room gets; the next ones count up from it. They can be used in tasks and newTriggers straight away.
- name: one to three plain words. instructions: the room's lasting purpose and rules, which every agent in it follows.
- folder: "" for a new empty folder; "room:N" to share the folder of room number N, which must be an existing room or an earlier one in newRooms (rooms that work on the same project must share it); or a full path, only if the user or this prompt gave you that path.
Rules for newTriggers (they start a room automatically from now on):
- Create one only when the user wants something to happen automatically, such as "when", "whenever", "every day" or "if we add".
- start "after": runs room when afterRoom succeeds. start "daily": time as HH:MM, days as all, weekdays, weekends, or 0 (Sunday) to 6. start "every": minutes, at least 15. Fill unused fields with "", 0 or -1.
- goal: what that Room Manager should do each time. If it depends on a condition, say to check it first and finish without work if it is not met.
- Do not also assign a task to a room that a trigger will start as a result of this plan.
When the user only wants the floor set up, return the rooms and triggers with done true and no tasks. In summary, say which rooms and triggers you made and why.
${RULES}`;

module.exports = function createEngine(store, broadcast, floorsDir) {
  const { state } = store;
  const running = new Map();   // threadId -> current run, from runTurn
  const inbox = new Map();     // threadId -> messages that arrived too late for the current turn
  const missions = new Map();  // manager threadId -> { cancelled, notes, children }
  const grants = new Map();    // one-off token -> { thread, run }, while that agent's turn runs
  const spawnedRunning = new Set(); // ids of threads made by an agent or manager that are running now
  const waitlist = [];         // { id, text } for those threads, waiting for a free slot, in order

  const thread = id => state.threads.find(t => t.id === id);
  const roomOf = t => state.rooms.find(r => r.id === t.roomId);
  const managerOf = room => state.threads.find(t => t.kind === 'manager' && t.roomId === room.id);
  const isBusy = id => inbox.has(id) || missions.has(id);
  // Full access saved earlier runs as Auto unless the server allows it (see server.js)
  const runMode = mode => (mode === 'bypassPermissions' && !api.allowFullAccess ? 'auto' : mode);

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

  // A thread made by an agent or a manager (createdBy), or under one, never gets a key of its
  // own, so agent-made threads cannot make more threads.
  function isSpawned(t) {
    for (let x = t, depth = 0; x && depth < 20; x = x.parentId && thread(x.parentId), depth++) if (x.createdBy) return true;
    return false;
  }

  // Floor Managers belong to no room, so they work from an empty folder of their own.
  function placeOf(t) {
    if (t.kind !== 'floor') return roomOf(t);
    const folder = path.join(floorsDir, t.floorId);
    fs.mkdirSync(folder, { recursive: true });
    return { folder, mode: 'auto' };
  }

  // Agents in a room get a token, valid for this turn only, that lets them ask the app for
  // threads in their own room (see server.js). Managers, Floor Managers and threads made by an
  // agent or manager get none. Every token of one run shares that run's count of threads made.
  async function turn(t, prompt, extra = {}, own = { created: 0 }) {
    const room = placeOf(t);
    const token = t.kind !== 'floor' && !extra.schema && api.agentUrl && !isSpawned(t) ? randomUUID() : null;
    if (token) grants.set(token, { thread: t, run: own });
    let run, res;
    try {
      run = runTurn({
        cwd: room.folder, prompt, mode: runMode(room.mode), model: room.model, sessionId: t.sessionId,
        system: [room.instructions, token && AGENT_NOTE, SPEC_RULE].filter(Boolean).join('\n\n'),
        env: token ? { KIROOM_URL: api.agentUrl, KIROOM_TOKEN: token } : {},
        onSession: id => { if (t.sessionId !== id) { t.sessionId = id; store.save(); } },
        onMessage: m => post(t, m),
        ...extra,
      });
      if (run.child) running.set(t.id, run);
      res = await run.done;
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      grants.delete(token);
      running.delete(t.id);
    }
    t.cost += res.cost || 0;
    if (run.child && run.child.stoppedByUser) return { ...res, ok: false, stopped: true, error: 'Stopped.' };
    // Kept on the thread too, so 'Needs attention' can see it from state alone (see attention.js)
    if (res.denied && res.denied.length) {
      t.blocked = [...new Set(res.denied)];
      post(t, { role: 'system', text: `Blocked by this room's permissions: ${t.blocked.join(', ')}` });
    } else if (res.ok) delete t.blocked;
    return res;
  }

  async function runThread(t, prompt) {
    delete t.waiting; // set by createThread for a thread left for the user
    const spawned = isSpawned(t);
    if (spawned) spawnedRunning.add(t.id); // taken before any await, so the cap holds
    post(t, { role: 'user', text: prompt });
    const late = [], texts = [], own = { created: 0 }; // own: shared by every turn of this run
    inbox.set(t.id, late);
    let res, next = prompt;
    try {
      do {
        const pending = turn(t, next, {}, own);
        setStatus(t, 'running');
        res = await pending;
        if (res.text) texts.push(res.text);
        next = late.splice(0).join('\n\n');
      } while (next && !res.stopped);
    } finally {
      inbox.delete(t.id);
      if (spawned) { spawnedRunning.delete(t.id); startWaiting(); }
    }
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

  // A room's task threads that have a purpose. Older task threads have none and are not reused.
  const purposeKey = s => (typeof s === 'string' ? s : '').trim().toLowerCase();
  const purposeThreads = room => state.threads.filter(t => t.kind === 'task' && t.roomId === room.id && purposeKey(t.purpose));
  const lastUsed = t => t.usedAt || t.updatedAt || t.createdAt || 0;

  // The thread for a task's purpose: the room's existing one, else a new one titled with the
  // purpose, else (at MAX_PURPOSES) the closest existing one by shared words, or the least
  // recently used.
  function purposeThread(mgr, room, p) {
    // One line: the purpose is listed back in the manager's prompt (see brief)
    const purpose = String(purposeKey(p.purpose) ? p.purpose : p.title || 'Task').replace(/\s+/g, ' ').trim().slice(0, 60);
    const kept = purposeThreads(room);
    const same = kept.find(t => purposeKey(t.purpose) === purposeKey(purpose));
    if (same) return same;
    if (kept.length < MAX_PURPOSES) return newThread(room, { kind: 'task', parentId: mgr.id, title: purpose, purpose, status: 'queued' });
    const words = x => new Set(purposeKey(x).split(/\W+/).filter(Boolean));
    const want = words(purpose);
    const overlap = t => [...new Set([...words(t.purpose), ...words(t.title)])].filter(w => want.has(w)).length;
    const best = Math.max(...kept.map(overlap));
    const to = best > 0 ? kept.find(t => overlap(t) === best) : kept.reduce((a, b) => (lastUsed(b) < lastUsed(a) ? b : a));
    post(mgr, { role: 'system', text: `Room has ${MAX_PURPOSES} purpose threads; sent "${purpose}" to "${to.purpose}".` });
    return to;
  }

  const depsOf = (p, i) => (p.dependsOn || []).filter(d => Number.isInteger(d) && d >= 0 && d < i);

  const roomRole = {
    schema: replySchema({ purpose: { type: 'string' } }, { newThreads: list({ title: { type: 'string' }, message: { type: 'string' }, start: { type: 'boolean' } }) }),
    brief(mgr) {
      const room = roomOf(mgr), { instructions } = room;
      const kept = purposeThreads(room).map(t => `- ${t.purpose} (thread "${t.title}", last used ${new Date(lastUsed(t)).toISOString()})`);
      const purposes = `Purpose threads in this room (${kept.length} of ${MAX_PURPOSES}):\n${kept.join('\n') || '(none yet)'}`;
      return { system: [ROOM_MANAGER, purposes, instructions && `Room instructions:\n${instructions}`].filter(Boolean).join('\n\n') };
    },
    // Creates the standing threads in a reply, always in the manager's own room.
    // A title this manager already used in this room (trimmed, any case) is skipped, so
    // replying again in a later round or mission never makes the same thread twice.
    // At most MAX_NEW_THREADS across every reply of one mission, not just per reply.
    setUp(mgr, reply, _rooms, mission = {}) {
      const room = roomOf(mgr);
      const key = s => s.trim().toLowerCase();
      const had = new Set(state.threads.filter(t => t.roomId === room.id && t.createdBy && t.createdBy.threadId === mgr.id).map(t => key(t.title)));
      const skipped = [];
      let made = 0;
      const asked = reply.newThreads || [], left = MAX_NEW_THREADS - (mission.threadsMade || 0);
      if (asked.length > left) post(mgr, { role: 'error', text: `Left out ${asked.length - left} thread(s): at most ${MAX_NEW_THREADS} are created for one goal.` });
      for (const x of asked.slice(0, left)) {
        // A missing or non-text title is refused, not saved as "undefined"
        const title = x && typeof x.title === 'string' ? x.title : '';
        if (key(title) && had.has(key(title.slice(0, 120)))) { skipped.push(title.trim().slice(0, 60)); continue; }
        try {
          const t = api.createThread(room, { title: title.slice(0, 120), message: x.message, start: x.start === true, createdBy: { threadId: mgr.id, by: 'manager' } });
          had.add(key(t.title));
          made++;
          mission.threadsMade = (mission.threadsMade || 0) + 1;
          post(mgr, { role: 'system', text: `🧵 Created thread ${t.title}${x.start === true ? ' and started it' : ''}` });
        } catch (err) {
          post(mgr, { role: 'error', text: `Could not add thread "${title.slice(0, 60)}": ${err.message}` });
        }
      }
      if (skipped.length) post(mgr, { role: 'system', text: `Skipped ${skipped.map(s => `"${s}"`).join(', ')}: already created by this manager.` });
      return { problems: [], made, skipped: skipped.length };
    },
    // Every task goes to its room's thread for that purpose, so it resumes that thread's session
    // and history. Tasks sharing a thread run one after another (ready() waits while it is busy).
    async run(mgr, mission, planned) {
      const room = roomOf(mgr);
      const jobs = [];
      const sameThread = (t, states) => jobs.some(o => o.threadId === t.id && states.includes(o.state));
      planned.forEach((p, i) => {
        const t = purposeThread(mgr, room, p);
        if (!isBusy(t.id)) setStatus(t, 'queued'); // else the user is talking to it; it waits
        const job = {
          title: p.title.slice(0, 120), threadId: t.id, deps: depsOf(p, i), state: 'queued', result: '',
          gone: () => !thread(t.id),
          ready: () => !isBusy(t.id) && !sameThread(t, ['running']),
          start: () => {
            const notes = t.notes || [];
            delete t.notes;
            t.usedAt = Date.now();
            return runThread(t, [p.prompt, ...notes].join('\n\n'));
          },
          onEnd: () => { if (thread(t.id) && sameThread(t, ['queued'])) setStatus(t, 'queued'); },
          onSkip: stopped => { if (!sameThread(t, ['queued', 'running'])) setStatus(t, stopped ? 'stopped' : 'skipped'); },
        };
        jobs.push(job);
      });
      post(mgr, { role: 'tasks', threadIds: [...new Set(jobs.map(j => j.threadId))], text: `Assigned ${jobs.length} task(s)` });
      await runJobs(mission, jobs, room.parallel);
      return jobs;
    },
  };

  const floorRole = {
    schema: replySchema({ room: { type: 'integer' } }, FLOOR_SETUP),
    brief(mgr) {
      const rooms = state.rooms.filter(r => r.floorId === mgr.floorId);
      const list = rooms.map((r, i) => `[${i}] ${r.name}\n    folder: ${r.folder}${r.instructions ? `\n    instructions: ${r.instructions.slice(0, 1000)}` : ''}`);
      return { system: FLOOR_MANAGER, rooms, addDirs: rooms.map(r => r.folder), intro: `Floor: ${state.floors.find(f => f.id === mgr.floorId).name}
Rooms on this floor:\n${list.join('\n') || '(none yet: create the ones this goal needs)'}
Your first new room, if you create any, is number ${rooms.length}.
Triggers on this floor:\n${api.listTriggers(mgr.floorId).join('\n') || '(none)'}
${api.appNote}\n\n` };
    },
    // Creates the rooms and triggers in a reply. Returns every room, numbered as the manager
    // numbered them, and a list of what could not be created.
    setUp(mgr, reply, existing) {
      const rooms = [...existing], problems = [];
      const attempt = (what, fn) => {
        try { return fn(); } catch (err) { problems.push(`Could not add ${what}: ${err.message}`); return null; }
      };
      for (const r of (reply.newRooms || []).slice(0, MAX_NEW_ROOMS)) {
        rooms.push(attempt(`room "${r.name}"`, () => {
          const shared = /^room:(\d+)$/.exec(r.folder.trim());
          if (shared && !rooms[shared[1]]) throw new Error('the room it shares a folder with does not exist.');
          // mode is not in the reply schema; passed on so server.js refuses one if a reply has it
          const room = api.createRoom({ floorId: mgr.floorId, name: r.name, instructions: r.instructions, folder: shared ? rooms[shared[1]].folder : r.folder, parallel: 2, mode: r.mode });
          post(mgr, { role: 'room', roomId: room.id, text: `Created room ${room.name}: ${room.instructions}` });
          return room;
        }));
      }
      for (const x of reply.newTriggers || []) {
        attempt(`the trigger "${x.goal.slice(0, 60)}"`, () => {
          const target = rooms[x.room], source = rooms[x.afterRoom];
          if (!target || (x.start === 'after' && !source)) throw new Error('its room does not exist.');
          const label = api.createTrigger(managerOf(target), {
            type: x.start, goal: x.goal, time: x.time, days: x.days, minutes: x.minutes, managerId: source && managerOf(source).id,
          });
          post(mgr, { role: 'system', text: `⏰ Added a trigger to ${target.name}: ${label}` });
        });
      }
      return { rooms, problems };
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
        let { rooms } = res, threadsMade = 0;
        if (role.setUp) {
          const made = role.setUp(mgr, res.reply, rooms, mission);
          if (made.problems.length && !mission.retriedSetup) {
            mission.retriedSetup = true;
            res = await managerTurn(mgr, role, `Part of your setup failed, and none of your tasks were started:\n${made.problems.join('\n')}\n\nEverything else in it was created and is in the lists above, with current numbers. Reply again with only the corrected rooms and triggers, and every task still needed. Write the summary for the user as the full, final setup, without mentioning this correction.`);
            continue;
          }
          made.problems.forEach(p => post(mgr, { role: 'error', text: p }));
          rooms = made.rooms;
          threadsMade = (made.made || 0) + (made.skipped || 0); // a duplicate was made before
        }
        // A reply that only creates threads has done its job
        if (res.reply.done || !res.reply.tasks.length) { final = res.reply.done || threadsMade ? 'done' : 'failed'; break; }
        if (round > MAX_ROUNDS) {
          error = `Stopped after ${MAX_ROUNDS} rounds with work left. ${summary}`;
          post(mgr, { role: 'error', text: `Stopped after ${MAX_ROUNDS} rounds with work left. Send a message to continue.` });
          break;
        }
        const jobs = await role.run(mgr, mission, res.reply.tasks.slice(0, MAX_TASKS), rooms);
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

  // Starts threads from the waitlist while slots are free. Stopped or deleted ones are dropped.
  function startWaiting() {
    while (spawnedRunning.size < SPAWNED_AT_ONCE && waitlist.length) {
      const { id, text } = waitlist.shift();
      const t = thread(id);
      if (!t || t.status !== 'queued') continue;
      const notes = t.notes || [];
      delete t.notes;
      run(t, [text, ...notes].join('\n\n'));
    }
  }

  function stop(id) {
    const queued = waitlist.findIndex(w => w.id === id);
    if (queued >= 0) {
      waitlist.splice(queued, 1);
      const t = thread(id);
      if (t) { post(t, { role: 'system', text: 'Stopped before it started.' }); setStatus(t, 'stopped'); }
    }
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
      post(t, { role: 'system', text: `Added to its instructions before it starts: ${text}` });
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

  function run(t, text, from) {
    (['manager', 'floor'].includes(t.kind) ? runMission : runThread)(t, text, from)
      .catch(err => { console.error(err); setStatus(t, 'failed'); });
  }

  // Starts a thread, or steers it if it is already working. A thread made by an agent or
  // manager waits, queued, while SPAWNED_AT_ONCE of those are already running.
  function send(t, text, from) {
    if (isBusy(t.id) || t.status === 'queued') return steer(t, text);
    if (t.kind === 'chat' && isSpawned(t) && spawnedRunning.size >= SPAWNED_AT_ONCE) {
      delete t.waiting;
      waitlist.push({ id: t.id, text });
      post(t, { role: 'system', text: `Waiting to start: at most ${SPAWNED_AT_ONCE} threads made by agents or managers run at once.` });
      setStatus(t, 'queued');
      return;
    }
    run(t, text, from);
  }

  const newFloorManager = floor => newThread(null, { kind: 'floor', floorId: floor.id, title: 'Floor Manager' });
  for (const f of state.floors) if (!state.threads.some(t => t.kind === 'floor' && t.floorId === f.id)) newFloorManager(f);

  // Anything marked active in the saved file was cut off by the last shutdown.
  for (const x of state.threads.flatMap(t => [t, ...(t.assignments || [])])) if (['running', 'queued'].includes(x.status)) x.status = 'stopped';
  store.save();

  const api = {
    newThread, newFloorManager, send, stop, isBusy, changed, post,
    grantOf: token => (typeof token === 'string' && grants.get(token)) || null,
    stopAll() { [...waitlist.map(w => w.id), ...missions.keys(), ...running.keys()].forEach(stop); },
    killNow() { for (const { child } of running.values()) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } } },
  };
  return api;
};
