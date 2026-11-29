// Fake `gh`: records every call, keeps PRs in $FAKE_DIR/gh.json (seedable), never merges or approves.
import { readFileSync } from 'node:fs';
import { argv, parseArgs, readJson, record, writeJson } from './lib.js';

const state = readJson('gh.json', { prs: [], labels: [], next: 1 });
const [area, action, ...rest] = argv;
const { flags, positional } = parseArgs(rest);
const bodyFile = flags['body-file']?.[0];
const body = bodyFile === undefined ? undefined : bodyFile === '-' ? readFileSync(0, 'utf8') : readFileSync(bodyFile, 'utf8');
record('gh', body === undefined ? {} : { body });

const out = (value) => process.stdout.write(typeof value === 'string' ? value + '\n' : JSON.stringify(value) + '\n');

if (area === 'pr' && action === 'list') {
  const head = flags.head?.[0];
  const base = flags.base?.[0];
  out(
    state.prs
      .filter((pr) => (flags.state?.[0] === 'all' || pr.state === 'open') && (!head || pr.head === head) && (!base || pr.base === base))
      .map((pr) => ({ number: pr.number, url: pr.url, baseRefName: pr.base, headRefName: pr.head, isDraft: pr.draft, state: pr.state.toUpperCase(), labels: pr.labels.map((name) => ({ name })) })),
  );
} else if (area === 'pr' && action === 'view') {
  const pr = state.prs.find((p) => String(p.number) === positional[0]);
  if (!pr) {
    process.stderr.write('no such pull request\n');
    process.exit(1);
  }
  out({ number: pr.number, url: pr.url, state: pr.state.toUpperCase(), baseRefName: pr.base, headRefName: pr.head, headRefOid: pr.headOid ?? null, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null });
} else if (area === 'pr' && action === 'create') {
  const number = state.next++;
  const pr = {
    number,
    url: `https://github.com/example/orch/pull/${number}`,
    title: flags.title?.[0],
    body,
    base: flags.base?.[0],
    head: flags.head?.[0],
    labels: flags.label ?? [],
    draft: flags.draft?.[0] === true,
    state: 'open',
  };
  state.prs.push(pr);
  writeJson('gh.json', state);
  out(pr.url);
} else if (area === 'pr' && action === 'edit') {
  const pr = state.prs.find((p) => String(p.number) === positional[0]);
  if (!pr) {
    process.stderr.write('no such pull request\n');
    process.exit(1);
  }
  if (body !== undefined) pr.body = body;
  if (flags.base) pr.base = flags.base[0];
  for (const label of flags['add-label'] ?? []) if (!pr.labels.includes(label)) pr.labels.push(label);
  for (const label of flags['remove-label'] ?? []) pr.labels = pr.labels.filter((l) => l !== label);
  writeJson('gh.json', state);
  out(pr.url);
} else if (area === 'pr' && action === 'ready') {
  const pr = state.prs.find((p) => String(p.number) === positional[0]);
  if (!pr) {
    process.stderr.write('no such pull request\n');
    process.exit(1);
  }
  pr.draft = false;
  writeJson('gh.json', state);
} else if (area === 'label' && action === 'create') {
  if (!state.labels.includes(positional[0])) state.labels.push(positional[0]);
  writeJson('gh.json', state);
} else {
  process.stderr.write(`fake gh: unsupported command: ${argv.join(' ')}\n`);
  process.exit(1);
}
