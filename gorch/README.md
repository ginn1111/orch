# Ginflow Herdr plugin

Turns a Shaped Spec into reviewed task PRs. Spec: `docs/specs/ginflow-light-orchestrator.md`. Zero runtime dependencies; Node 20+.

## Prerequisites

- Node 20+ (no npm dependencies).
- Herdr 0.8.0 or later, running (`herdr status server` says running).
- `cao-server` reachable (default `http://localhost:9889`), with the agent profiles named in the role config (`~/.config/gorch/workflow.yaml`, overridden by a committed `.ginflow/workflow.yaml`) installed.
- Plannotator Inbox turned on (`plannotator inbox`; on a VPS, reach it through `GINFLOW_INBOX_COMMAND`).
- `gh` installed, and a GitHub bot with write access: a token (`GINFLOW_GITHUB_TOKEN`) or a GitHub App (`GINFLOW_GITHUB_APP_ID` and `GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH`).
- The target repository contains `.ginflow/` (prompts, templates, optionally `workflow.yaml`).

## Usage

0. Install with the [one-line installer](../README.md#installation) or run `npm run setup` from an existing checkout. Run `gorch doctor` to check the machine, then `gorch init <target-repo>` for each repository. See [USAGE.md → Setup](USAGE.md#setup).
1. Configure: `GINFLOW_REPO`, `GINFLOW_GITHUB_TOKEN`, and `GINFLOW_CAO_URL` / `GINFLOW_INBOX_COMMAND` if not the defaults (or the same keys in `$HERDR_PLUGIN_CONFIG_DIR/config.json`).
2. Check: the doctor, `node gorch/bin/integration-check.js --prereqs-only` (also needs `GINFLOW_SANDBOX_REPO`); see [USAGE.md → Doctor](USAGE.md#doctor).
3. Link and start polling: `herdr plugin link gorch`, then `herdr plugin pane open --plugin gorch --entrypoint poller` (or schedule `herdr plugin action invoke gorch.poll` from launchd / systemd).
4. On a branch other than `main`, write `docs/shaped/{slug}.md` from `.ginflow/templates/shaped.md` and commit it with `status: shaped`.
5. Watch each Task's Herdr workspace; answer `NEED_DECISION` in the Inbox; merge `READY_TO_MERGE` PRs on GitHub, then the Parent PR.

Full operator guide: [USAGE.md](USAGE.md). Test: `node --test` from the repository root.

## Behaviour notes

Rejected specs: a shaped commit hands off once, and a rejection (malformed Task Graph, missing or unusable `slug`, shaped on the default branch) is recorded for that commit. Herdr shows the reason in a `{spec} · rejected` workspace (fixed label, status pane with the reason and the remedy) and a notification. Keeping `status: shaped` and fixing the file does not hand it off again: commit `status: draft`, then commit `status: shaped` again (the draft commit makes the later shaped commit a new handoff).

Keybindings: the manifest declares the `poller` pane and the `poll`, `attach`, `block` and `rerun` actions. It declares no keybindings: nothing in this repository or the installed `herdr` documents a manifest keybinding table, and the only keybinding form seen is the operator's own `[[keys.command]]` entry in Herdr's `config.toml` (`type = "plugin_action"`). The examples in `herdr-plugin.toml` therefore stay comments for the operator to copy; a guessed manifest schema could break loading the plugin.

Patches in Inbox messages are `{base}...HEAD` whenever the Task has a base, capped at 200 000 characters (`cappedDiff`); a cut patch ends with a line saying it was truncated and which `git diff` to run for the rest.

Configuration (highest first: the untracked project file `<repo>/.ginflow/.env.local` with the same names as the variables, the environment, `$HERDR_PLUGIN_CONFIG_DIR/config.json`): `GINFLOW_REPO`, `GINFLOW_CAO_URL`, `GINFLOW_INBOX_COMMAND`, `GINFLOW_GITHUB_TOKEN` or `GINFLOW_GITHUB_APP_ID` + `GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH`, `GINFLOW_POLL_INTERVAL`, `GINFLOW_DEFAULT_BRANCH` (the Parent PR's base, default `main`). The token is passed only to `gh` and `git push`; with a GitHub App it is an installation token minted each Poll (`github-app.js`), and the key is read from its file only.

## Modules (`src/`)

One poll is `poll.js`: hand off, start Tasks, advance each Task, report its state. It only sequences; a Task's phases live in `task-lifecycle.js` and its place on its dependencies in `stacker.js`. Each spec module owns one concern.

| Module | Spec module | Does |
| --- | --- | --- |
| `handoff.js` | Handoff detector | shaped commits, Parent Branch, hand off once (`poll.js` rejects a spec shaped on the default branch) |
| `task-graph.js` | Task Graph reader | frontmatter shape, branch-safe ids, graph rejections |
| `spec.js` | Task Graph reader | `createSpecs(git, state, configDir)` (`ctx.specs`): `shaped(handoff)`, the Task Graph as shaped; `ofTask(task)`, the spec a Task is built and reviewed against (`specCommit`, else its base, else the shaped commit), its definition, criteria, protocol and spec revision; every Git read once per poll |
| `task-lifecycle.js` | State provider, Task phases | a Task's identity, from a `{ slug, taskId }` ref (`taskRef`, `taskKey`, `taskBranch`, `taskWorktree`); one `PHASES` table (Herdr state, deciding, stacked, rerunnable per phase); its record and every change of phase (`begin`, `loopBack`, `publish`, `block`/`postBlock`, `decisionTaken`, `scribeRecorded`, `manualFixed`, `rerun`, `hold`, `startRefresh`/`refreshed`, `merged`, ...); the invariants: `ready_to_merge` comes off before anything is marked, every Blocked Run is a new Inbox message (`blockSeq`, the `attempt` in its idempotency key), a Human Decision restarts the review loop and goes through `refresh` while a dependency merge is pending; EXECUTING, REVIEWING, READY_TO_MERGE, WAITING, NEED_DECISION, RECONCILING (`reportTaskState`) |
| `stacker.js` | Stacker | `startTasks`: a Task with no dependencies at the shaped commit, with dependencies WAITING until all have passed review, then on their reviewed heads; `followDependencies`: hold a Task stacked on work that is not reviewed, then take the re-reviewed heads (new base, Review Gate again); `takePublishedBranch`: before a published Task is reviewed again, merge origin's copy of its branch (a stacked PR a human merged into it) so the push stays a fast-forward, a conflict is a Blocked Run; `pullRequestTarget` (dependency branch, or Parent Branch with `Merge after:`). Taking the heads is one operation: the commit holding every head (`merge-tree`), then a fast-forward or a `--no-ff` merge; a conflict is aborted and becomes a Blocked Run |
| `merge.js`, `cleanup.js` | Merge watcher | a merged task PR (recording `mergeCommit` and `mergedHead`) retargets stacked PRs, removes its worktree, closes its workspace, resolves its Inbox thread; `cleanup.js` also owns the agent tab lifecycle: `task.tabs` keeps the latest tab per role (Herdr tab id), `closeRoleTab` runs before the role's next step, `closeAgentTabs` on re-run, and a tab that fails to close is logged, never fatal |
| `cao.js` | CAO launcher | `advanceStep`: submit, poll by job id, retry; runs the Scribe through it; `describeStep` log line |
| `prompts.js` | CAO launcher (requests) | the Implementer's, Reviewer's (diff from the Task's base, Parent Branch drift) and Scribe's CAO requests |
| `verdict.js` | Verdict handler | verdict block, `pass` publishes; `decide`: publish, loop back (`max_review_loops`, then `loops_exhausted`), Blocked Run |
| `inbox.js` | Inbox bridge | `createInbox` → `call(action, payload)` through the Inbox command, `postBlockedRun` (thread `ginflow/{slug}/{task_id}`, idempotency key, patch in the body, returns the cursor); `InboxUnreachable`/`InboxRefused` (exit 1 or 2); `read_thread`, `resolve_message` |
| `blocked-run.js` | Blocked Run | what a Blocked Run asks (`BLOCKED_KINDS`, summary per kind, patch `{base}...HEAD` unless `patch: false` (`scribe_failed`) or the Task has no base) and `sendBlockedRun`; `dependencyConflictBlock` and `blockWithoutPatch` |
| `decisions.js` | Inbox bridge (reading) | reads the thread from `task.blocked.cursor` (`after`, plus the Blocked Run message by `message_id`); a Blocked Run answered in the Inbox is applied once: Scribe (`reconciling`, commit checked, `scribe_failed` after 3 rejected commits), fix manually (`manual`), abandon (`abandoning` → `abandoned`); each Task directly stacked on an abandoned Task becomes a `dependency_abandoned` Blocked Run (`blockDependents` in `stacker.js`) with the choices Abandon, Drop dependency (`task.droppedDeps`; restack on the remaining dependencies or the Parent Branch) and Follow-up (Scribe drafts the Follow-up Spec, then the Task is abandoned, branch kept) |
| `attach.js` | Manual overrides | the `attach` action opens a terminal tab in the focused Task's worktree |
| `radar-pane.js`, `radar.js`, `radar/` | Interactive watcher loop. `radar-pane.js` runs one child poll at a time, reads state every five seconds and on poll completion, resolves Shaped Spec details and focuses Task Workspaces, and feeds JSON snapshots (fd 3) to the Ratatui renderer in `radar/` (Rust crate `gorch-radar`, built with `npm run radar:build`), which owns the terminal, the animation, keys and mouse and answers with events (fd 4). `radar.js` keeps the Task to ring mapping (`contacts`, `select`). `GINFLOW_RADAR_BIN` overrides the binary. Redirected loops retain text logs. |
| `status.js` | the status pane: the first tab of every Task Workspace runs it (`status.js slug/task_id --watch`), read-only, redrawn every few seconds from the state file and Git |
| `change.js` | Manual overrides | the `block` and `rerun` actions (`bin/block.js`, `bin/rerun.js`) append a request that the next poll applies (`change_requested` Blocked Run, or a re-run) |
| `publisher.js` | Publisher | push, task PR (`{ url, number }`), `ready_to_merge`; `syncParentBranch`, `findParentPR`, `openParentPR` (draft), `markParentPRReady`; `removeReadyLabel` |
| `parent-pr.js` | Publisher (Parent PR) | `syncParentPr` opens one draft Parent PR into `GINFLOW_DEFAULT_BRANCH` (default `main`) once every Task that was not abandoned has passed review (open or merged PR), then marks it ready once origin's Parent Branch contains every such Task's `reviewedCommit`, or the `mergeCommit` of its PR merged at that head (squash, rebase); `PARENT_PR_DRAFT` / `PARENT_PR_READY` as the state token of a Herdr workspace of its own per spec (label `{slug} · Parent PR`, status pane with the PR link and the Tasks) |
| `herdr.js` | Herdr adapter | worktree workspace, `reportTokens` (several workspace tokens at once), notification |
| `github-app.js` | GitHub App bot | `appJwt` (signs with the private key), `installationToken` (cached, scoped to one repository), `withInstallationToken` (config with `githubToken` set, per Poll) |
| `git.js` | Git adapter | `run`, `try`, `lines`, `isAncestor`, `cappedDiff` (the 200 000-character cap for prompts and Inbox patches), `show`, `patchIds`, `mergeTree` (conflicts as data), `commitTree` (same inputs, same commit), `push`/`fetch` with the bot's credentials |
| `state.js` | State | JSON state file, poll lock |
| `protocol.js` | Protocol | the prompts and templates at the shaped commit; the role config, the global `<configDir>/workflow.yaml` with the committed `.ginflow/workflow.yaml` on top (`mergeWorkflow`, ADR 0004) |
| `install.js` | Installer | the steps of `bin/install.js` (`plugin`, `init`): tool checks, the Herdr link decision, skill links, `copyMissing` (never overwrites), the `.env.local` additions |

Drift (GLOSSARY.md) lives in `drift.js`: origin's Parent Branch is fetched, then the list is shown to the Reviewer for context and written from Git into the PR body `{{drift}}` section; the Review Verdict carries no drift. Task PR merges are not drift: merge commits, squash commits titled `[{slug}/{task}]`, and (while the task branch exists) commits whose `git patch-id` matches a task branch commit, i.e. rebase merges.

Drift is never merged into a Task branch by the orchestrator. When a Task collides with drift (a conflict on its PR, or a Parent Branch that breaks after merging it), resolve it explicitly:

1. Block the Task (`block` action): `ready_to_merge` comes off and its dependents are held.
2. Answer *fix it manually* in its Inbox thread, then open its worktree with the `attach` action.
3. In the worktree: `git fetch origin && git merge origin/<parent-branch>`, resolve, `git commit`. A merge never needs a force-push.
4. The next poll runs the Review Gate again and updates the PR.

If the drift makes the spec itself wrong, answer *narrow the spec* or ask for a Follow-up Spec instead of fixing by hand.

Block and re-run: a request is a line in `requests.jsonl` in the state dir; a Task keeps `task.depHeads` (dependency id → the reviewed head its branch is built on), `task.held` while a Task it is stacked on is not reviewed, phase `refresh` (merge, then `task.resume` = `review` or `implement`), `task.refreshPending` while a dependency conflict is a Blocked Run, and `task.blockSeq`, which makes every Blocked Run a new Inbox message (idempotency key `{commit}#{blockSeq}`). A Blocked Run keeps `task.inboxThreadId`, `task.blocked` (`kind`, `commit`, `messageId`, `cursor`, `findings`) and phase `blocked`; the review loop keeps `task.loop` and `task.defects`. Applying a Human Decision keeps `task.decision` (`choice`, `answers`, `headBefore`) in phase `reconciling` / `manual` / `abandoning`; after the Scribe, `task.specCommit` names the commit whose spec the Task is built and reviewed against (`ctx.specs.ofTask`; before that, the spec at the Task's base, so a stacked Task inherits its dependency's Scribe edits). `abandoned` is final: a dependent Task never leaves WAITING. A merged Task keeps `task.mergedInto`, `task.mergeCommit` and `task.mergedHead`.

## Test seam (`testkit/`)

`createWorld()` builds a temp repo with a bare `origin`, fake `gh`/`herdr`/`plannotator` first on `PATH`, and a fake CAO HTTP server (`fake-cao.js`). `world.poll()` runs the watcher once as a real process. Script outcomes with `world.cao.queue(...)` (use `implementer()` and `reviewer(verdict)` from `world.js` to play agent runs), `world.script('plannotator.json', ...)`, and `world.script('herdr-failures.json', [...])`. The fake `plannotator` keeps sent messages by idempotency key (`world.inboxMessages()`) and honours `read_thread`'s `after` and `message_id`; script `{ unreachable: true }`, `{ dropAfterLanding: true }`, `{ refused: true }` or `{ badUsage: true }` in `plannotator.json`. A human merging a task PR is `world.mergeOnGithub(number, { method })` (`merge`, `squash` or `rebase`). Read results with `world.branches()`, `originRefs()`, `worktrees()`, `workspaces()`, `prs()`, `inboxCalls()`, `ghCalls()`, `cao.requests`. The world strips every ambient `HERDR_*`, `GH_*`, `GITHUB_*` variable so tests never reach real tools.

## Integration check (by hand, never CI)

`node gorch/bin/integration-check.js --help`, or `gorch integration` to run it in a container that holds every real tool (see [USAGE.md → Running it in Docker](USAGE.md#running-it-in-docker)). It drives one throwaway four-Task diamond spec (`a`; `b` and `c` stacked on `a`; `d` on `b` and `c`) through the real `cao-server`, a local Plannotator Inbox, Herdr and a sandbox GitHub repository (`GINFLOW_SANDBOX_REPO`, bot token in `GINFLOW_GITHUB_TOKEN`). It pushes every Task branch to the sandbox, checks each task PR's target (`b`, `c` into `a`'s branch; `a`, `d` into the Parent Branch), the stacked bases, and the draft Parent PR. It prints one PASS/FAIL line per check, saves the real tools' responses (`DIFF` lines say which differ from the unit-test mocks in `testkit/`), and cleans up unless `--keep`. `--prereqs-only` checks prerequisites and stops. It never attempts a merge. Its pure parts (`src/integration-check.js`) are unit-tested; the script itself costs model credits and is never run by `node --test`.
