// The plugin's few non-derivable values (handoffs, CAO job IDs, each Task's base) in one JSON file under
// HERDR_PLUGIN_STATE_DIR. It is rebuildable: losing it costs a re-poll, never work. Never a database.
import { mkdirSync, readFileSync, renameSync, writeFileSync, linkSync, unlinkSync, statSync, rmSync } from 'node:fs';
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
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const GUARD_STALE_MS = 10_000;

/**
 * One poll at a time: the poller pane and a manual poll action must not both start the same step.
 * The lock file appears already holding its pid (hard-linked from a private file), so no reader ever sees an empty lock. The lock of a dead
 * poll is replaced under a short-lived guard directory, so of several pollers finding it stale exactly one takes it over.
 */
export function acquireLock(dir) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'poll.lock');
  const guard = `${path}.takeover`;
  const mine = `${path}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(mine, path);
        return () => unlinkSync(path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      let holder;
      try {
        holder = readFileSync(path, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (alive(Number(holder))) return null;
      try {
        mkdirSync(guard);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) rmSync(guard, { recursive: true, force: true }); // its owner died mid-takeover
        } catch {}
        return null; // another poller is taking the stale lock over
      }
      try {
        if (readFileSync(path, 'utf8') === holder) unlinkSync(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        rmSync(guard, { recursive: true, force: true });
      }
    }
    return null;
  } finally {
    unlinkSync(mine);
  }
}
