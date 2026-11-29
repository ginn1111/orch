# Ginflow Orchestration

Ginflow turns a shaped spec into implementation and review, escalating decisions that fall outside the spec's boundaries.

## Language

**Shaped Spec**:
A spec that is ready and authorized for implementation. Marking it `shaped` is the handoff to execution; no separate approval is required.

**Parent Branch**:
The branch where a spec was discovered and shaped. Its work branches from it and merges back into it.
_Avoid_: Base branch, main, trunk

**Parent PR**:
The pull request from a Parent Branch into `main`. It opens as a draft once every remaining Task has a pull request and becomes ready for review once the Parent Branch contains every remaining Task's reviewed work.
_Avoid_: Umbrella PR, release PR

**Task Graph**:
The set of tasks in a Shaped Spec, each with a stable task ID and the tasks it depends on.
_Avoid_: Plan, checklist

**Task**:
One unit of work in a Task Graph. It has its own branch, review, and pull request, stacked on the tasks it depends on.
_Avoid_: Card, job, worker, run

**Follow-up Spec**:
A separate spec for work discovered during a decision that adds scope beyond the current Shaped Spec. It starts as a draft and needs its own handoff.
_Avoid_: Spec amendment, scope update

**Blocked Run**:
A Task's run that stopped on a Decision Boundary, a dependency merge conflict, exhausted review loops, a Scribe that could not record a Human Decision, or a change requested to published work. It stays off GitHub until a Decision Maker resolves it.
_Avoid_: Failed PR, draft PR

**Review Verdict**:
The Reviewer's judgement of one commit against one spec revision: pass, defects, escalate, or loops exhausted.
_Avoid_: Review comment, approval

**Decision Maker**:
A person authorized to answer a Blocked Run's questions for this repository.
_Avoid_: Reviewer, maintainer, collaborator

**Human Decision**:
An explicit answer by a Decision Maker to an open question of a Blocked Run.
_Avoid_: PR comment, reviewer feedback, chat reply
