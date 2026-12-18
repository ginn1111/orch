// Task radar model: maps Tasks to rings and angles. The Ratatui renderer in gorch/radar draws them.
import { isDeciding, stateOf } from './task-lifecycle.js';

const rings = { WAITING: 5, EXECUTING: 4, REVIEWING: 3, READY_TO_MERGE: 2 };
const turn = 2 * Math.PI;

export function contacts(tasks, previous = []) {
  const last = new Map(previous.map((p) => [p.key, p.ring]));
  const keys = Object.keys(tasks).sort();
  const groups = new Map();
  for (const key of keys) {
    const slug = key.split('/')[0];
    if (!groups.has(slug)) groups.set(slug, []);
    groups.get(slug).push(key);
  }
  return [...groups.values()].flatMap((group, sector) => group.map((key, i) => {
    const task = tasks[key];
    const blocked = isDeciding(task) || task.phase === 'blocking';
    const ring = blocked ? last.get(key) ?? (task.prUrl ? 2 : 3)
      : task.phase === 'merged' ? 1 : rings[stateOf(task)] ?? 5;
    const angle = turn * (sector + (i + 0.5) / group.length) / groups.size;
    return { key, task, blocked, ring, angle };
  }));
}

export function select(points, key, offset = 0) {
  const index = Math.max(0, points.findIndex((p) => p.key === key));
  return points[(index + offset + points.length) % points.length]?.key;
}
