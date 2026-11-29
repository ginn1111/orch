// Fake `herdr`: workspaces live in $FAKE_DIR/herdr.json. `worktree create/open` really run git, as Herdr does.
// $FAKE_DIR/herdr-failures.json is a list of command prefixes (for example "worktree create") that exit 1.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { argv, parseArgs, readJson, record, writeJson } from './lib.js';

const state = readJson('herdr.json', { workspaces: {}, next: 1, nextTab: 1 });
const failures = readJson('herdr-failures.json', []);
const line = argv.join(' ');
record('herdr');

const reply = (type, result) => process.stdout.write(JSON.stringify({ id: `cli:${type}`, result: { type, ...result } }) + '\n');
const fail = (code, message) => {
  process.stdout.write(JSON.stringify({ error: { code, message } }) + '\n');
  process.exit(1);
};
if (failures.some((prefix) => line.startsWith(prefix))) fail('scripted_failure', line);

const [area, action, ...rest] = argv;
const { flags, positional } = parseArgs(rest);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });

function workspaceFor(path, label) {
  let found = Object.entries(state.workspaces).find(([, w]) => w.path === path);
  const alreadyOpen = Boolean(found);
  if (!found) {
    const id = `w${state.next++}`;
    state.workspaces[id] = { path, label, tokens: {} };
    state.tabs = [...(state.tabs ?? []), { tab_id: `${id}:t${state.nextTab++}`, workspace_id: id, label: '1', cwd: path, root: true }]; // a worktree workspace opens with its first tab
    found = [id, state.workspaces[id]];
  }
  writeJson('herdr.json', state);
  return { id: found[0], alreadyOpen, workspace: { workspace_id: found[0], label: found[1].label } };
}

if (area === 'worktree' && action === 'create') {
  const [cwd, branch, base, path, label] = ['cwd', 'branch', 'base', 'path', 'label'].map((k) => flags[k]?.[0]);
  const branchExists = (() => {
    try {
      git(cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
      return true;
    } catch {
      return false;
    }
  })();
  git(cwd, 'worktree', 'add', ...(branchExists ? [path, branch] : ['-b', branch, path, base ?? 'HEAD']));
  const { workspace } = workspaceFor(path, label);
  reply('worktree_created', { workspace, worktree: { branch, path } });
} else if (area === 'workspace' && action === 'create') {
  const id = `w${state.next++}`;
  state.workspaces[id] = { path: flags.cwd?.[0], label: flags.label?.[0], tokens: {} };
  writeJson('herdr.json', state);
  reply('workspace_info', { workspace: { workspace_id: id, label: flags.label?.[0] } });
} else if (area === 'worktree' && action === 'open') {
  const path = flags.path?.[0];
  if (!existsSync(path)) fail('worktree_not_found', path);
  const { workspace, alreadyOpen } = workspaceFor(path, flags.label?.[0]);
  reply('worktree_opened', { already_open: alreadyOpen, workspace, worktree: { path } });
} else if (area === 'worktree' && action === 'remove') {
  const id = flags.workspace?.[0];
  const workspace = state.workspaces[id];
  if (!workspace) fail('workspace_not_found', id);
  git(dirname(workspace.path), 'worktree', 'remove', workspace.path); // like Herdr: git worktree remove, never forced; the workspace closes with it
  delete state.workspaces[id];
  state.tabs = (state.tabs ?? []).filter((t) => t.workspace_id !== id);
  writeJson('herdr.json', state);
  reply('worktree_removed', { workspace_id: id });
} else if (area === 'workspace' && action === 'close') {
  if (!state.workspaces[positional[0]]) fail('workspace_not_found', positional[0]);
  delete state.workspaces[positional[0]];
  state.tabs = (state.tabs ?? []).filter((t) => t.workspace_id !== positional[0]);
  writeJson('herdr.json', state);
  reply('ok', {});
} else if (area === 'workspace' && action === 'report-metadata') {
  const workspace = state.workspaces[positional[0]];
  if (!workspace) fail('workspace_not_found', positional[0]);
  for (const pair of flags.token ?? []) {
    const [name, ...value] = pair.split('=');
    workspace.tokens[name] = value.join('=');
  }
  writeJson('herdr.json', state);
  reply('ok', {});
} else if (area === 'workspace' && action === 'rename') {
  const workspace = state.workspaces[positional[0]];
  if (!workspace) fail('workspace_not_found', positional[0]);
  workspace.label = positional[1];
  writeJson('herdr.json', state);
  reply('workspace_info', { workspace: { workspace_id: positional[0], label: positional[1] } });
} else if (area === 'tab' && action === 'create') {
  const workspace = state.workspaces[flags.workspace?.[0]];
  if (!workspace) fail('workspace_not_found', flags.workspace?.[0]);
  const tab = { tab_id: `${flags.workspace[0]}:t${state.nextTab++}`, workspace_id: flags.workspace[0], cwd: flags.cwd?.[0], label: flags.label?.[0] };
  state.tabs = [...(state.tabs ?? []), tab];
  writeJson('herdr.json', state);
  reply('tab_info', { tab: { tab_id: tab.tab_id, label: tab.label } });
} else if (area === 'tab' && action === 'list') {
  const tabs = (state.tabs ?? []).filter((t) => !flags.workspace || t.workspace_id === flags.workspace[0]);
  reply('tab_list', { tabs: tabs.map(({ tab_id, workspace_id, label }) => ({ tab_id, workspace_id, label, number: tabs.filter((t) => t.workspace_id === workspace_id).findIndex((t) => t.tab_id === tab_id) + 1 })) });
} else if (area === 'pane' && action === 'list') {
  const tabs = (state.tabs ?? []).filter((t) => !flags.workspace || t.workspace_id === flags.workspace[0]);
  reply('pane_list', { panes: tabs.map((t) => ({ pane_id: `${t.tab_id}:p1`, tab_id: t.tab_id, workspace_id: t.workspace_id })) });
} else if (area === 'pane' && action === 'run') {
  // A pane runs a command like a terminal: the tab records it, and `world.statusPane()` runs it to see what the pane shows.
  const tab = (state.tabs ?? []).find((t) => `${t.tab_id}:p1` === positional[0]);
  if (!tab) fail('pane_not_found', positional[0]);
  tab.command = positional.slice(1).join(' ');
  writeJson('herdr.json', state);
  reply('ok', {});
} else if (area === 'tab' && action === 'rename') {
  const tab = (state.tabs ?? []).find((t) => t.tab_id === positional[0]);
  if (!tab) fail('tab_not_found', positional[0]);
  tab.label = positional.slice(1).join(' ');
  writeJson('herdr.json', state);
  reply('tab_info', { tab: { tab_id: tab.tab_id, label: tab.label } });
} else if (area === 'tab' && action === 'close') {
  if (!(state.tabs ?? []).some((t) => t.tab_id === positional[0])) fail('tab_not_found', positional[0]);
  state.tabs = state.tabs.filter((t) => t.tab_id !== positional[0]);
  writeJson('herdr.json', state);
  reply('ok', {});
} else if (area === 'workspace' && action === 'list') {
  reply('workspace_list', { workspaces: Object.entries(state.workspaces).map(([workspace_id, w]) => ({ workspace_id, label: w.label })) });
} else if (area === 'notification' && action === 'show') {
  state.notifications = [...(state.notifications ?? []), { title: positional[0], body: flags.body?.[0] }];
  writeJson('herdr.json', state);
  reply('ok', {});
} else fail('unsupported', `fake herdr: unsupported command: ${line}`);
