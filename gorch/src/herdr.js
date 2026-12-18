// Herdr adapter: the `herdr` CLI is the whole plugin API. A Task Workspace (a worktree workspace) keeps its fixed label for its
// whole life (CAO finds it by label), and so do the Parent PR and rejected-spec workspaces; what changes is reported as workspace tokens, shown on a
// second sidebar line, and in a status pane (see USAGE.md). CAO opens each worker step as an agent tab inside the Task Workspace; tabs are listed, renamed and closed here.
import { fileURLToPath } from 'node:url';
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
    focusWorkspace: (workspaceId) => void call('workspace', 'focus', workspaceId),
    closeWorkspace: (workspaceId) => void call('workspace', 'close', workspaceId),
    removeWorktree: (workspaceId) => void call('worktree', 'remove', '--workspace', workspaceId),
    /** Report several tokens at once: `{ state, step, loop, pr }`. */
    reportTokens: (workspaceId, tokens) =>
      void call('workspace', 'report-metadata', workspaceId, '--source', SOURCE, ...Object.entries(tokens).flatMap(([name, value]) => ['--token', `${name}=${value}`])),
    /** Ids of every workspace in the Herdr session carrying `label` (CAO resolves a session name by exact label, so it must be exactly one). */
    findWorkspaces: (label) => (call('workspace', 'list').workspaces ?? []).filter((w) => w.label === label).map((w) => w.workspace_id),
    /** `[{ tab_id, label }]` of a workspace's tabs. */
    listTabs: (workspaceId) => (call('tab', 'list', '--workspace', workspaceId).tabs ?? []).map(({ tab_id, label }) => ({ tab_id, label })),
    renameTab: (tabId, label) => void call('tab', 'rename', tabId, label),
    closeTab: (tabId) => void call('tab', 'close', tabId),
    /**
     * The Task Workspace's first tab becomes its status pane: renamed `status`, its pane running `command` (a renderer that redraws itself, see
     * `src/status.js`). Herdr's CLI cannot start a command in a tab it creates, but can run one in a pane, and a worktree workspace already opens
     * with a first tab: using it keeps the pane first without reordering anything. Nothing needs re-sending on a Poll: the renderer reads the state file.
     */
    openStatusPane: (workspaceId, command) => {
      const [first] = (call('tab', 'list', '--workspace', workspaceId).tabs ?? []).sort((a, b) => a.number - b.number);
      const pane = (call('pane', 'list', '--workspace', workspaceId).panes ?? []).find((p) => p.tab_id === first?.tab_id);
      if (!pane) throw new Error(`workspace ${workspaceId} has no first tab to hold the status pane`);
      call('tab', 'rename', first.tab_id, 'status');
      call('pane', 'run', pane.pane_id, command);
    },
    notify: (title, body) => void call('notification', 'show', title, '--body', body),
    /** A new terminal tab in the workspace, started in `path`. */
    openTerminal: ({ workspaceId, path, label }) => void call('tab', 'create', '--workspace', workspaceId, '--cwd', path, '--label', label, '--focus'),
  };
}

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The command of a status pane: the renderer in a watch loop, told where the repository and state file are (the pane's shell has no plugin
 * environment). `target` is what `bin/status.js` takes: a Task's `slug/task_id`, or `--parent-pr <handoff key>`, or `--rejected <handoff key>`.
 */
export const statusCommand = (config, ...target) =>
  `GINFLOW_REPO=${quote(config.repo)} HERDR_PLUGIN_STATE_DIR=${quote(config.stateDir)} node ${quote(fileURLToPath(new URL('../bin/status.js', import.meta.url)))} ${target.map(quote).join(' ')} --watch`;

/** Save each successful update independently so retries only repeat failed Herdr calls. */
export function reportWorkspace(ctx, record, tokens, ...target) {
  const { workspaceId } = record;
  if (!record.statusPane) {
    try {
      ctx.herdr.openStatusPane(workspaceId, statusCommand(ctx.config, ...target));
      record.statusPane = true;
      ctx.save();
    } catch (error) {
      ctx.log(`could not open the status pane of ${target.at(-1)}: ${error.message}`);
    }
  }
  const reported = JSON.stringify(tokens);
  if (record.reportedTokens !== reported) {
    try {
      ctx.herdr.reportTokens(workspaceId, tokens);
      record.reportedTokens = reported;
      ctx.save();
    } catch (error) {
      ctx.log(`could not report ${tokens.state} for ${target.at(-1)}: ${error.message}`);
    }
  }
  return record.statusPane && record.reportedTokens === reported;
}
