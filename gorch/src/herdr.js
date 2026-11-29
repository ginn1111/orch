// Herdr adapter: the `herdr` CLI is the whole plugin API. Workspaces are worktree workspaces; a Task's state is a
// workspace token (`state`) plus the workspace label, because token rows only show if the sidebar layout uses `$state`.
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
    /** A workspace with no worktree: shows a Task that has no branch yet (WAITING). */
    createWorkspace: ({ label }) => call('workspace', 'create', '--cwd', config.repo, '--label', label, '--no-focus').workspace.workspace_id,
    closeWorkspace: (workspaceId) => void call('workspace', 'close', workspaceId),
    removeWorktree: (workspaceId) => void call('worktree', 'remove', '--workspace', workspaceId),
    /** Show `state` on the workspace: the token for sidebar rows, and the label, which shows everywhere (token rows need `$state` in the layout). */
    showState: (workspaceId, state, label) => {
      call('workspace', 'report-metadata', workspaceId, '--source', SOURCE, '--token', `state=${state}`);
      call('workspace', 'rename', workspaceId, label);
    },
    notify: (title, body) => void call('notification', 'show', title, '--body', body),
    /** A new terminal tab in the workspace, started in `path`. */
    openTerminal: ({ workspaceId, path, label }) => void call('tab', 'create', '--workspace', workspaceId, '--cwd', path, '--label', label, '--focus'),
  };
}
