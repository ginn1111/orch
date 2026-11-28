// Parent Branch drift: commits on the Parent Branch since the shaped commit that are not task PR merges. Reported, never blocking.

/**
 * Entries are `"<short sha> <subject>"`, oldest first. A commit is NOT drift when it is reachable from a Task branch of this spec
 * (fast-forward or rebase merges, while the branch exists), or is a task PR's merge commit (a non-first parent is a Task branch commit, or the subject
 * names `feat/{slug}/...`), or a squash merge titled `[{slug}/{task}] ...`. Both the local and origin Parent Branch are read.
 * Only first-parent history is read, so commits brought in by a task PR merge are never listed on their own. A Git failure yields no drift: drift must never block a Task.
 */
export function parentBranchDrift(g, { slug, parentBranch, shapedCommit }) {
  try {
    const tips = [parentBranch, `origin/${parentBranch}`].map((r) => g.try('rev-parse', '--verify', '-q', `refs/heads/${r}`) ?? g.try('rev-parse', '--verify', '-q', `refs/remotes/${r}`)).filter(Boolean);
    const taskRefs = g.lines('for-each-ref', '--format=%(refname)', `refs/heads/feat/${slug}/`, `refs/remotes/origin/feat/${slug}/`);
    const taskCommits = new Set(taskRefs.length ? g.lines('rev-list', ...taskRefs, '--not', shapedCommit) : []);
    const rows = g.lines('log', '--first-parent', '--reverse', '--format=%H%x09%P%x09%s', ...new Set(tips), '--not', shapedCommit, ...taskRefs);
    return rows
      .map((row) => row.split('\t'))
      .filter(([, parents, subject]) => {
        const [, ...merged] = parents.split(' ').filter(Boolean);
        return !(merged.some((p) => taskCommits.has(p)) || subject.includes(`feat/${slug}/`) || subject.startsWith(`[${slug}/`));
      })
      .map(([sha, , subject]) => `${sha.slice(0, 8)} ${subject}`);
  } catch {
    return [];
  }
}

export const renderDrift = (items) => (items.length === 0 ? '_None._' : items.map((d) => `- ${typeof d === 'string' ? d : JSON.stringify(d)}`).join('\n'));
