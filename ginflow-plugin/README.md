# Ginflow Herdr plugin

Turns a Shaped Spec into reviewed task PRs. Spec: `docs/specs/ginflow-light-orchestrator.md`. Zero runtime dependencies; Node 20+.

Run: `herdr plugin link ginflow-plugin`, then open the `poller` pane (long-lived), or schedule `herdr plugin action invoke ginflow.orchestrator.poll` from a systemd timer or launchd job. Test: `node --test` from the repository root.

Configuration (environment, or `$HERDR_PLUGIN_CONFIG_DIR/config.json`): `GINFLOW_REPO`, `GINFLOW_CAO_URL`, `GINFLOW_INBOX_COMMAND`, `GINFLOW_GITHUB_TOKEN`, `GINFLOW_POLL_INTERVAL`, `GINFLOW_DEFAULT_BRANCH` (the Parent PR's base, default `main`). The token is passed only to `gh` and `git push`.

## Modules (`src/`)

One poll is `poll.js`: hand off, start Tasks, advance each Task, report its state. Each spec module owns one concern.

| Module | Spec module | Does |
| --- | --- | --- |
| `handoff.js` | Handoff detector | shaped commits, Parent Branch, hand off once |
| `task-graph.js` | Task Graph reader | frontmatter shape, branch-safe ids, graph rejections |
| `stacker.js` | Stacker | Task with no dependencies; one dependency (WAITING, base = reviewed head, PR base); several (`mergeDependencies`: first reviewed head, then `merge --no-ff` the others; a conflict is aborted and reported); `mergeReviewedHeads`: `merge --no-ff` of the dependencies' reviewed heads into a dependent's branch |
| `merge.js`, `cleanup.js` | Merge watcher | a merged task PR retargets stacked PRs, removes its worktree, closes its workspace, resolves its Inbox thread |
| `cao.js` | CAO launcher | `advanceStep`: submit, poll by job id, retry; runs the Scribe through it |
| `verdict.js` | Verdict handler | verdict block, `pass` publishes; `decide`: publish, loop back (`max_review_loops`, then `loops_exhausted`), Blocked Run |
| `inbox.js` | Inbox bridge | `createInbox` → `call(action, payload)` through the Inbox command, `postBlockedRun` (thread `ginflow/{slug}/{task_id}`, idempotency key, patch in the body); `InboxUnreachable`/`InboxRefused`; `read_thread`, `resolve_message` |
| `decisions.js` | Inbox bridge (reading) | a Blocked Run answered in the Inbox is applied once: Scribe (`reconciling`), fix manually (`manual`), abandon (`abandoning` → `abandoned`) |
| `attach.js` | Manual overrides | the `attach` action opens a terminal tab in the focused Task's worktree |
| `change.js` | Manual overrides, Stacker | the `block` and `rerun` actions (`bin/block.js`, `bin/rerun.js`) append a request that the next poll applies; `holdOrRefresh` holds a Task stacked on work that is not reviewed (WAITING, `ready_to_merge` off), `refreshTask` merges the re-reviewed heads into it (new base) and runs its Review Gate again |
| `blocked-run.js` | Blocked Run | `startBlockedRun` records, `postBlockedRun` retries each poll until the Inbox has it, then `NEED_DECISION` + Herdr notification; `dependency_conflict` (no patch); `change_requested` (a blocked published Task) and `dependency_conflict` on a refresh |
| `publisher.js` | Publisher | push, task PR, `ready_to_merge`; `syncParentBranch`, `findParentPR`, `openParentPR` (draft), `markParentPRReady`; `removeReadyLabel` |
| `parent-pr.js` | Publisher (Parent PR) | `syncParentPr` opens one draft Parent PR into `GINFLOW_DEFAULT_BRANCH` (default `main`) once every Task that was not abandoned has passed review, then marks it ready once origin's Parent Branch contains every such Task's `reviewedCommit` (`git merge-base --is-ancestor`) |
| `status.js` | State provider | EXECUTING, REVIEWING, READY_TO_MERGE, NEED_DECISION; RECONCILING; `PARENT_PR_DRAFT` / `PARENT_PR_READY`, shown in a Herdr workspace of its own per spec (`{slug} [PARENT_PR_DRAFT]`) |
| `herdr.js` | Herdr adapter | worktree workspace, status token and label, notification |
| `state.js` | State | JSON state file, poll lock |

Parent Branch drift lives in `drift.js`: fed to the Reviewer prompt and copied from the verdict into the PR body `{{drift}}` section.

Block and re-run: a request is a line in `requests.jsonl` in the state dir; a Task keeps `task.depHeads` (dependency id → the reviewed head its branch is built on), `task.held` while a Task it is stacked on is not reviewed, phase `refresh` (merge, then `task.resume` = `review` or `implement`), `task.refreshPending` while a refresh conflict is a Blocked Run, and `task.blockSeq`, which keeps the Inbox idempotency key of a later Blocked Run at the same commit new. A Blocked Run keeps `task.inboxThreadId`, `task.blocked` (`kind`, `commit`, `messageId`, `findings`) and phase `blocked`; the review loop keeps `task.loop` and `task.defects`. Applying a Human Decision keeps `task.decision` (`choice`, `answers`, `headBefore`) in phase `reconciling` / `manual` / `abandoning`; after the Scribe, `task.specCommit` names the commit whose spec the Task is built and reviewed against (`specContext` in `poll.js`; before that, the spec at the Task's base, so a stacked Task inherits its dependency's Scribe edits). `abandoned` is final: a dependent Task never leaves WAITING.

## Test seam (`testkit/`)

`createWorld()` builds a temp repo with a bare `origin`, fake `gh`/`herdr`/`plannotator` first on `PATH`, and a fake CAO HTTP server (`fake-cao.js`). `world.poll()` runs the watcher once as a real process. Script outcomes with `world.cao.queue(...)` (use `implementer()` and `reviewer(verdict)` from `world.js` to play workers), `world.script('plannotator.json', ...)`, and `world.script('herdr-failures.json', [...])`. The fake `plannotator` keeps sent messages by idempotency key (`world.inboxMessages()`); script `{ unreachable: true }`, `{ dropAfterLanding: true }` or `{ refused: true }` in `plannotator.json`. Read results with `world.branches()`, `originRefs()`, `worktrees()`, `workspaces()`, `prs()`, `inboxCalls()`, `ghCalls()`, `cao.requests`. The world strips every ambient `HERDR_*`, `GH_*`, `GITHUB_*` variable so tests never reach real tools.

## Integration check (by hand, never CI)

`node ginflow-plugin/bin/integration-check.js --help`. It drives one throwaway one-Task spec through the real `cao-server`, a local Plannotator Inbox, Herdr and a sandbox GitHub repository (`GINFLOW_SANDBOX_REPO`, bot token in `GINFLOW_GITHUB_TOKEN`), prints one PASS/FAIL line per check, saves the real tools' responses (`DIFF` lines say which differ from the unit-test mocks in `testkit/`), and cleans up unless `--keep`. `--prereqs-only` checks prerequisites and stops. It never attempts a merge. Its pure parts (`src/integration-check.js`) are unit-tested; the script itself costs model credits and is never run by `node --test`.
