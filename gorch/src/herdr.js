// Herdr adapter: the `herdr` CLI is the whole plugin API. Workspaces are worktree workspaces. A Task Workspace keeps its label for its whole
// life (CAO finds it by label); what changes is reported as workspace tokens, shown on a second sidebar line (see USAGE.md).
import { run } from './git.js';

const SOURCE = 'ginflow';

export function createHerdr(config, env) {
  const call = (...args) => {
    const out = run(config.herdrBin, args, { cwd: config.repo, env });
    return out ? JSON.parse(out).result : {};
  };
  return {
    createWorktree: ({ branch, base, path, label }) =>
      call('worktree', 'create', '--cwd', config.repo, '--branch', branch, '--base', base, '--path', path, '--label', label, '--no-focus').workspace.workspace_id,
    openWorktree: ({ path, label }) => call('worktree', 'open', '--cwd', config.repo, '--path', path, '--label', label, '--no-focus').workspace.workspace_id,
    /** A workspace with no worktree (Parent PR, rejected spec). */
    createWorkspace: ({ label }) => call('workspace', 'create', '--cwd', config.repo, '--label', label, '--no-focus').workspace.workspace_id,
    closeWorkspace: (workspaceId) => void call('workspace', 'close', workspaceId),
    removeWorktree: (workspaceId) => void call('worktree', 'remove', '--workspace', workspaceId),
    /** Report several tokens at once: `{ state, step, loop, pr }`. */
    reportTokens: (workspaceId, tokens) =>
      void call('workspace', 'report-metadata', workspaceId, '--source', SOURCE, ...Object.entries(tokens).flatMap(([name, value]) => ['--token', `${name}=${value}`])),
    renameWorkspace: (workspaceId, label) => void call('workspace', 'rename', workspaceId, label),
    /** Ids of every workspace in the Herdr session carrying `label` (CAO resolves a session name by exact label, so it must be exactly one). */
    findWorkspaces: (label) => (call('workspace', 'list').workspaces ?? []).filter((w) => w.label === label).map((w) => w.workspace_id),
    /** `[{ tab_id, label }]` of a workspace's tabs. */
    listTabs: (workspaceId) => (call('tab', 'list', '--workspace', workspaceId).tabs ?? []).map(({ tab_id, label }) => ({ tab_id, label })),
    renameTab: (tabId, label) => void call('tab', 'rename', tabId, label),
    closeTab: (tabId) => void call('tab', 'close', tabId),
    notify: (title, body) => void call('notification', 'show', title, '--body', body),
    /** A new terminal tab in the workspace, started in `path`. */
    openTerminal: ({ workspaceId, path, label }) => void call('tab', 'create', '--workspace', workspaceId, '--cwd', path, '--label', label, '--focus'),
  };
}
