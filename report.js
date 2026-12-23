// A short, plain-language briefing on a floor, a room or a thread, built only from saved state and
// messages. It never runs Claude and never changes anything: it only reads.
const { attention, reasonOf } = require('./attention');

const SAY = {
  idle: 'Ready, not started yet', queued: 'Waiting to start', running: 'Working now', done: 'Finished',
  failed: 'Failed', stopped: 'Stopped before finishing', skipped: 'Skipped',
};
const clip = (s, n = 240) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const money = c => (c > 0 ? `$${c.toFixed(2)}` : null);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const last = (msgs, role) => [...msgs].reverse().find(m => m.role === role && m.text);

// "3 done, 1 failed, 1 working now" for a list of things with a status
function counts(list) {
  const by = {};
  for (const x of list) by[x.status] = (by[x.status] || 0) + 1;
  const order = ['done', 'failed', 'running', 'queued', 'stopped', 'skipped', 'idle'];
  const word = { done: 'done', failed: 'failed', running: 'working now', queued: 'waiting', stopped: 'stopped', skipped: 'skipped', idle: 'not started' };
  return order.filter(s => by[s]).map(s => `${by[s]} ${word[s]}`).join(', ');
}

// The first and the latest thing the user asked, from a thread's own messages.
function goals(msgs) {
  const asked = msgs.filter(m => m.role === 'user' && m.text);
  if (!asked.length) {
    const ready = msgs.find(m => m.role === 'system' && /^Ready for you\./.test(m.text || ''));
    return [ready ? `Nothing yet. ${clip(ready.text)}` : 'Nothing yet: no goal or message has been given.'];
  }
  const from = m => (m.from ? ` (from ${m.from})` : '');
  const out = [`First: ${clip(asked[0].text)}${from(asked[0])}`];
  if (asked.length > 1) out.push(`Latest: ${clip(asked[asked.length - 1].text)}${from(asked[asked.length - 1])}`);
  return out;
}

const needsLine = items => (items.length ? items.map(a => `${a.title}: ${a.text}`) : ['Nothing needs you right now.']);
const costLine = (threads, what) => {
  const c = money(threads.reduce((s, t) => s + (t.cost || 0), 0));
  return [c ? `${c} so far, ${what}.` : 'No cost recorded yet.'];
};

function threadReport(state, messages, t) {
  const msgs = messages(t.id);
  const now = [`${SAY[t.status] || t.status}.`];
  if (t.status === 'failed') { const e = last(msgs, 'error'); if (e) now.push(`What went wrong: ${clip(e.text)}`); }
  const reply = last(msgs, 'assistant');
  if (reply) now.push(`Latest reply: ${clip(reply.text)}`);
  const why = ['running', 'queued'].includes(t.status) ? null : reasonOf(t, state);
  return {
    title: `Report: ${t.title}`,
    sections: [
      { heading: 'What it was asked', lines: goals(msgs) },
      { heading: 'Where it stands', lines: now },
      { heading: 'What needs you', lines: needsLine(why ? [{ title: t.title, text: why.text }] : []) },
      { heading: 'Cost', lines: costLine([t], 'for this thread') },
    ],
  };
}

function roomReport(state, messages, room) {
  const all = state.threads.filter(t => t.roomId === room.id);
  const mgr = all.find(t => t.kind === 'manager');
  const tasks = all.filter(t => t.kind === 'task'), chats = all.filter(t => t.kind === 'chat');
  const msgs = mgr ? messages(mgr.id) : [];
  const done = [];
  if (tasks.length) done.push(`Tasks: ${tasks.length} in total; ${counts(tasks)}.`);
  if (chats.length) done.push(`Direct threads: ${chats.length} in total; ${counts(chats)}.`);
  const failed = [...tasks, ...chats].filter(t => t.status === 'failed');
  if (failed.length) done.push(`Failed: ${failed.slice(0, 5).map(t => t.title).join(', ')}${failed.length > 5 ? ', and more' : ''}.`);
  const summary = last(msgs, 'assistant');
  if (summary) done.push(`Manager's latest summary: ${clip(summary.text)}`);
  const active = all.filter(t => ['running', 'queued'].includes(t.status));
  const now = [`Room Manager: ${mgr ? SAY[mgr.status] || mgr.status : 'missing'}.`];
  if (active.length) now.push(`Working or waiting: ${active.slice(0, 6).map(t => `${t.title} (${SAY[t.status].toLowerCase()})`).join(', ')}.`);
  const stuck = all.filter(t => t.status === 'stopped');
  if (stuck.length) now.push(`Stopped before finishing: ${plural(stuck.length, 'thread')}.`);
  if (!active.length && !stuck.length) now.push('Nothing is running or stuck.');
  const ids = new Set(all.map(t => t.id));
  return {
    title: `Report: ${room.name}`,
    sections: [
      { heading: 'What it was asked', lines: goals(msgs) },
      { heading: "What's done", lines: done.length ? done : ['Nothing yet.'] },
      { heading: "What's running or stuck", lines: now },
      { heading: 'What needs you', lines: needsLine(attention(state).filter(a => ids.has(a.id))) },
      { heading: 'Cost', lines: costLine(all, `for the Room Manager, its tasks and ${plural(chats.length, 'direct thread')}`) },
    ],
  };
}

function floorReport(state, messages, floor) {
  const rooms = state.rooms.filter(r => r.floorId === floor.id);
  const roomIds = new Set(rooms.map(r => r.id));
  const boss = state.threads.find(t => t.kind === 'floor' && t.floorId === floor.id);
  const all = state.threads.filter(t => roomIds.has(t.roomId) || t === boss);
  const msgs = boss ? messages(boss.id) : [];
  const done = [];
  const work = (boss && boss.assignments) || [];
  if (work.length) done.push(`Assignments to rooms: ${work.length} in total; ${counts(work)}.`);
  const summary = last(msgs, 'assistant');
  if (summary) done.push(`Floor Manager's latest summary: ${clip(summary.text)}`);
  for (const r of rooms.slice(0, 8)) {
    const mgr = state.threads.find(t => t.kind === 'manager' && t.roomId === r.id);
    const tasks = state.threads.filter(t => t.roomId === r.id && t.kind !== 'manager');
    done.push(`${r.name}: Room Manager ${mgr ? (SAY[mgr.status] || mgr.status).toLowerCase() : 'missing'}${tasks.length ? `; ${plural(tasks.length, 'thread')}, ${counts(tasks)}` : ''}.`);
  }
  if (rooms.length > 8) done.push(`And ${plural(rooms.length - 8, 'more room')}.`);
  const active = all.filter(t => ['running', 'queued'].includes(t.status));
  const now = [`Floor Manager: ${boss ? SAY[boss.status] || boss.status : 'missing'}.`];
  if (active.length) now.push(`Working or waiting: ${plural(active.length, 'thread')}.`);
  const stuck = all.filter(t => t.status === 'stopped');
  if (stuck.length) now.push(`Stopped before finishing: ${plural(stuck.length, 'thread')}.`);
  if (!active.length && !stuck.length) now.push('Nothing is running or stuck.');
  const ids = new Set(all.map(t => t.id));
  return {
    title: `Report: ${floor.name}`,
    sections: [
      { heading: 'What it was asked', lines: goals(msgs) },
      { heading: "What's done", lines: done.length ? done : ['Nothing yet: this floor has no rooms or work.'] },
      { heading: "What's running or stuck", lines: now },
      { heading: 'What needs you', lines: needsLine(attention(state).filter(a => ids.has(a.id))) },
      { heading: 'Cost', lines: costLine(all, `across the Floor Manager and ${plural(rooms.length, 'room')}`) },
    ],
  };
}

// Returns { title, sections: [{ heading, lines }], text }, or null when the id is unknown.
// A manager's thread report is the report on what it manages.
function buildReport(state, messages, kind, id) {
  let r = null;
  if (kind === 'floor') { const f = state.floors.find(x => x.id === id); r = f && floorReport(state, messages, f); }
  if (kind === 'room') { const room = state.rooms.find(x => x.id === id); r = room && roomReport(state, messages, room); }
  if (kind === 'thread') {
    const t = state.threads.find(x => x.id === id);
    if (t && t.kind === 'floor') return buildReport(state, messages, 'floor', t.floorId);
    if (t && t.kind === 'manager') return buildReport(state, messages, 'room', t.roomId);
    r = t && threadReport(state, messages, t);
  }
  if (!r) return null;
  r.text = [r.title, ...r.sections.map(s => `${s.heading}\n${s.lines.map(l => `- ${l}`).join('\n')}`)].join('\n\n');
  return r;
}

module.exports = { buildReport };
