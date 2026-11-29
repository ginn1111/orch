// Drift (GLOSSARY.md): commits on the Parent Branch since the shaped commit that did not come from a Task's pull request. Reported, never blocking.

/**
 * Entries are `"<short sha> <subject>"`, oldest first. A commit is NOT drift when it is reachable from a Task branch of this spec
 * (fast-forward merges, while the branch exists), carries the same change as a Task branch commit (`git patch-id`: a rebase merge, while
 * the branch exists), or is a task PR's merge commit (a non-first parent is a Task branch commit, or the subject names `feat/{slug}/...`),
 * or a squash merge titled `[{slug}/{task}] ...`. origin's Parent Branch is fetched first, so commits pushed on GitHub count; both the local
 * and origin Parent Branch are read.
 * Only first-parent history is read, so commits brought in by a task PR merge are never listed on their own. A Git failure yields no drift: drift must never block a Task.
 */
export function parentBranchDrift(git, { slug, parentBranch, shapedCommit }) {
  try {
    try {
      git.fetch(`+refs/heads/${parentBranch}:refs/remotes/origin/${parentBranch}`);
    } catch {
      // origin lacks the Parent Branch, or is unreachable: read what is already known
    }
    const tips = [parentBranch, `origin/${parentBranch}`].map((r) => git.try('rev-parse', '--verify', '-q', `refs/heads/${r}`) ?? git.try('rev-parse', '--verify', '-q', `refs/remotes/${r}`)).filter(Boolean);
    const taskRefs = git.lines('for-each-ref', '--format=%(refname)', `refs/heads/feat/${slug}/`, `refs/remotes/origin/feat/${slug}/`);
    const taskCommits = new Set(taskRefs.length ? git.lines('rev-list', ...taskRefs, '--not', shapedCommit) : []);
    const taskPatches = new Set(taskRefs.length ? git.patchIds(...taskRefs, '--not', shapedCommit).values() : []);
    const rows = git.lines('log', '--first-parent', '--reverse', '--format=%H%x09%P%x09%s', ...new Set(tips), '--not', shapedCommit, ...taskRefs);
    const candidates = rows.map((row) => row.split('\t'));
    const rowPatches = taskPatches.size && candidates.length ? git.patchIds('--no-walk=unsorted', ...candidates.map(([sha]) => sha)) : new Map();
    return candidates
      .filter(([sha, parents, subject]) => {
        const [, ...merged] = parents.split(' ').filter(Boolean);
        return !(merged.some((p) => taskCommits.has(p)) || taskPatches.has(rowPatches.get(sha)) || subject.includes(`feat/${slug}/`) || subject.startsWith(`[${slug}/`));
      })
      .map(([sha, , subject]) => `${sha.slice(0, 8)} ${subject}`);
  } catch {
    return [];
  }
}

export const renderDrift = (items) => (items.length === 0 ? '_None._' : items.map((d) => `- ${typeof d === 'string' ? d : JSON.stringify(d)}`).join('\n'));
