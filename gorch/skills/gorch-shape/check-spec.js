#!/usr/bin/env node
// Check a spec with gorch's own Task Graph reader, the one the watcher runs at handoff.
// Usage: node check-spec.js docs/shaped/{slug}.md
import { readFileSync } from 'node:fs';
import { readTaskGraph } from '../../src/task-graph.js';

const path = process.argv[2];
if (!path) {
  console.error('usage: node check-spec.js docs/shaped/{slug}.md');
  process.exit(2);
}
const result = readTaskGraph(readFileSync(path, 'utf8'));
if (!result.ok) {
  console.error(`REJECTED: ${result.reason}`);
  process.exit(1);
}
const { slug, status, tasks } = result.spec;
console.log(`OK ${slug} (status: ${status}), ${tasks.length} task(s):`);
for (const t of tasks) {
  const deps = t.dependsOn.length ? ` after ${t.dependsOn.join(', ')}` : '';
  console.log(`  ${t.id}: ${t.title} [${t.acceptance.join(', ')}]${deps}`);
}
