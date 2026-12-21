// Spec context: the Shaped Spec a Task is built and reviewed against, read from Git at most once per poll.
// Every read is keyed by a commit, and a commit never changes, so the readers of one poll share them freely.
import { loadProtocol } from './protocol.js';
import { criteriaText, readTaskGraph } from './task-graph.js';

/** One poll's reader of Shaped Specs over `git` (the Git adapter); `state` gives each Task's handoff; `configDir` holds the global `workflow.yaml`. */
export function createSpecs(git, state, configDir) {
  const memo = new Map();
  const once = (key, read) => {
    if (!memo.has(key)) memo.set(key, read());
    return memo.get(key);
  };
  const show = (commit, path) => once(`show ${commit}:${path}`, () => git.show(commit, path));
  const graph = (commit, path) => once(`graph ${commit}:${path}`, () => readTaskGraph(show(commit, path)).spec);

  return {
    /** The Task Graph as shaped: what the handoff started, and what a Task's dependencies are read from. */
    shaped: (handoff) => graph(handoff.commit, handoff.path),

    /**
     * The spec a Task is built and reviewed against: the spec file at the Scribe's commit once a Human Decision was recorded, else at the
     * Task's base (so a Task stacked on a dependency inherits that dependency's Scribe edits), else at the shaped commit. Protocol files
     * always come from the shaped commit. `specRevision` is the spec file's blob: what a Review Verdict is tied to.
     */
    ofTask(task) {
      const handoff = state.handoffs[task.handoffKey];
      const preferred = task.specCommit ?? task.base ?? handoff.commit;
      const at = show(preferred, handoff.path) === null ? handoff.commit : preferred;
      const spec = graph(at, handoff.path);
      const def = spec.tasks.find((t) => t.id === task.taskId);
      return {
        handoff,
        text: show(at, handoff.path),
        spec,
        def,
        specRevision: once(`blob ${at}:${handoff.path}`, () => git.revParse(`${at}:${handoff.path}`)),
        criteria: criteriaText(spec.body, def.acceptance),
        protocol: once(`protocol ${handoff.commit}`, () => loadProtocol(git, handoff.commit, configDir)),
      };
    },
  };
}
