import test from 'node:test';
import assert from 'node:assert/strict';
import { contacts, select } from '../src/radar.js';

const tasks = Object.fromEntries(['waiting', 'implement', 'review', 'published', 'merged'].map((phase, i) => ['spec/' + i, { phase }]));
const points = contacts(tasks);

test('lifecycle runs inward, holds wait, and a blocked Task keeps its ring', () => {
  assert.deepEqual(points.map(p => p.ring), [5, 4, 3, 2, 1]);
  const [blocked, held] = contacts({ 'spec/1': { phase: 'blocked' }, 'spec/3': { phase: 'published', held: true } }, points);
  assert.equal(blocked.ring, 4);
  assert.equal(blocked.blocked, true);
  assert.equal(held.ring, 5);
});

test('selection wraps and survives updates by key', () => {
  assert.equal(select(points, 'spec/0', -1), 'spec/4');
  assert.equal(select(points, 'spec/4', 1), 'spec/0');
  assert.equal(select(points.slice(1), 'spec/2'), 'spec/2');
  assert.equal(select(points, 'removed'), 'spec/0');
  assert.equal(select([], 'removed'), undefined);
});
