// Publisher: pushes reviewed work and opens or updates task PRs (labelled `ready_to_merge`), retargets stacked PRs, and opens and readies the
// Parent PR. The watcher's only GitHub caller (the hand-run integration check reads GitHub on its own); it never merges or approves.
import { run } from './git.js';

export const READY_LABEL = 'ready_to_merge';

/** Fill `{{name}}` placeholders; an unknown placeholder is left visible rather than silently dropped. */
export const renderTemplate = (template, values) => template.replace(/\{\{(\w+)\}\}/g, (whole, name) => values[name] ?? whole);

/** A PR as `{ url, number }`, from the URL `gh` prints for it. */
const prRef = (url) => ({ url, number: Number(url.match(/\/pull\/(\d+)/)?.[1]) });

export function createPublisher(config, g, ghEnv) {
  const gh = (args, input) => run('gh', args, { cwd: config.repo, env: ghEnv, input });
  return {
    /** Push the reviewed `commit` as the Task branch, never the branch tip (it may have moved during the review); push the Parent Branch only when origin lacks it, so the PR has a base to target. */
    pushForPR({ branch, commit, parentBranch }) {
      if (g.git('ls-remote', '--heads', 'origin', parentBranch) === '') g.push(parentBranch);
      g.push(`${commit}:refs/heads/${branch}`);
    },
    /**
     * Bring origin's Parent Branch up to date for the Parent PR: push the local branch when origin lacks it or is strictly behind it, never
     * force. Humans merge task PRs into origin's copy, so a local branch that is behind or diverged is left alone.
     * Returns the remote-tracking ref (`refs/remotes/origin/{branch}`) holding origin's Parent Branch.
     */
    syncParentBranch(parentBranch) {
      const ref = `refs/remotes/origin/${parentBranch}`;
      const onOrigin = g.git('ls-remote', '--heads', 'origin', parentBranch) !== '';
      if (!onOrigin) g.push(parentBranch);
      g.fetch(`+refs/heads/${parentBranch}:${ref}`);
      if (onOrigin && g.revParse(ref) !== g.revParse(parentBranch) && g.try('merge-base', '--is-ancestor', ref, parentBranch) !== null) {
        g.push(parentBranch);
        g.fetch(`+refs/heads/${parentBranch}:${ref}`);
      }
      return ref;
    },
    /** The Parent PR for this head and base in any state, as `{ number, url, isDraft, state }`, or null. */
    findParentPR: ({ head, base }) => JSON.parse(gh(['pr', 'list', '--head', head, '--base', base, '--state', 'all', '--json', 'number,url,isDraft,state']) || '[]')[0] ?? null,
    /** Open the Parent PR as a draft. Returns `{ url, number }`. */
    openParentPR: ({ head, base, title, body }) => prRef(gh(['pr', 'create', '--draft', '--head', head, '--base', base, '--title', title, '--body-file', '-'], body)),
    /** Mark the Parent PR ready for review. The plugin never merges or approves it. */
    markParentPRReady: (number) => void gh(['pr', 'ready', String(number)]),
    /** Remove `ready_to_merge`: the PR no longer describes reviewed code. Safe when the label is absent. */
    removeReadyLabel: (number) => void gh(['pr', 'edit', String(number), '--remove-label', READY_LABEL]),
    /** A task PR's `{ state: 'OPEN' | 'MERGED' | 'CLOSED', baseRefName, headRefOid, mergeCommit: { oid } | null }`. */
    prInfo: (number) => JSON.parse(gh(['pr', 'view', String(number), '--json', 'state,baseRefName,headRefOid,mergeCommit'])),
    /** Retarget every open PR based on branch `from` to branch `to`, after the PR that merged `from` is merged. Returns the PR numbers. */
    retargetPRs({ from, to }) {
      const stacked = JSON.parse(gh(['pr', 'list', '--base', from, '--state', 'open', '--json', 'number']) || '[]');
      for (const { number } of stacked) gh(['pr', 'edit', String(number), '--base', to]);
      return stacked.map((pr) => pr.number);
    },
    /** Open the task PR, or update the open one for this head. Returns `{ url, number }`. */
    publishTaskPR({ branch, base, title, body }) {
      gh(['label', 'create', READY_LABEL, '--force', '--description', 'Reviewed by Ginflow; waiting for a human to merge']);
      const open = JSON.parse(gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,baseRefName,labels']) || '[]');
      if (open.length > 0) {
        gh(['pr', 'edit', String(open[0].number), '--base', base, '--title', title, '--body-file', '-', '--add-label', READY_LABEL], body);
        return prRef(open[0].url);
      }
      return prRef(gh(['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body-file', '-', '--label', READY_LABEL], body));
    },
  };
}
