import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { contacts, renderRadar, select } from '../src/radar.js';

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

test('wide and stacked inspectors keep points distinct, bound output and escape data', () => {
  const crowded = contacts(Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['a/' + i, { phase: 'merged' }])));
  for (const [width, height] of [[92, 24], [48, 25], [39, 20], [30, 10], [15, 5]]) {
    const frame = renderRadar({ points: crowded, key: 'a/1', message: '\x1b]bad\x07\n', width, height, now: 0 });
    assert.ok(!frame.includes('\x1b]'));
    const lines = stripVTControlCharacters(frame).split('\r\n');
    assert.ok(lines.length <= height);
    assert.ok(lines.every(line => line.length <= width));
    if (height >= 20) {
      assert.equal(lines.slice(1,-3).join('').match(/●/g).length, 12);
      assert.match(lines.join(''), /\[●\]/);
      assert.match(lines.join(''), /TASK 2\/12  a\/1/);
    }
  }
});
