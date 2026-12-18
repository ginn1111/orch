// Terminal cells are roughly twice as tall as they are wide. Draw in normalized scope coordinates.
import { formatElapsed } from './status.js';
import { isDeciding, stateOf } from './task-lifecycle.js';

const green = 84, dim = 66, red = 203;
const colors = [84, 177, 221, 81, 250];
const rings = { WAITING: 5, EXECUTING: 4, REVIEWING: 3, READY_TO_MERGE: 2 };
const turn = 2 * Math.PI;
const paint = (color, text) => `\x1b[38;5;${color}m${text}\x1b[0m`;
// Keep state and subprocess output from injecting terminal controls or changing cell widths.
const clean = (value) => String(value).replace(/[^ -~]/g, '?');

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

function scope(points, key, width, height, now) {
  const radius = Math.floor(Math.min((width - 5) / 4, (height - 1) / 2));
  const cx = Math.floor(width / 2), cy = Math.floor((height - 1) / 2);
  const sweep = turn * (now % 8000) / 8000;
  const rows = Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => {
    const dx = (x - cx) / 2, dy = y - cy;
    const r = Math.hypot(dx, dy);
    if (r > radius + 0.25) return ' ';
    const lag = (sweep - Math.atan2(dx, -dy) + turn) % turn;
    if (!r) return paint(green, '◎');
    if (lag * r < 0.45) return paint(green, '•');
    if (lag < 0.65) return paint(lag < 0.25 ? 35 : 22, '·');
    if (Math.abs(r - Math.round(r * 5 / radius) * radius / 5) < 0.26) return paint(29, '·');
    return dx === 0 || dy === 0 ? paint(23, '+') : ' ';
  }));
  const occupied = new Set();
  function place(p) {
    const r = radius * p.ring / 5;
    // Keep three cells free for the selected point and its brackets.
    const x = Math.round(cx + 2 * r * Math.sin(p.angle));
    const y = Math.round(cy - r * Math.cos(p.angle));
    for (let d = 0; d < Math.max(width, height); d++) {
      for (let j = Math.max(0, y-d); j <= Math.min(height-1, y+d); j++) {
        for (const i of [x-d, x+d]) {
          if (i < 1 || i >= width-1 || occupied.has(j * width + i)) continue;
          for (let k = -2; k <= 2; k++) occupied.add(j * width + i + k);
          const color = p.blocked ? (now % 1200 < 600 ? red : 124)
            : p.task.phase === 'abandoned' ? dim : colors[p.ring-1];
          rows[j][i] = paint(color, p.task.phase === 'abandoned' ? '×' : '●');
          if (p.key === key) {
            rows[j][i-1] = paint(255, '[');
            rows[j][i+1] = paint(255, ']');
          }
          return true;
        }
      }
    }
    return false;
  }
  for (const point of points) {
    if (!place(point)) return null;
  }
  return rows.map((row) => row.join(''));
}

export function renderRadar({ preview = false, points, key, detail = {}, message = '', status, width, height, now = Date.now() }) {
  const clip = (s, n = width) => clean(s).slice(0, n);
  const index = points.findIndex((p) => p.key === key);
  const t = points[index]?.task;
  if (width < 24 || height < 9) return clip('Expand pane | q quit');
  const wide = width >= 76;
  const panel = wide ? Math.min(46, Math.floor(width * 0.4)) : width;
  const w = wide ? width - panel - 1 : width;
  const h = height - 4 - (wide ? 0 : 5);
  const step = t?.step;
  const elapsed = Date.parse(step?.startedAt);
  const block = t?.blocked ?? t?.pendingBlock;
  const info = t ? [
    `TASK ${index+1}/${points.length}  ${key}`,
    `${t.held ? 'HELD / ' : ''}${t.phase.toUpperCase()}  ${block?.kind ?? ''}`,
    `${step?.agent ?? '-'}  ${step ? step.role + ' #' + (step.attempt ?? 1) : 'Idle'}  ${Number.isFinite(elapsed) ? formatElapsed(now-elapsed) : ''}`,
    `Loop ${t.loop ?? 0}/${detail.limit ?? '-'}  PR ${t.prUrl?.split('/').pop() ?? '-'}`,
    `Deps  ${detail.deps ?? (Object.keys(t.depHeads ?? {}).join(', ') || '-')}`,
    '', detail.title ?? '', t.branch ?? '', t.prUrl ?? '', block?.summary ?? '',
  ] : ['No Tasks yet', 'Waiting for a shaped spec'];
  const inspect = (i) => paint(i === 0 ? green : i === 1 && points[index]?.blocked ? red : 252, clip(info[i] ?? '', panel));
  const chart = h >= 9 && scope(points, key, w, h, now);
  const body = Array.from({ length: h }, (_, i) => {
    const p = points[Math.max(0, index - Math.floor(h / 2)) + i];
    const line = chart ? chart[i] : clip(p ? `${p.key === key ? '>' : ' '} ${p.key} ${p.task.phase}` : '', w).padEnd(w);
    return wide ? line + paint(dim, '│') + inspect(i) : line;
  });
  if (!wide) for (let i = 0; i < 5; i++) body.push(inspect(i));
  const legend = ['Wait', 'Build', 'Review', 'PR', 'Done', 'Blocked'].map((s,i) =>
    paint(i === 5 ? red : colors[4-i], '●') + s).join(' ');
  return [
    paint(green, clip(`GORCH / RADAR   ${points.length} tasks   ${status}`)), ...body,
    width >= 39 ? legend : clip('Wait > Build > Review > PR > Done'),
    paint(dim, clip(message || 'Outer to inner  /  [ ] selected')),
    clip(preview ? 'Arrows select | ? help | q quit' : 'Arrows select | Enter focus | ? help | q quit'),
  ].join('\r\n');
}
