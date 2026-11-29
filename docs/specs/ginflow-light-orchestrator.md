# Spec: Ginflow light orchestrator

Shaped spec → stacked, reviewed task PRs. Design background: `PROPOSAL.md`; vocabulary: `GLOSSARY.md`. Tracking issue: [#1](https://github.com/ginn1111/orch/issues/1).

## Problem Statement

I can shape work with Ginflow into a spec, but turning that spec into reviewed code still needs me to supervise every agent:

- start each worker and keep it out of the other workers' checkouts;
- decide what happens when an agent reaches a decision it should not guess;
- stop blocked or broken work from filling GitHub with half-done PRs and comment threads.

There is also no link between a spec's tasks and Git branches, so dependent work cannot be stacked. And nothing stops an agent from merging its own work.

## Solution

A Herdr plugin on the operator's machine turns a Shaped Spec into stacked, reviewed task PRs without supervision. The Plannotator Inbox, where Decision Makers answer, runs alone on a VPS.

1. **Hand off.** Committing a spec as `shaped` on its shaping branch hands it off. That branch becomes the Parent Branch.
2. **Create tasks.** The plugin tracks one Task per Task Graph entry and opens each as a Herdr worktree workspace. Each Task gets its own branch and worktree, stacked on the Tasks it depends on. Each shaped commit hands off once, so task branches and later merges never start a second run.
3. **Implement and review.** CAO runs an Implementer, then a fresh Reviewer, inside that worktree.
4. **Publish or hold.**
   - Work that passes review is published as a task PR.
   - Work that stops becomes a Blocked Run. It is never pushed to GitHub. Its questions and patch go to the Plannotator Inbox on the VPS, where a Decision Maker answers them.
5. **Open the Parent PR.** Once every remaining Task has a PR, the plugin opens a draft Parent PR into `main`. It marks the Parent PR ready for review once the Parent Branch contains every remaining Task's reviewed work.

Agents and the plugin create and update PRs but never merge them. Humans merge every PR.

## User Stories

### Shaping and handoff

1. As a spec author, I want to discover and shape work on a dedicated branch, so that shaping never touches `main`.
2. As a spec author, I want committing `status: shaped` to be the only handoff, so that execution needs no separate approval.
3. As a spec author, I want the branch where I shaped the spec to become the Parent Branch automatically, so that I never have to record it.
4. As a spec author, I want specs in `draft` ignored, so that work in progress never starts execution.
5. As a spec author, I want every acceptance criterion to have a stable ID, so that Tasks can claim criteria unambiguously.
6. As a spec author, I want to declare a Task Graph in the spec frontmatter, with each Task's stable ID, title, dependencies, and the acceptance criteria it owns, so that the work splits into separately reviewable pieces.
7. As a spec author, I want each acceptance criterion to belong to exactly one Task, so that nothing is built twice or forgotten.
8. As a spec author, I want a Task Graph with an unknown dependency, a cycle, or a criterion owned by no Task or by several to start nothing, so that a malformed spec never produces partial work.
9. As a spec author, I want Herdr to show why a Task Graph was rejected, as a notification and a workspace of its own with the fixed label `{spec} · rejected` and a status pane carrying the reason and the remedy, so that I can fix the spec. A spec with no usable `slug` is rejected the same way. A shaped commit hands off once, so the author fixes a rejected spec by committing `status: draft` and then `status: shaped` again; the rejection message says so.
10. As a spec author, I want one Allowed File Scope for the whole spec, with no per-Task scope, so that shaping stays light.
11. As a spec author, I want the plugin to read every document from the Parent Branch at the shaped commit, so that execution uses exactly what I approved.

### Starting Tasks and stacking

12. As a Decision Maker, I want Tasks with no dependencies to start immediately from the shaped commit, so that independent work runs in parallel.
13. As a Decision Maker, I want a Task to start as soon as every dependency has passed review, without waiting for merges, so that work keeps moving while PRs wait for humans.
14. As a Decision Maker, I want a Task with one dependency to branch from that dependency's reviewed head, so that its PR shows only its own changes.
15. As a Decision Maker, I want a Task with several dependencies to branch from the first dependency's reviewed head and merge in the others, so that it starts with everything it needs.
16. As a Decision Maker, I want a conflict while merging dependencies to make that Task a Blocked Run, so that no agent resolves a conflict by guessing.
17. As an operator, I want each Task's branch, worktree, and Inbox thread named from its task ID, so that I can find any Task's work without a lookup table.
18. As an operator, I want CAO's terminal IDs treated as runtime-only, so that a retry never changes where a Task's work lives.
19. As an operator, I want every Task in its own worktree, so that parallel workers never overwrite each other's files.
20. As an operator, I want each worker run as a CAO step in the Task's worktree, never through CAO's own worktree feature, so that branches follow Ginflow's naming and stacking.
21. As an operator, I want harness CLIs (`claude`, `gemini`, `codex`) to be interchangeable workers chosen by CAO agent profiles in the repository's Ginflow config, so that I can switch harnesses without code changes.

### Implementation and review

22. As an Implementer, I want the spec plus my Task's ID, title, and acceptance criteria, so that I build only my Task.
23. As a Decision Maker, I want a fresh Reviewer for every review, so that it judges the diff without the Implementer's context.
24. As a Decision Maker, I want the Reviewer to check only the Task's acceptance criteria against the diff from the Task's base, so that each review stays focused.
25. As a Decision Maker, I want each Review Verdict tied to one commit and one spec revision, so that a stale verdict can never publish newer work.
26. As a Decision Maker, I want the Reviewer to return a verdict and never post or publish anything, so that only the plugin talks to GitHub and the Inbox.
27. As a Decision Maker, I want `defects` to send the Task back to the Implementer, up to the configured review-loop cap, so that ordinary mistakes get fixed without me.
28. As a Decision Maker, I want reaching a Decision Boundary to produce `escalate`, so that agents ask instead of guessing.
29. As a Decision Maker, I want running out of review loops to produce `loops_exhausted`, so that endless fix loops stop and come to me.
30. As a Decision Maker, I want the orchestrator to list commits made to the Parent Branch since the shaped commit, other than task PR merges, as Drift, and show it to the Reviewer for context, so that I can see work nobody reviewed.
31. As a Decision Maker, I want Drift to be reported without blocking anything, written into the task PR body from Git rather than from the Reviewer's reply, and resolved only by my explicit action, so that I decide what matters.

### Publishing

32. As a Decision Maker, I want a Task that passes review pushed and opened (or updated) as a task PR labelled `ready_to_merge`, so that I can see what is ready.
33. As a Decision Maker, I want a task PR to target:
    - the Parent Branch when the Task has no dependencies;
    - its dependency's branch when it has one;
    - the Parent Branch, with `Merge after:` and the dependency PRs listed in the body, when it has several;

    so that stacked PRs make the merge order explicit.
34. As a Decision Maker, I want PRs stacked on a dependency's branch retargeted to that dependency's base after the dependency's PR merges, so that the stack stays valid.
35. As a Decision Maker, I want `ready_to_merge` removed before a replacement head is published and whenever the spec changes, so that the label always describes reviewed code.
36. As a Decision Maker, I want PR bodies built from the repository's PR template, so that every task PR reads the same way.

### Blocked Runs and decisions

37. As a Decision Maker, I want a Blocked Run never pushed or opened as a PR, so that GitHub only ever shows work that passed review.
38. As a Decision Maker, I want every Blocked Run posted to its Task's own Inbox thread, so that each Task's decisions stay separate.
39. As a Decision Maker, I want that Inbox message to contain:
    - one question per open Decision Boundary; or
    - the unresolved defects or conflicting branches, with the choices *narrow the spec*, *fix it manually*, and *abandon*;

    so that I can decide without opening anything else.
40. As a Decision Maker, I want the Task's patch included in that message, so that I can judge the work in the Inbox.
41. As a Decision Maker, I want a retried send never to post the same Blocked Run twice, so that the Inbox stays clean.
42. As a Decision Maker, I want Tasks that depend on a Blocked Run to wait, so that nothing builds on undecided work.
43. As a Decision Maker, I want replies that answer no question treated as discussion, so that commenting never starts work.
44. As a Decision Maker, I want the plugin to act only once all questions in the latest Blocked Run message are answered, and only once per answered message, so that my answers never trigger duplicate work.
45. As a Decision Maker, I want decisions that clarify or narrow the current work recorded by the Scribe in the spec, on the Task's branch, so that the spec stays the durable record and is reviewed with the code.
46. As a Decision Maker, I want decisions that add work or widen the Allowed File Scope recorded as deferred in the current spec and written up as a draft Follow-up Spec, while the current Task restarts without that work, so that new scope never slips into the current PRs and the current Task is never left stuck.
47. As a Decision Maker, I want a Follow-up Spec to run only after I copy it onto its own shaping branch and mark it `shaped` there, with its own Task Graph, branches, and PRs, so that I control when new work starts and a task branch never becomes a Parent Branch.
48. As a Decision Maker, I want *fix it manually* to let me attach to the Task's worktree through Herdr, commit, and have the Review Gate run again, so that I can unblock small problems myself.
49. As a Decision Maker, I want *abandon* to resolve the thread, remove the worktree, and delete the unpublished branch, while each Task that directly depends on it becomes a Blocked Run for me to resolve (transitive dependents keep waiting), so that dropped work leaves nothing behind and no Task is stuck silently.
50. As a Decision Maker, I want a spec update to restart that Task from implementation, so that the new decision is built and reviewed.
51. As an operator, I want Blocked Run commits treated as disposable and recoverable by rerunning from the Shaped Spec, so that my machine needs no extra backup remote.

### Changing published work

52. As a Decision Maker, I want GitHub PR comments never to trigger agents, so that comments stay for humans.
53. As a Decision Maker, I want to request changes on a published Task by blocking it from Herdr, so that every agent change starts from a deliberate decision.
54. As a Decision Maker, I want blocking a published Task to remove `ready_to_merge`, ask in its Inbox thread, and hold every Task stacked on it, so that nothing builds on code I questioned.
55. As a Decision Maker, I want the fixed, re-reviewed head merged into each dependent Task's branch (never rebased), so that published branches never need a force-push.
56. As a Decision Maker, I want that reviewed head to become each dependent Task's new base, and each dependent Task reviewed again, so that its review still covers only its own changes.
57. As a Decision Maker, I want a conflict during that merge to make the dependent Task a Blocked Run, so that conflicts reach me.

### Parent PR and merging

58. As a Decision Maker, I want a draft Parent PR from the Parent Branch into `main`, opened once every Task that was not abandoned has an open `ready_to_merge` PR, so that the whole feature is visible early.
59. As a Decision Maker, I want the Parent PR to list every task PR and to be opened only once per spec, so that later task updates never create a second one.
60. As a Decision Maker, I want the plugin to mark the Parent PR ready for review only once the Parent Branch contains every remaining Task's latest reviewed head, so that an incomplete feature cannot be approved into `main`, even when a stacked task PR was merged into its dependency's branch instead of the Parent Branch.
61. As a Decision Maker, I want agents and the plugin never to merge any PR, task or Parent, so that a human merges every change.
62. As a repository maintainer, I want a ruleset on the default branch that requires approval from someone other than the last pusher and has no bypass actors, so that nothing reaches `main` without human approval.
63. As a repository maintainer, I want the plugin's token to belong to a separate bot account with the Write role and no Administration access, so that the bot can never approve its own Parent PR, and I can.
64. As a repository maintainer, I want the GitHub token used only by the plugin, never stored in the repository and never passed to CAO or workers, so that workers cannot publish.
65. As a Decision Maker, I want to set the spec to `completed` myself after merging the Parent PR, so that only humans write the frontmatter status.

### Hosts and operations

66. As an operator, I want only the Plannotator Inbox on the VPS, with Herdr, CAO, the worktrees, the workers, and the plugin on my own machine, and the plugin reaching the Inbox through a command I configure, because the Inbox's agent tools answer only on the machine it runs on.
67. As an operator, I want the Inbox window reachable only over an SSH tunnel or a tailnet, so that it never listens on a public port.
68. As an operator, I want access to the VPS Inbox to be the authorization boundary for Human Decisions, so that only Decision Makers can answer.
69. As an operator, I want each Task's Task Workspace to show its state (`WAITING`, `EXECUTING`/`REVIEWING`, `NEED_DECISION`, `RECONCILING`, `READY_TO_MERGE`) on a second sidebar line beside its fixed name, with the current step, review loop, and PR, and the spec's Parent PR state (`PARENT_PR_DRAFT`, `PARENT_PR_READY`), with a Herdr notification when a Task becomes a Blocked Run, so that I can see where everything stands.
69a. As an operator, I want clicking a Task Workspace to show a status pane and the latest Implementer, Reviewer, and Scribe agent tabs, so that I can see what the Task is doing and what each agent last did. Typing into an agent tab is access to the worktree, not a Human Decision: a commit made there runs the Review Gate only through *fix it manually* or, for published work, after the `block` action.
70. As an operator, I want runtime state derived from Git, the Inbox, and GitHub and never written into the frontmatter, so that the spec only holds human decisions.
71. As an operator, I want keybindings to attach a terminal to a Task's worktree, force a re-run, or block a Task, so that I can intervene without editing state.
72. As an operator, I want a merged Task's worktree removed, its Herdr workspace closed, and its Inbox thread resolved, so that finished work leaves nothing behind.
73. As an operator, I want each shaped commit to hand off exactly once, with task branches and branches that merely contain an earlier shaped commit ignored, so that the plugin never starts a second run of the same spec.
74. As an operator, I want a worker run that times out or fails in CAO to be retried on a later poll without starting a second copy, so that a flaky harness never duplicates work.
75. As an operator, I want a Reviewer reply with no parseable Review Verdict treated as `defects`, so that a malformed reply can never publish work.
76. As an operator, I want the plugin's few non-derivable values kept in a rebuildable file in its Herdr state folder, so that losing them costs a re-poll, not lost work.
77. As an operator, I want to set up the SSH connection to the VPS myself and give the plugin one Inbox command, such as `ssh <host> plannotator`, so that the plugin holds no hosts, keys, or connection options and works unchanged with an Inbox on my own machine.
78. As an operator, I want an unreachable Inbox to leave every Task's state unchanged and be retried on the next poll, so that a dropped connection never loses or duplicates a Blocked Run.

### Verification

79. As the maintainer, I want unit tests that mock CAO, GitHub, the Plannotator Inbox, and Herdr, so that every change is checked quickly and without accounts or model credits.
80. As the maintainer, I want an integration-check script I run by hand on my machine against the real CAO, a local Plannotator Inbox, Herdr, and a sandbox GitHub repository, printing a pass or fail line per check, so that I can confirm the real tools still fit before trusting the plugin.
81. As the maintainer, I want every implementation choice the spec does not settle listed under **Needs verification** in the PR description, so that I verify it before merging instead of finding it later.

## Implementation Decisions

### Components

- **Ginflow protocol files** live in the target repository and hold everything that is policy:
  - a workflow config mapping roles (Implementer, Reviewer, Scribe) to CAO agent profiles, plus `max_review_loops`;
  - role prompts for discover, shape, implement, review, and scribe;
  - templates for the discovery doc, the shaped spec, and the PR body.
- **Herdr plugin** on the operator's machine is the only coordinator. It is a thin adapter between Git, CAO, the Plannotator Inbox, GitHub, and Herdr's UI, with a target size of about 250 lines plus scripts. It polls every 60–120 seconds and derives each Task's state from Git, CAO, the Inbox, and GitHub on every poll. It is a Herdr plugin v1 (a `herdr-plugin.toml` manifest with actions, keybindings, and panes; the whole `herdr` CLI is its API). Herdr has no task objects, custom badges, or supervised daemons, so:
  - a Task is shown as a Task Workspace, a Herdr worktree workspace opened with `herdr worktree create` or `herdr worktree open`, labelled `{slug}/{task_id}`; the label never changes, because CAO finds the workspace by it. A Task keeps one Task Workspace for its whole life: a WAITING Task's worktree is opened on its branch at the shaped commit, and when it starts the plugin resets that worktree (`git -C <worktree> reset --hard <start>`) to its first dependency's reviewed head, then takes the other heads as before. The reset happens only while the branch is still at the commit it was opened at; a commit made there while waiting makes the Task a Blocked Run instead of being discarded;
  - CAO takes the first workspace in the whole Herdr session whose label matches, so before each step the plugin checks that exactly one workspace carries the Task's label and that it is the Task's own; otherwise the step goes without `session_name`, as when Herdr refuses;
  - the spec's Parent PR and a rejected spec follow the same pattern: a fixed label (`{slug} · Parent PR`, `{spec} · rejected`), the state in tokens, and a status pane with the PR link and checklist or the rejection reason;
  - the Scribe runs as a tab in the Task Workspace, in the Task's worktree, like the other roles;
  - when Herdr refuses to open a Task Workspace, the Task falls back to a plain git worktree and its steps go to CAO without `session_name` and with `teardown: true`, so CAO opens and closes its own workspace and the work goes on, just less visibly;
  - a Task's state, current step, review loop, and PR are workspace metadata tokens (`$state`, `$step`, `$loop`, `$pr`) set with `herdr workspace report-metadata` and shown on a second sidebar line through the operator's `[ui.sidebar.spaces] rows`; the workspace's first tab is a status pane the plugin refreshes each Poll; a Blocked Run also raises `herdr notification show`;
  - the poller runs as a long-lived plugin pane, or a systemd timer or launchd job that invokes the plugin's poll action; manifest startup hooks run once and exit, so they cannot poll;
  - the plugin's few non-derivable values (CAO job IDs, the latest agent tab's Herdr tab ID per role, used only to close that tab, Inbox cursors, the last answered message acted on, each Task's base) live in a rebuildable file under `HERDR_PLUGIN_STATE_DIR`, never a database. Losing a tab ID leaves one tab open until the workspace closes; it never changes where a Task's work lives. CAO's terminal IDs stay runtime-only: CAO records one only when its step completes, so a failed step's tab is found by its Herdr tab ID instead;
- **CAO** runs workers only, called over its HTTP API, with its Herdr terminal backend on the operator's default Herdr session (`terminal.backend = herdr`, `terminal.herdr_session = default`). Each worker run (Implementer, Reviewer, Scribe) is one `POST /terminals/run-step` with the role's agent profile and provider, a short prompt whose first line is `GINFLOW_STEP_DIR: <absolute path>` and which points at the full prompt in that step directory under the state directory, the Task's worktree as `working_directory`, the Task Workspace's label as `session_name`, `teardown: false`, `timeout` from `step_timeout_seconds`, and a caller-generated `job_id`. The agent opens as a tab inside the Task Workspace under CAO's own name (`{agent}-{4 hex}`), which it keeps while the step runs because CAO finds a running step's pane by that name; once the step settles, the plugin renames it after its role and attempt (`reviewer #2`). CAO's timeout is the only step timeout: a step past it settles as an error. The plugin keeps the latest tab per role, closes the older one when that role's next step starts, and closes them all with the workspace. Later polls read the step's state from `GET /handoff-results/{job_id}` (`running`, `completed`, or `error`). A worker's outcome is never read from CAO's `last_message`: every role writes `result.json` (`status` `done`, `question` or `error`, and a `summary`) and the Reviewer also writes its verdict, both in its step directory. A completed step without `result.json` failed; `question` is a Blocked Run on a Decision Boundary. The plugin never uses CAO's MCP `assign` tool, which only works from inside a CAO terminal, and never CAO's built-in worktree option, which names branches after CAO terminal IDs and cuts them from `HEAD`.
- **Plannotator Inbox** on the VPS is the only surface for Human Decisions. The plugin reaches it only through one configured **Inbox command**:
  - the operator sets it in the plugin's own configuration on their machine, not in the repository's Ginflow config, to a command that runs `plannotator` on the VPS (for example `ssh <host> plannotator`). Unset, it is the local `plannotator`. The plugin never configures SSH;
  - the plugin appends `inbox call <action> -` and pipes the action's JSON on stdin, so no JSON passes through a remote shell's quoting;
  - it uses `send_message`, `read_thread`, and `resolve_message`. Each call prints one JSON value and exits 0 (ok), 1 (refused, or the Inbox is off), or 2 (bad usage). Any other exit, such as SSH's 255, means the Inbox is unreachable: the poll changes no Task's state for that call and retries on the next poll. A send whose connection dropped after it landed is not posted twice, because the retry reuses its idempotency key;
  - attachments are file paths on the Inbox's machine, so the plugin sends nothing as an attachment: the patch travels in the message body.

  Workers never message the Inbox. Only answers the Decision Maker has sent count; a choice that is picked but not sent is ignored.
- **GitHub** receives only reviewed work. Through `gh` and the bot token, the plugin may:
  - push task branches and the Parent Branch;
  - open PRs, edit their base or body, and move a draft PR to ready;
  - add or remove the `ready_to_merge` label.

  It never merges and never approves.

### Plugin modules

- **Handoff detector.** Finds commits that set a spec to `shaped` and treats the branch carrying each one as its Parent Branch. Each shaped commit hands off once: task branches and any branch that only contains an already handed-off shaped commit are ignored. A spec whose shaped commit is carried only by the default branch is rejected, like a malformed Task Graph: shaping never happens on `main`.
- **Task Graph reader.** A deep, side-effect-free module. Input: the spec's frontmatter at the shaped commit. Output: the validated Tasks, or a rejection reason. It rejects:
  - unknown dependencies;
  - cycles;
  - acceptance criteria owned by no Task or by several;
  - duplicate task IDs;
  - task IDs that are not valid as one Git branch name component.
- **Stacker.** Given a Task and its dependencies' reviewed heads, creates the Task branch and worktree from the right base and opens it as a Herdr workspace, or reports a merge conflict. It also merges a re-reviewed dependency head into a dependent Task and records the new base.
- **CAO launcher.** Submits the Implementer, Reviewer, or Scribe step for a Task with the inputs listed below, and on later polls collects its result by job ID. A failed or timed-out step is retried on a later poll; a step still running is never started twice.
- **Verdict handler.** Turns a Review Verdict into one of: loop back, publish, or Blocked Run.
- **Publisher.** Handles task PRs (open or update, choose the base, retarget, set or clear `ready_to_merge`) and the Parent PR (open as a draft, then mark ready).
- **Inbox bridge.** Posts Blocked Runs, reads answers since a cursor, and resolves threads.
- **State provider.** Derives each Task's state from Git, the CAO step, the Inbox thread, and the PR, and reports it as the Task Workspace's metadata tokens and status pane.
- **Manual overrides.** Plugin actions bound to keybindings: attach a terminal to a Task's worktree, force a re-run, or block a Task.

### Contracts

- **Spec frontmatter** (human-written only):
  - `slug`;
  - `status`: `draft`, `shaped`, or `completed`;
  - `followup_count`;
  - `tasks`: a list of entries, each with `id`, `title`, optional `depends_on` (a list of task IDs), and `acceptance` (a list of acceptance criterion IDs).

  The Parent Branch is not stored. Runtime states are never written to the frontmatter.
- **Naming**, all derived from the slug and the task ID:
  - task branch: `feat/{slug}/{task_id}`;
  - worktree: one per Task, under the repository's worktrees directory, keyed by slug and task ID;
  - Inbox thread: `ginflow/{slug}/{task_id}`.

  A branch named `feat/{slug}` never exists, because Git cannot hold both it and `feat/{slug}/{task_id}`.
- **Task base**: the commit the Task branch started from. That is:
  - the shaped commit, for a Task with no dependencies;
  - the dependency's reviewed head, for a Task with one dependency;
  - the merge result, for a Task with several.

  After a dependency is re-reviewed, the base becomes that dependency's new reviewed head. Every review and every Inbox patch uses `{base}...HEAD`.
- **Implementer inputs**: the spec, the Task's ID, title, and acceptance criteria, and the implement prompt.
- **Reviewer inputs**:
  - the diff `{base}...HEAD`;
  - the Task's acceptance criteria;
  - the review prompt;
  - the Drift: commits on the Parent Branch since the shaped commit that are not task PR merges, as context only;
  - the current review loop number.
- **Review Verdict**: a delimited, machine-readable block the Reviewer writes to its `verdict` file in the step directory. It contains:
  - `verdict`: `pass`, `defects`, `escalate`, or `loops_exhausted`;
  - the commit and the spec revision it judged;
  - the defects found;
  - the Decision Boundaries hit.

  A reply with no parseable block counts as `defects`. The exact block format is chosen during implementation and recorded under **Needs verification** in its PR.
- **Inbox message for a Blocked Run**:
  - one question per open Decision Boundary; or, for `loops_exhausted` or a merge conflict, the defects or conflicting branches, with the choices *narrow the spec*, *fix it manually*, and *abandon*;
  - the patch `{base}...HEAD` as a fenced `diff` block in the message body, included whenever the Task has a base (so also for an abandoned dependency of a started Task and for a conflict on refresh), omitted only when the dependency merge never produced a base, and for `scribe_failed`. A patch longer than 200,000 characters is cut there as a safety cap; the message then ends the patch with a line saying it was truncated and which `git diff {base}...HEAD` to run in the worktree for the rest;
  - an idempotency key built from the spec revision, the task ID, and the commit with the Blocked Run's attempt number (`{commit}#{attempt}`), so a retried send reuses it while every new Blocked Run at the same commit is a new message.
- **Deciding when to act**: the plugin reads the thread from its last cursor (`after`, starting from the cursor `send_message` returned), always asking for the Blocked Run message itself (`message_id`), so an answer to it given later is still read. It acts when no question in the latest Blocked Run message is still open, and at most once per answered message.
- **Applying a decision**:
  - *clarify or narrow*: the Scribe updates the spec on the Task branch, and the Task restarts at implementation;
  - the Scribe's commit may change only files under `docs/shaped/`, must leave the current spec a valid Task Graph that still holds this Task, and any other spec it writes must stay `status: draft`. A commit that breaks this is reset and the Scribe runs again; after three, the Task becomes a Blocked Run of kind `scribe_failed`, with no patch;
  - *add scope*: the Scribe records the deferred work in the current spec on the Task branch and writes a draft Follow-up Spec; the Task restarts at implementation without that work. The Follow-up Spec runs only after a human copies it onto its own shaping branch and marks it `shaped` there;
  - *fix manually*: the human commits in the worktree, and the Review Gate runs again;
  - *abandon*: the plugin resolves the thread, removes the worktree, and deletes the unpublished branch. Tasks that depend on the Abandoned Task are not abandoned with it: each direct dependent (waiting, or started) becomes a Blocked Run of kind `dependency_abandoned`, posted once to its own Inbox thread. Transitive dependents keep waiting until their own dependency is resolved. The Decision Maker picks one of:
    - *abandon*: the dependent is abandoned too, and its own dependents go through the same flow;
    - *drop dependency*: the abandoned Task is removed from the dependent's dependencies, and the dependent is stacked on its remaining dependencies, or on the Parent Branch when it has none (a Task already started merges its remaining dependencies' reviewed heads and is reviewed again);
    - *follow-up*: the Scribe drafts a Follow-up Spec for the dependent's work, and the dependent is abandoned (its branch is kept, as it holds the draft).
    An abandoned or followed-up Task no longer counts toward Parent PR readiness.
- **Task PR**:
  - base: the Parent Branch (no dependencies), the dependency's branch (one dependency), or the Parent Branch with `Merge after: <PR URLs>` in the body (several dependencies);
  - `ready_to_merge` applies only to a reviewed head under the current Shaped Spec.
- **Parent PR**:
  - opened once per spec, as a draft, from the Parent Branch into `main`, after every Task that was not abandoned has an open `ready_to_merge` PR, or one a human already merged;
  - its body lists every task PR;
  - the plugin marks it ready for review once the Parent Branch contains every remaining Task's latest reviewed head. Checking containment, not PR merge states, also covers a stacked task PR merged into its dependency's branch. A task PR squash- or rebase-merged at its reviewed head counts once the commit GitHub's merge made (`mergeCommit`) is in the Parent Branch;
  - its state is shown in a Herdr workspace of its own per spec (`{slug} · Parent PR`; its label never changes, the draft/ready state is shown in tokens).

### Deployment and permissions

- The VPS runs only the Plannotator Inbox. Herdr, CAO, the worktrees, the workers, and the plugin run on the operator's machine. The operator sets up SSH access to the VPS and the plugin's Inbox command; the plugin holds no SSH configuration. The plugin polls only while that machine is on; because state is derived on every poll, it resumes where it stopped. The Inbox window listens only on loopback and is reached over an SSH tunnel or a tailnet. The Inbox is turned on once by a human, on the VPS.
- The GitHub credential is either a fine-grained token owned by a separate bot account with the Write role, or a GitHub App installed on the target repository, whose private key the plugin exchanges for a short-lived installation token each Poll ([ADR 0001](../adr/0001-github-app-installation-tokens-for-the-bot-identity.md)). Either can write Contents, Pull requests, and Issues on the target repository only, and has no Administration access. Only the plugin's GitHub calls see it; it is never committed to the repository or passed to CAO or worker environments. The operator may keep it, per repository, in the untracked `.ginflow/.env.local` ([ADR 0002](../adr/0002-project-config-in-an-untracked-ginflow-env-local.md)).
- A human admin creates, once, with their own `gh` login, a ruleset on the default branch:
  - deletion and non-fast-forward pushes blocked;
  - pull requests required, with one approval, stale approvals dismissed on push, and approval of the last push required;
  - no bypass actors.

  This guarantees human approval before anything reaches `main`. It does not technically block the bot from merging after a human approves, so "only humans merge" stays a plugin rule. Parent Branches stay unprotected, because the plugin pushes to them.

### Runtime roadmap

- Version one runs on plain Git worktrees and CAO.
- Scion is the next phase, to be evaluated as a replacement for CAO as the worker runtime (not a layer under it) if workers need host isolation or standard container toolchains. Ginflow's review gate, the Inbox bridge, and GitHub publishing stay in the plugin either way.

## Testing Decisions

### Unit tests: everything mocked

- **One seam: a single poll of the plugin's watcher, run as a real process.** Each test:
  - builds a temporary Git repository with a Parent Branch and a shaped spec, plus a local bare repository as `origin`, so pushes are real;
  - puts fake `gh` and `herdr` executables first on `PATH`, replaces the Inbox command with a mock module, and points the plugin at a fake CAO HTTP server on localhost. The fakes return scripted PR states and step results (`running`, `completed` with `result.json` and, for a Reviewer, a Review Verdict in the `verdict` file, `error`, or a timeout). The mock Inbox returns scripted thread states, including picked-but-unsent answers, can fail as unreachable, and records every action with its JSON. Every fake records every call;
  - runs one or more polls and checks only what is observable from outside:
    - branches and their commits;
    - worktrees;
    - pushed refs;
    - CAO steps submitted, with their agent profile, prompt, `working_directory`, and job ID;
    - Herdr workspaces opened or closed, state tokens and status panes, and notifications;
    - PRs created or edited (base, body, labels, draft state);
    - Inbox messages and their idempotency keys;
    - that no merge or approve call was ever made.
- **What makes a good test here.** Assert external behavior only, never internal function calls, log text, or module wiring. Every test is deterministic and builds its own repositories, so the suite runs in any order. No test needs network access, accounts, or model credits.
- **Scenarios to cover:**
  - a malformed Task Graph starts nothing: unknown dependency, cycle, criterion with zero or two owners, duplicate or invalid ID;
  - a shaped commit hands off once: pushing task branches or merging into another branch never starts a second run;
  - a Task with no dependencies starts from the shaped commit;
  - a Task with one dependency starts from its reviewed head and its PR targets that dependency's branch;
  - a Task with several dependencies merges them, and its PR targets the Parent Branch with `Merge after:`;
  - a dependency merge conflict produces a Blocked Run with no push;
  - `pass` publishes a PR with `ready_to_merge`; `defects` loops back; the loop cap produces `loops_exhausted`; `escalate` produces a Blocked Run; a reply with no parseable verdict counts as `defects`;
  - a CAO step still `running` is not started again; a failed or timed-out step is retried on a later poll;
  - a retried poll never sends the same Inbox message twice;
  - an unreachable Inbox changes no Task's state and is retried on the next poll; a send whose connection dropped after it landed is not posted twice;
  - the patch reaches the Inbox in the message body, never as an attachment;
  - a picked-but-unsent Inbox answer triggers nothing;
  - an answered Inbox thread applies exactly one decision of each kind: narrow, Follow-up Spec, fix manually, abandon;
  - dependent Tasks wait behind a Blocked Run, and each direct dependent of an abandoned Task becomes a `dependency_abandoned` Blocked Run, once, and its transitive dependents keep waiting;
  - blocking a published Task removes `ready_to_merge`, holds its dependents, then merges the new reviewed head into them without a force-push and re-reviews them;
  - a dependency PR merge retargets the PRs stacked on it;
  - Drift appears in the task PR body even when the Reviewer omits it, and blocks nothing;
  - the Parent PR opens as a draft once, then becomes ready only once the Parent Branch contains every remaining Task's reviewed head, including a stacked Task whose PR was merged into its dependency's branch;
  - no `gh` merge or approve call ever appears.
- **Prior art:** none. The repository has no code or tests yet.

### Integration check: a script the maintainer runs

- One script, run by hand on the operator's machine. It is never part of CI and never runs automatically, because it needs logged-in harnesses, the Inbox turned on, a bot token, and model credits.
- It uses a local Plannotator Inbox on the operator's machine, with the plugin's Inbox command left at the local `plannotator`. It never touches the VPS; the SSH hop is the operator's setup.
- Before doing anything, it checks its prerequisites and stops with a clear message if one is missing: `cao-server` reachable, `herdr` server running, the local Inbox turned on, `gh` logged in as the bot, and a sandbox GitHub repository configured.
- It drives one throwaway four-Task spec, a diamond (`a`; `b` and `c` each depending on `a`; `d` on `b` and `c`), through the real tools and prints one pass or fail line per check:
  - Herdr opens the Task's worktree workspace from a specific commit (`herdr worktree create --base` accepts a commit hash) and shows its state as tokens and a status pane under a fixed label;
  - CAO's `run-step` starts the configured harness in that worktree, and `handoff-results` returns its reply by job ID;
  - the plugin finds and parses a Review Verdict in the real `verdict` file;
  - a forced `escalate` posts one Inbox message; a re-run does not post it twice; a picked-but-unsent answer triggers nothing until it is sent;
  - every `pass` pushes the Task's reviewed commit to the sandbox repository and opens a task PR with `ready_to_merge`, targeting its one dependency's branch, else the Parent Branch (`d`'s PR says to merge `b` and `c` first);
  - stacked Tasks wait until their dependencies pass review, then start on their reviewed heads (`d` on both `b`'s and `c`'s); once every Task has passed, the Parent Branch is pushed and the draft Parent PR opens;
  - the default branch's active rules, read with the maintainer's own `gh` login, require a pull request with one approval, approval of the last push, and no bypass actors. The script never attempts a merge, not even one expected to fail.
- It cleans up the throwaway branches, worktrees, workspaces, Inbox thread, and PRs (task PRs and the Parent PR), unless asked to keep them for inspection.
- It saves the real tools' responses from its run. When one differs from what the unit-test mocks return, it says so, so the mocks can be updated.

### Clarifications are reported in the PR

- When an implementation needs a decision the spec does not settle, the implementing agent picks the safest option and keeps going. It lists each such decision in its PR description under **Needs verification**: what it chose, what the alternatives were, and how to check it.
- The maintainer verifies that list before merging. Nothing is settled by guessing silently.

## Out of Scope

- Scion, or any container isolation for workers (next phase).
- GitHub PR comments as a trigger for agents.
- Automatic merging of any PR, and merging the Parent PR into `main`.
- File scope per Task, or detecting overlapping changes between parallel Tasks before merge.
- Freezing the Parent Branch during execution; drift is only reported.
- Handling a Shaped Spec that is revised while its Tasks are already running; this belongs to a later gate.
- Configuring SSH to the VPS, or checking the SSH hop in the integration check; the operator owns both.
- Backing up Blocked Run commits anywhere other than their worktree on the operator's machine.
- Several VPSs, shared Inboxes, or Decision Makers identified by GitHub username.
- Automating discovery and shaping beyond the prompts and templates.

## Further Notes

- The design and vocabulary come from the repository's proposal and glossary. Use the glossary's terms (Shaped Spec, Parent Branch, Parent PR, Task Graph, Task, Follow-up Spec, Blocked Run, Review Verdict, Decision Maker, Human Decision) in code, tests, and PRs.
- No ADRs exist yet. Two decisions qualify, because each would be costly to reverse and would surprise a later reader:
  - keeping blocked work off GitHub, with decisions made in the Inbox on one VPS;
  - one stacked branch per Task, with the plugin owning branches instead of CAO.
- Where the plugin keeps the state it cannot derive is settled: a rebuildable file under `HERDR_PLUGIN_STATE_DIR`.
- Before first use:
  - turn the Inbox on, on the VPS (`plannotator inbox`);
  - set up SSH from the operator's machine to the VPS, set the plugin's Inbox command (for example `ssh <host> plannotator`), and confirm it reaches the VPS Inbox by running that command with `inbox status`;
  - create the bot account and its token;
  - apply the default-branch ruleset.


