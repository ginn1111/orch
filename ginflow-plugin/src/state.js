// The plugin's few non-derivable values (handoffs, CAO job IDs, each Task's base) in one JSON file under
// HERDR_PLUGIN_STATE_DIR. It is rebuildable: losing it costs a re-poll, never work. Never a database.
import { mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'ginflow-state.json';

export function loadState(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, FILE), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { handoffs: {}, tasks: {} };
    throw error;
  }
}

export function saveState(dir, state) {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, join(dir, FILE));
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** One poll at a time: the poller pane and a manual poll action must not both start the same step. */
export function acquireLock(dir) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'poll.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, 'wx'));
      writeFileSync(path, String(process.pid));
      return () => unlinkSync(path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(path, 'utf8'));
      if (pid && alive(pid)) return null;
      unlinkSync(path); // stale lock from a dead poll
    }
  }
  return null;
}
