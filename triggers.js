// Starts managers by themselves: at a time of day, every so often, or after another manager.
const { randomUUID } = require('crypto');

const TICK = 5000;
const TOO_LATE = 12 * 60 * 60 * 1000; // a run missed while the Mac was off still happens, up to this late
const DAYS = { all: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6] };
const NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
NAMES.forEach((_, i) => { DAYS[i] = [i]; });

function nextRun(tr, now = Date.now()) {
  if (!tr.enabled || tr.type === 'after') return null;
  if (tr.type === 'every') return now + tr.minutes * 60000;
  const [h, m] = tr.time.split(':').map(Number);
  const d = new Date(now);
  for (let i = 0; i <= 7; i++) {
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, h, m);
    if (at.getTime() > now && DAYS[tr.days].includes(at.getDay())) return at.getTime();
  }
  return null;
}

function createTriggers(state, engine) {
  const isManager = t => t && ['manager', 'floor'].includes(t.kind);
  const thread = id => state.threads.find(t => t.id === id);
  const all = () => state.threads.flatMap(t => (t.triggers || []).map(tr => ({ t, tr })));
  const find = id => all().find(x => x.tr.id === id);

  function nameOf(t) {
    if (t.kind === 'floor') return `${state.floors.find(f => f.id === t.floorId).name} Floor Manager`;
    return `${state.rooms.find(r => r.id === t.roomId).name} Room Manager`;
  }
  function describe(tr) {
    if (tr.type === 'every') return tr.minutes % 60 ? `Every ${tr.minutes} minutes` : tr.minutes === 60 ? 'Every hour' : `Every ${tr.minutes / 60} hours`;
    if (tr.type === 'after') return `After ${nameOf(thread(tr.managerId))} finishes`;
    return `${{ all: 'Every day', weekdays: 'Weekdays', weekends: 'Weekends' }[tr.days] || NAMES[tr.days]} at ${tr.time}`;
  }

  // Would finishing `from` end up starting `to`? A Floor Manager also starts its rooms' managers.
  function leadsTo(from, to, skipId, seen = new Set()) {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    const t = thread(from);
    const next = all().filter(x => x.tr.type === 'after' && x.tr.managerId === from && x.tr.id !== skipId).map(x => x.t.id);
    if (t && t.kind === 'floor') {
      const rooms = state.rooms.filter(r => r.floorId === t.floorId).map(r => r.id);
      next.push(...state.threads.filter(x => x.kind === 'manager' && rooms.includes(x.roomId)).map(x => x.id));
    }
    return next.some(id => leadsTo(id, to, skipId, seen));
  }

  // Returns an error message, or null after storing the trigger.
  function save(t, input, old) {
    if (!isManager(t)) return 'Only managers can have triggers.';
    const tr = { id: old ? old.id : randomUUID(), type: input.type, enabled: input.enabled !== false, lastRun: old ? old.lastRun : null };
    tr.goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (!tr.goal || tr.goal.length > 20000) return 'Write the goal to run.';
    if (tr.type === 'daily') {
      tr.time = String(input.time); tr.days = String(input.days);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(tr.time)) return 'Pick a time.';
      if (!Object.prototype.hasOwnProperty.call(DAYS, tr.days)) return 'Pick the days.';
    } else if (tr.type === 'every') {
      tr.minutes = Math.round(Number(input.minutes));
      if (!(tr.minutes >= 15 && tr.minutes <= 10080)) return 'Choose between 15 minutes and 7 days.';
    } else if (tr.type === 'after') {
      tr.managerId = input.managerId;
      if (!isManager(thread(tr.managerId))) return 'Pick a manager to wait for.';
      if (leadsTo(t.id, tr.managerId, tr.id)) return 'That would make a loop: these managers would keep starting each other forever.';
    } else return 'Pick when this should run.';
    tr.nextRun = nextRun(tr);
    tr.label = describe(tr);
    t.triggers = old ? t.triggers.map(x => x.id === old.id ? tr : x) : [...(t.triggers || []), tr];
    engine.changed();
    return null;
  }

  function fire({ t, tr }) {
    const goal = tr.context ? `${tr.goal}\n\n${tr.context}` : tr.goal;
    tr.context = null;
    tr.lastRun = Date.now();
    tr.nextRun = nextRun(tr);
    engine.send(t, goal, describe(tr));
  }

  function tick() {
    const now = Date.now();
    for (const x of all()) {
      const { t, tr } = x;
      if (!tr.enabled || !tr.nextRun || tr.nextRun > now) continue;
      if (now - tr.nextRun > TOO_LATE) { tr.nextRun = nextRun(tr); engine.changed(); }
      else if (!engine.isBusy(t.id)) fire(x); // a busy manager runs it once it is free
    }
  }

  engine.onFinished = (mgr, summary) => {
    for (const { tr } of all()) {
      if (!tr.enabled || tr.type !== 'after' || tr.managerId !== mgr.id) continue;
      tr.context = `The ${nameOf(mgr)} just finished. Its summary:\n${summary}`;
      tr.nextRun = Date.now();
    }
    setImmediate(tick);
  };
  setInterval(tick, TICK).unref();

  return {
    find, save,
    listFor(floorId) {
      const rooms = state.rooms.filter(r => r.floorId === floorId).map(r => r.id);
      return all().filter(({ t }) => t.floorId === floorId || rooms.includes(t.roomId))
        .map(({ t, tr }) => `- ${nameOf(t)}: ${tr.label}${tr.enabled ? '' : ' (paused)'}: ${tr.goal.slice(0, 200)}`);
    },
    remove(id) { const { t } = find(id); t.triggers = t.triggers.filter(tr => tr.id !== id); engine.changed(); },
    run(id) { const x = find(id); if (engine.isBusy(x.t.id)) return false; fire(x); return true; },
    // Labels hold names, and a trigger cannot wait for a manager that was deleted
    tidy() {
      for (const t of state.threads.filter(x => x.triggers)) {
        t.triggers = t.triggers.filter(tr => tr.type !== 'after' || thread(tr.managerId));
        t.triggers.forEach(tr => { tr.label = describe(tr); });
      }
    },
  };
}

module.exports = { createTriggers, nextRun };
