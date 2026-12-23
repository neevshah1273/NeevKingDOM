// State lives in data/kiroom.json; each thread's messages in data/threads/<id>.jsonl
const fs = require('fs');
const path = require('path');

module.exports = function openStore(dir) {
  const file = path.join(dir, 'kiroom.json');
  const threadsDir = path.join(dir, 'threads');
  fs.mkdirSync(threadsDir, { recursive: true });

  const state = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : { floors: [], rooms: [], threads: [] };
  // Older state files have no settings; setup then shows once, as on a fresh start.
  state.settings = { defaultMode: 'auto', setupDone: false, ...state.settings };

  const log = id => path.join(threadsDir, `${id}.jsonl`);

  return {
    state,
    save() {
      fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 2));
      fs.renameSync(file + '.tmp', file);
    },
    append(id, msg) { fs.appendFileSync(log(id), JSON.stringify(msg) + '\n'); },
    messages(id) {
      if (!fs.existsSync(log(id))) return [];
      return fs.readFileSync(log(id), 'utf8').split('\n').filter(Boolean).flatMap(l => {
        try { return [JSON.parse(l)]; } catch { return []; }
      });
    },
    dropMessages(id) { fs.rmSync(log(id), { force: true }); },
  };
};
