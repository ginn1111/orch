# Ginflow Orchestration

Ginflow turns a shaped spec into implementation and review, escalating decisions that fall outside the spec's boundaries.

## Language

**Shaped Spec**:
A spec that is ready and authorized for implementation. Marking it `shaped` is the handoff to execution; no separate approval is required.

**Parent Branch**:
The branch where a spec was discovered and shaped. Its work branches from it and merges back into it.
_Avoid_: Base branch, main, trunk

**Stack Base**:
The branch a Task's pull request currently merges into: the Parent Branch, or the branch of the one Task it depends on until that Task merges.
_Avoid_: Base branch, parent

**Drift**:
Commits on the Parent Branch since the shaped commit that did not come from a Task's pull request. Drift is reported to the Decision Maker and never blocks a Task; resolving a collision with it is always an explicit human action.
_Avoid_: Divergence, upstream changes

**Parent PR**:
The pull request from a Parent Branch into `main`. It opens as a draft once every remaining Task has a pull request and becomes ready for review once the Parent Branch contains every remaining Task's reviewed work.
_Avoid_: Umbrella PR, release PR

**Task Graph**:
The set of tasks in a Shaped Spec, each with a stable task ID and the tasks it depends on.
_Avoid_: Plan, checklist

**Task**:
One unit of work in a Task Graph. It has its own branch, review, and pull request, stacked on the tasks it depends on.
_Avoid_: Card, job, worker, run

**Abandoned Task**:
A Task a Decision Maker chose to drop by a Human Decision. Tasks that depend on it are not abandoned with it; each becomes a Blocked Run for a Decision Maker to resolve.
_Avoid_: Cancelled task, closed PR

**Follow-up Spec**:
A separate spec for work discovered during a decision that adds scope beyond the current Shaped Spec. It starts as a draft and needs its own handoff.
_Avoid_: Spec amendment, scope update

**Blocked Run**:
A Task's run that stopped on a Decision Boundary, a dependency merge conflict, an abandoned dependency, exhausted review loops, a Scribe that could not record a Human Decision, or a change requested to published work. It stays off GitHub until a Decision Maker resolves it.
_Avoid_: Failed PR, draft PR

**Decision Boundary**:
A question the Shaped Spec does not answer, where proceeding would decide scope, behaviour, or trade-offs on the spec author's behalf.
_Avoid_: Blocker, ambiguity

**Reviewer**:
The agent that produces a Review Verdict for a Task's commit. It is never a person.
_Avoid_: Approver, code reviewer

**Scribe**:
The agent that records a Human Decision as a commit to the Shaped Spec, or drafts a Follow-up Spec.
_Avoid_: Editor, writer

**Review Verdict**:
The Reviewer's judgement of one commit against one spec revision: pass, defects, escalate, or loops exhausted.
_Avoid_: Review comment, approval

**Decision Maker**:
A person authorized to answer a Blocked Run's questions for this repository.
_Avoid_: Reviewer, maintainer, collaborator

**Human Decision**:
An explicit answer by a Decision Maker to an open question of a Blocked Run.
_Avoid_: PR comment, reviewer feedback, chat reply

**Poll**:
One pass in which the orchestrator observes every Task and moves each one as far forward as it can. Work that can't happen now waits for the next Poll; a Poll never repeats work an earlier one finished.
_Avoid_: Tick, cycle, sync, run

**Bot Identity**:
The non-human GitHub identity that publishes a Task's reviewed work: it pushes branches, opens pull requests, and marks them ready to merge. It is never a Decision Maker's own account, so the Decision Maker can still approve what it publishes.
_Avoid_: Bot account, publisher

**Task Workspace**:
The Herdr workspace that shows one Task: its status and the agents working on it. Its name never changes; the Task's state is shown beside it, never in it.
_Avoid_: Task tab, CAO session, worktree
