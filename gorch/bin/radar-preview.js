#!/usr/bin/env node
import { startRadar } from '../src/radar-pane.js';

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Run the radar preview in an interactive terminal.');
  process.exit(1);
}

const samples = [
  ['auth/login-api', 'implement', 'Validate login requests', 'schema'],
  ['auth/schema', 'merged', 'Create the account schema'],
  ['auth/session', 'review', 'Rotate session tokens', 'schema'],
  ['auth/logout', 'waiting', 'Invalidate active sessions', 'session'],
  ['billing/invoice', 'published', 'Generate invoice PDFs'],
  ['billing/webhook', 'blocked', 'Handle duplicate payments'],
  ['billing/refund', 'waiting', 'Record partial refunds', 'webhook'],
  ['billing/ledger', 'implement', 'Export ledger entries', 'invoice'],
  ['search/index', 'merged', 'Index product titles'],
  ['search/query', 'published', 'Parse search filters', 'index'],
  ['search/filters', 'review', 'Filter by category', 'query'],
  ['search/ranking', 'implement', 'Rank exact matches first', 'query'],
];

const tasks = samples.map(([key, phase, title, dep], i) => {
  const task = { phase, title, branch: 'feat/' + key, depHeads: dep ? { [dep]: 'sample' } : {} };
  if (phase === 'implement' || phase === 'review') {
    task.step = { agent: 'Codex', role: phase, startedAt: new Date(Date.now() - (i + 1) * 73000).toISOString() };
    task.loop = 1;
  }
  if (phase === 'blocked') task.blocked = { kind: 'decision', summary: 'Retry the failed webhook?' };
  if (phase === 'merged' || phase === 'published') task.prUrl = 'https://example.org/pull/' + (40 + i);
  // PROTOTYPE: one Task per attention rule, so every variant has something to triage.
  if (key === 'search/ranking') task.step.startedAt = new Date(Date.now() - 27 * 60000).toISOString();
  if (key === 'auth/session') task.loop = 3;
  if (key === 'billing/refund') task.held = true;
  return [key, task];
});

startRadar(null, Object.fromEntries(tasks));
