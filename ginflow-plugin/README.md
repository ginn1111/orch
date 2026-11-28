# Ginflow Herdr plugin

Turns a Shaped Spec into reviewed task PRs. Spec: `docs/specs/ginflow-light-orchestrator.md`. Zero runtime dependencies; Node 20+.

Run: `herdr plugin link ginflow-plugin`, then open the `poller` pane (long-lived), or schedule `herdr plugin action invoke ginflow.orchestrator.poll` from a systemd timer or launchd job. Test: `node --test` from the repository root.

Configuration (environment, or `$HERDR_PLUGIN_CONFIG_DIR/config.json`): `GINFLOW_REPO`, `GINFLOW_CAO_URL`, `GINFLOW_INBOX_COMMAND`, `GINFLOW_GITHUB_TOKEN`, `GINFLOW_POLL_INTERVAL`. The token is passed only to `gh` and `git push`.

## Modules (`src/`)

One poll is `poll.js`: hand off, start Tasks, advance each Task, report its state. Each spec module owns one concern; later tickets extend the named module.

| Module | Spec module | Ticket #2 implements | Extended by |
| --- | --- | --- | --- |
| `handoff.js` | Handoff detector | shaped commits, Parent Branch, hand off once | |
| `task-graph.js` | Task Graph reader | frontmatter shape, branch-safe ids, graph rejections (#3) | #3 graph rejections (done) |
| `stacker.js` | Stacker | Task with no dependencies; #5: one dependency (WAITING, base = reviewed head, PR base); #6: several (`mergeDependencies`: first reviewed head, then `merge --no-ff` the others; a conflict is aborted and reported) | #9 |
| `merge.js` | | #5: a merged task PR retargets stacked PRs, removes its worktree, closes its workspace, resolves its Inbox thread | |
| `cao.js` | CAO launcher | `advanceStep`: submit, poll by job id, retry | #4, #7 (Scribe) |
| `verdict.js` | Verdict handler | verdict block, `pass` publishes | #4 `decide`: publish, loop back (`max_review_loops`, then `loops_exhausted`), Blocked Run |
| `inbox.js` | Inbox bridge | #4: `createInbox` → `call(action, payload)` through the Inbox command, `postBlockedRun` (thread `ginflow/{slug}/{task_id}`, idempotency key, patch in the body); `InboxUnreachable`/`InboxRefused` | #7, #9 `read_thread`, `resolve_message` |
| `blocked-run.js` | Blocked Run | #4: `startBlockedRun` records, `postBlockedRun` retries each poll until the Inbox has it, then `NEED_DECISION` + Herdr notification | #6: `dependency_conflict` (no patch); #9 starts Blocked Runs of its own |
| `publisher.js` | Publisher | push, task PR, `ready_to_merge` | #5, #8, #9 |
| `status.js` | State provider | EXECUTING, REVIEWING, READY_TO_MERGE, NEED_DECISION | #5, #7, #8 |
| `herdr.js` | Herdr adapter | worktree workspace, status token and label, notification | |
| `state.js` | | JSON state file, poll lock | |

Parent Branch drift (#10) lives in `drift.js`: fed to the Reviewer prompt and copied from the verdict into the PR body `{{drift}}` section.

Manual overrides (#9) are not present yet. A Blocked Run keeps `task.inboxThreadId`, `task.blocked` (`kind`, `commit`, `messageId`, `cursor`) and phase `blocked`; the review loop keeps `task.loop` and `task.defects`.

## Test seam (`testkit/`)

`createWorld()` builds a temp repo with a bare `origin`, fake `gh`/`herdr`/`plannotator` first on `PATH`, and a fake CAO HTTP server (`fake-cao.js`). `world.poll()` runs the watcher once as a real process. Script outcomes with `world.cao.queue(...)` (use `implementer()` and `reviewer(verdict)` from `world.js` to play workers), `world.script('plannotator.json', ...)`, and `world.script('herdr-failures.json', [...])`. The fake `plannotator` keeps sent messages by idempotency key (`world.inboxMessages()`); script `{ unreachable: true }`, `{ dropAfterLanding: true }` or `{ refused: true }` in `plannotator.json`. Read results with `world.branches()`, `originRefs()`, `worktrees()`, `workspaces()`, `prs()`, `inboxCalls()`, `ghCalls()`, `cao.requests`. The world strips every ambient `HERDR_*`, `GH_*`, `GITHUB_*` variable so tests never reach real tools.

## Integration check (by hand, never CI)

`node ginflow-plugin/bin/integration-check.js --help`. It drives one throwaway one-Task spec through the real `cao-server`, a local Plannotator Inbox, Herdr and a sandbox GitHub repository (`GINFLOW_SANDBOX_REPO`, bot token in `GINFLOW_GITHUB_TOKEN`), prints one PASS/FAIL line per check, saves the real tools' responses (`DIFF` lines say which differ from the unit-test mocks in `testkit/`), and cleans up unless `--keep`. `--prereqs-only` checks prerequisites and stops. It never attempts a merge. Its pure parts (`src/integration-check.js`) are unit-tested; the script itself costs model credits and is never run by `node --test`.
