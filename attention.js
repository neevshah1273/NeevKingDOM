// What needs the user, worked out from state alone. Shared by the server (tests) and the page,
// which loads this file at /attention.js. The condition decides, not read or unread.
(function (exports) {
  // Most important first; a thread with several reasons shows once, with the first that applies.
  const RANK = ['blocked', 'failed', 'stopped', 'waiting'];
  const LEFT = ['queued', 'stopped', 'skipped'];

  function reasonOf(t, state) {
    const manager = t.kind === 'manager' || t.kind === 'floor';
    // A manager answers for its tasks and assignments until it finishes; once done, it has handled them.
    const kids = manager && t.status !== 'done'
      ? [...state.threads.filter(x => x.parentId === t.id), ...(t.assignments || [])] : [];
    const blocked = [...new Set([t, ...kids].flatMap(x => x.blocked || []))];
    if (blocked.length) return { reason: 'blocked', text: `Blocked by permissions: ${blocked.join(', ')}` };
    if (t.status === 'failed') return { reason: 'failed', text: 'Failed' };
    const left = kids.filter(x => LEFT.includes(x.status)).length;
    if (t.status === 'stopped' || left) return { reason: 'stopped', text: `Stopped with work left${left ? ` (${left} not finished)` : ''}` };
    if (t.waiting && t.status === 'idle') return { reason: 'waiting', text: 'Waiting for your input' };
    return null;
  }

  // Returns [{ id, title, floor, room, reason, text }], most important and then newest first.
  // Tasks are left out: their manager speaks for them. Anything working now is left out too.
  function attention(state) {
    const items = [];
    for (const t of state.threads) {
      if (t.kind === 'task' || ['running', 'queued'].includes(t.status)) continue;
      const why = reasonOf(t, state);
      if (!why) continue;
      const room = state.rooms.find(r => r.id === t.roomId);
      const floor = state.floors.find(f => f.id === (room ? room.floorId : t.floorId));
      items.push({ id: t.id, title: t.title, floor: floor ? floor.name : '', room: room ? room.name : '', updatedAt: t.updatedAt || 0, ...why });
    }
    return items.sort((a, b) => RANK.indexOf(a.reason) - RANK.indexOf(b.reason) || b.updatedAt - a.updatedAt);
  }

  exports.attention = attention;
  exports.reasonOf = reasonOf;
})(typeof module === 'object' ? module.exports : window);
