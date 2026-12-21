# Using the gorch plugin

The gorch plugin turns a Shaped Spec into stacked, reviewed task PRs. It runs on the operator's machine, inside Herdr, together with the CAO server and the agents CAO starts. Only the Plannotator Inbox runs on a VPS. The plugin never merges anything: humans merge every PR on GitHub.

## Who runs what

| Piece | Runs where | Started by | Role |
| --- | --- | --- | --- |
| Herdr + gorch plugin | operator machine | operator | runs one Poll every `pollIntervalSeconds` (default 90) and coordinates everything |
| CAO server (`cao-server`) | operator machine, default `http://localhost:9889` | operator | runs agents |
| Implementer / Reviewer / Scribe agents | operator machine, inside the Task's worktree | CAO, on the plugin's request | edit and commit; the Reviewer returns a Review Verdict |
| Plannotator Inbox | VPS | a human, once (`plannotator inbox`) | holds Blocked Runs; Decision Makers answer there |
| GitHub | – | – | receives reviewed work only; humans merge |

```mermaid
flowchart LR
  you[Operator] -->|"commit status: shaped"| repo[(Git repo)]
  you -->|"poller pane / actions"| herdr[Herdr]
  herdr -->|"node bin/watcher.js loop"| plugin[gorch plugin]
  plugin -->|"branches + worktrees"| repo
  plugin -->|"POST /terminals/run-step<br/>GET /handoff-results/{job_id}"| cao["CAO server"]
  cao -->|"agent in worktree"| agent["Implementer / Reviewer / Scribe"]
  agent -->|"edit + commit"| repo
  plugin -->|"Blocked Runs, answers"| inbox[Plannotator Inbox on VPS]
  plugin -->|"push, PRs (bot token)"| gh[GitHub]
```

## Where CAO fits

- One agent run is one CAO step: `POST {GINFLOW_CAO_URL}/terminals/run-step` with a plugin-generated `job_id`, the `agent`, the `provider`, the `prompt`, `working_directory` set to the Task's worktree and `timeout` set to `step_timeout_seconds`.
- The plugin stops waiting after `submitGraceMs` (default 5000, env `GINFLOW_SUBMIT_GRACE_MS`) and collects the result on later Polls from `GET /handoff-results/{job_id}`. A running step is never started twice; a failed one is retried on a later Poll.
- Roles map to CAO agent profiles in the role config, `workflow.yaml`: `roles.implementer`, `roles.reviewer` and `roles.scribe`, each with an `agent` and a `provider`, plus `max_review_loops` and `step_timeout_seconds`. The base is the operator's global `~/.config/gorch/workflow.yaml` (`GORCH_CONFIG_DIR`, else `$XDG_CONFIG_HOME/gorch`), read once per Poll; a `.ginflow/workflow.yaml` committed at the shaped commit overrides it key by key, each role replaced whole ([ADR 0004](../docs/adr/0004-global-role-config-read-at-run-time.md)). The installer seeds the global file with `ginflow-implementer`, `ginflow-reviewer` and `ginflow-scribe`, `max_review_loops: 3` and `step_timeout_seconds: 3600`, and installs their profiles (`~/.config/gorch/agents/*.md`, model and provider in the frontmatter) into CAO with `cao install`. Rerun `node gorch/bin/install.js plugin` after editing a profile.
- The plugin never uses CAO's `assign` or `use_worktree`, and never sends environment variables or the GitHub token to CAO.

## Prerequisites

- Node 20+.
- Herdr 0.8.0 or later, running (`herdr status server` says running).
- `cao-server` reachable at `GINFLOW_CAO_URL`, with CAO's Herdr terminal backend on Herdr's default session, so every step opens as a tab in its Task Workspace:
  ```sh
  cao config set terminal.backend herdr
  cao config set terminal.herdr_session default
  cao config get terminal.backend   # "herdr"
  ```
  These are global CAO settings (`settings.json`, see `cao config path`), and the Herdr backend is experimental in CAO 2.5.5. **Restart `cao-server` after changing them, and only when no Task is EXECUTING or REVIEWING**: a restart loses a step in progress, and its Task then errors and retries. Check the Herdr workspaces' labels first, too: CAO resolves the session name by exact label, so a leftover workspace carrying a Task's label (a kept sandbox run) makes that Task's steps run without a tab.
- The Plannotator Inbox turned on (`plannotator inbox`), and an Inbox command that reaches it.
- `gh` installed.
- A GitHub bot with write access to the target repository: a bot account's token, or a GitHub App installed on the repository (Contents, Pull requests and Issues write) with its private key in a file. The plugin finds the installation from `origin`, mints a one-hour installation token scoped to the repository, and renews it as needed.
- The target repository contains `.ginflow/`: the `implement`, `review` and `scribe` prompts and the templates, and optionally its own `workflow.yaml`.

## Setup

The [one-line installer](../README.md#installation) links `~/.local/bin/gorch` for your user, then runs `gorch plugin`. If plugin setup stops, `gorch doctor` is already available. Fix the missing prerequisites and rerun `gorch plugin`. From an existing orch checkout, the commands are:

```sh
npm run setup               # once per machine: install the plugin and link ~/.local/bin/gorch
gorch doctor                # machine prerequisites and installation advice
gorch init <target-repo>    # per repository: .ginflow/ prompts and templates, .gitignore, .env.local, then the doctor
```

Together these do steps 1, 2 and 5 below and link the `gorch-shape` skill. They keep your existing files and settings.

`init` asks for the settings `.ginflow/.env.local` lacks when run on a terminal; `--cao-url`, `--inbox-command`, `--app-id` with `--app-key`, or `--token-stdin` answer without asking. Its doctor runs the same checks as the [integration check](#doctor), read-only, against the target repository instead of a sandbox. `gorch init --help` lists all options.

1. Configure the plugin. Highest first: the project file `<repo>/.ginflow/.env.local`, the environment, `$HERDR_PLUGIN_CONFIG_DIR/config.json`, the defaults. The project file is the operator's, per repository, and must stay untracked: add `.ginflow/.env.local` to `.gitignore` and `chmod 600` it; the plugin warns when it holds credentials and is readable by others or not ignored by git.

   | Env var | `config.json` key | Default | Meaning |
   | --- | --- | --- | --- |
   | `GINFLOW_REPO` | `repo` | current directory | target repository |
   | `GINFLOW_CAO_URL` | `caoUrl` | `http://localhost:9889` | CAO server |
   | `GINFLOW_INBOX_COMMAND` | `inboxCommand` | `plannotator` | command reaching the Inbox (e.g. an ssh wrapper to the VPS) |
   | `GINFLOW_GITHUB_TOKEN` | `githubToken` | – (falls back to `GH_TOKEN` / `GITHUB_TOKEN`) | bot token, given only to `gh` and `git push` |
   | `GINFLOW_GITHUB_APP_ID` | `githubAppId` | – | GitHub App bot: the App's ID. Use with the key path, instead of a token (both is an error) |
   | `GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH` | `githubAppPrivateKeyPath` | – | path to the App's private key (PEM). Only a path: the key itself is never put in env or config |
   | `GINFLOW_POLL_INTERVAL` | `pollIntervalSeconds` | `90` | seconds between Polls in loop mode |
   | `GINFLOW_DEFAULT_BRANCH` | `defaultBranch` | `main` | Parent PR base |
   | `GINFLOW_SUBMIT_GRACE_MS` | `submitGraceMs` | `5000` | how long a CAO submit waits |
   | `HERDR_PLUGIN_STATE_DIR` | – | `<repo>/.git/ginflow` | `state.json`, `requests.jsonl`, poll lock |
   | `GORCH_CONFIG_DIR` | – | `$XDG_CONFIG_HOME/gorch`, else `~/.config/gorch` | global role config: `workflow.yaml`, `agents/*.md` |

   ```json
   {
     "repo": "/path/to/target-repo",
     "caoUrl": "http://localhost:9889",
     "inboxCommand": "/usr/local/bin/plannotator-vps",
     "githubToken": "<bot token>"
   }
   ```

   The project file takes the same names as the environment variables (not `GINFLOW_REPO`; the file is found through it):

   ```sh
   # <repo>/.ginflow/.env.local
   GINFLOW_GITHUB_APP_ID=123456
   GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=/Users/you/.config/ginflow/app.pem
   GINFLOW_CAO_URL=http://localhost:9889
   ```

   A project file that sets any of `GINFLOW_GITHUB_TOKEN`, `GINFLOW_GITHUB_APP_ID`, `GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH` supplies the whole GitHub credential: it replaces the environment's and `config.json`'s, so a token and an App never mix across sources.

2. Link the plugin: `herdr plugin link gorch`.

3. Start polling, either way:
   - open the long-lived poller pane: `gorch start --herdr` (runs `herdr plugin pane open --plugin gorch --entrypoint poller`); plain `gorch start` runs the poller in the current terminal;
   - or schedule `herdr plugin action invoke gorch.poll` from a launchd job or systemd timer.

   Herdr startup hooks run once and exit, so they cannot poll.

4. Optional keybindings, in Herdr's own `config.toml` (the examples from `herdr-plugin.toml`):

   ```toml
   [[keys.command]]
   key = "prefix+g"
   type = "plugin_action"
   command = "gorch.attach"

   [[keys.command]]
   key = "prefix+b"
   type = "plugin_action"
   command = "gorch.block"

   [[keys.command]]
   key = "prefix+r"
   type = "plugin_action"
   command = "gorch.rerun"

   # Open the poller in a new pane for the repo of the focused pane; the pane closes when the poller exits.
   [[keys.command]]
   key = "prefix+alt+p"
   type = "pane"
   command = "node /path/to/gorch/bin/watcher.js loop"
   ```

   The poller binding runs `watcher.js` directly instead of `herdr plugin pane open --plugin gorch --entrypoint poller`: the plugin pane starts in the plugin directory, so without `GINFLOW_REPO` it would poll `gorch/` itself.

5. Check readiness: run the [doctor](#doctor) check.

## Running a spec

1. On a dedicated branch (never `main`), copy `.ginflow/templates/shaped.md` to `docs/shaped/{slug}.md`. Fill in `slug`, the `tasks` (`id`, `title`, `acceptance`, optional `depends_on`) and the acceptance criteria (`**AC-n**`).
   An agent can do this from your notes with the `gorch-shape` skill (`gorch/skills/gorch-shape`; the installer links it into `~/.agents/skills` and `~/.claude/skills`). `node gorch/skills/gorch-shape/check-spec.js docs/shaped/{slug}.md` checks a spec with the reader gorch runs at handoff.
2. Commit it with `status: shaped`. That commit is the handoff; the branch becomes the Parent Branch.
3. On the next Poll each Task gets a branch `feat/{slug}/{task_id}`, a worktree `.worktrees/{slug}/{task_id}` and a Herdr workspace labelled `{slug}/{task_id}`. The label never changes.
4. Follow the Task's status on the workspace's second sidebar line (turn it on with the snippet below). The plugin reports four tokens, once per change: `$state`, `$step` (the running role, or `-`), `$loop` (review loop as `n/max`, or `-`) and `$pr` (the PR URL, or `-`).

   ```toml
   [ui.sidebar.spaces]
   rows = [
     "$label",
     "$state  $step  $loop  $pr",
   ]
   ```

   `$state` is one of:

   | Status | Meaning |
   | --- | --- |
   | `WAITING` | a dependency has not passed review yet, or the Task is held |
   | `EXECUTING` | the Implementer is running |
   | `REVIEWING` | the Reviewer is running, the Task is being refreshed on its dependencies, or a Blocked Run is being posted |
   | `READY_TO_MERGE` | the PR is open and labelled `ready_to_merge` |
   | `NEED_DECISION` | a Blocked Run waits in the Inbox |
   | `RECONCILING` | a Human Decision is being applied |

   Each Implementer and Reviewer step runs as a tab in the Task's workspace, named after its role and attempt (`reviewer #2`) once it settles. The latest tab per role stays open so you can read what the agent did; when the role's next step starts, gorch closes the previous tab (an errored or timed-out step's too), and a re-run closes all of them and starts fresh ones. Typing into a kept tab is access to the worktree, not a Human Decision. A commit made there runs the Review Gate only through `Fix it manually`, or after the `block` action on published work; otherwise it waits for nothing. gorch keeps each latest tab's id only to close it: losing it costs one stray tab and never changes a Task's phase, branch or review result.

   The workspaces of merged and abandoned Tasks close, with all their agent tabs. The Parent PR shows in a workspace of its own, labelled `{slug} · Parent PR`: its state (`PARENT_PR_DRAFT`, then `PARENT_PR_READY`) is a token, and its status pane shows the PR link and every Task.

5. Merge the task PRs on GitHub yourself. A PR with several dependencies lists `Merge after:` URLs: merge those first. Then merge the Parent PR into `main`.
6. A rejected spec shows a `{spec} · rejected` workspace, whose status pane has the reason and the remedy, and a notification with the reason. Keeping `status: shaped` and fixing the file does not hand it off again: fix it, commit `status: draft`, then commit `status: shaped` again.

## Answering a Blocked Run

A Task shows `NEED_DECISION` and Herdr notifies. Answer in the Inbox thread `ginflow/{slug}/{task_id}`. Only _sent_ answers count, and the plugin acts once every question is answered.

| Answer | What happens |
| --- | --- |
| `Narrow the spec` (or any answer to a Decision Boundary question) | the Scribe records the decision in the spec; the Task restarts at implementation |
| `Fix it manually` | run `gorch.attach` and commit the fix in the worktree; the next Poll reviews it again |
| `Abandon` | the worktree, workspace and unpublished branch are removed; Tasks directly stacked on it become Blocked Runs |

Keep the Task branch checked out in its worktree. A WAITING Task blocks if the branch changes or Git reports local edits or untracked files. Before the Scribe starts, commit or stash any work you want to keep (include untracked files with `git stash -u`). The Task stays in `RECONCILING` until a Poll finds a clean checkout of the Task branch. If the checkout changes or has local edits when the Scribe finishes, the Task asks for a decision and leaves the worktree intact.

When a dependency was abandoned, the Blocked Run offers:

| Answer | What happens |
| --- | --- |
| `Abandon` | this Task is abandoned too |
| `Drop dependency` | the Task is restacked on its remaining dependencies, or on the Parent Branch |
| `Follow-up` | the Scribe drafts a Follow-up Spec (`status: draft`); the Task is abandoned and its branch kept |

## Actions

| Action | What it does |
| --- | --- |
| `gorch.poll` | runs one Poll now |
| `gorch.attach` | opens a terminal in the focused Task's worktree |
| `gorch.block` | published Task only: `ready_to_merge` off, a question in its Inbox thread, dependents held |
| `gorch.rerun` | restarts the Task at implementation |

`block` and `rerun` only queue a request; the next Poll applies it. `attach`, `block` and `rerun` take `slug/task_id` as an argument when not run from the Task's workspace.

## Doctor

Run `gorch doctor` from any directory for [machine prerequisites and installation advice](../README.md#prerequisites). Before setup, use `./gorch/bin/gorch doctor` from the checkout. Use `gorch init <target-repo>` to check a target repository and its bot credentials.

To check a sandbox repository without starting a workflow, use the integration check's prerequisite mode:

```sh
GINFLOW_SANDBOX_REPO=owner/sandbox-repo node gorch/bin/integration-check.js --prereqs-only
```

It reads the same configuration as the plugin, needs `GINFLOW_SANDBOX_REPO` (a throwaway GitHub repository, never one you care about), and reports every missing piece at once. On success it prints one `All prerequisites hold: ...` line and exits 0. Otherwise it prints `Prerequisites missing; nothing was started or created:` and one line per problem, and exits 2:

| Line starts with | Checked | Fix |
| --- | --- | --- |
| `cao-server` | `GET {GINFLOW_CAO_URL}/health` gets any HTTP answer | start `cao-server`, or set `GINFLOW_CAO_URL` |
| `CAO settings` | `cao config get terminal.backend` is `herdr` and `terminal.herdr_session` is `default` | `cao config set ...` as above, then restart `cao-server` (only when no Task is EXECUTING or REVIEWING) |
| `herdr` | `herdr status server` says running | install and start Herdr |
| `Inbox` | the Inbox command answers `read_thread` | turn the Inbox on with `plannotator inbox`; check `GINFLOW_INBOX_COMMAND` or unset it for the local `plannotator` |
| `bot token` | a bot identity is configured and `gh` can use it | set `GINFLOW_GITHUB_TOKEN`, or the GitHub App pair installed on the sandbox repository |
| `bot login` | the token's account equals `GINFLOW_BOT_LOGIN` (only when set) | use the bot's token |
| `gh login` | your own `gh` login works and is not the bot | `gh auth login` as yourself |
| `sandbox repository` | `GINFLOW_SANDBOX_REPO` is `owner/name`, has a default branch, the bot has write | set it, push one commit, grant the bot write |

When the `cao` command is not on your `PATH` or cannot read the settings, the doctor does not fail: it prints `MANUAL prerequisite: ...` to stderr, naming the settings to confirm by hand (and that `cao-server` was restarted after setting them). It cannot see whether `cao-server` was restarted either way.

A configuration error stops it before any check: a GitHub token and a GitHub App both set, only half of the App pair, or an unreadable `config.json`.

Run it from your own terminal, not from an agent's shell: there the Inbox line reports `session_ambiguous` (the shell carries another agent's session), and the Inbox is not actually off.

What the doctor does not check; do these by hand:

- The target repository has `.ginflow/workflow.yaml`, `.ginflow/prompts/{implement,review,scribe}.md` and `.ginflow/templates/shaped.md`.
- The agent profiles named in `.ginflow/workflow.yaml` exist in CAO.
- The real Inbox: the check never touches the VPS, so test `GINFLOW_INBOX_COMMAND` yourself.
- One real Poll: `node gorch/bin/watcher.js poll` runs one Poll with the plugin's configuration, logs timestamped lines and exits 0; a crash logs `poll failed:` with the stack and exits 1.

Without `--prereqs-only` the integration check drives a throwaway four-Task spec through the real tools (real agents, model credits) and prints one PASS/FAIL line per check; see `node gorch/bin/integration-check.js --help`. It is run by hand only, never in CI. Three of its checks cover the Task Workspace:

| Check line | PASS means | A FAIL says |
| --- | --- | --- |
| `Each step opens as a tab in the Task Workspace under CAO's name and is renamed once it settles` | each Task's workspace has its `status` tab, and every settled step's tab was seen as `{agent}-{4 hex}` while the step ran (the check samples every 20 s, so a short step may go unseen; one seen step is enough) and is now `{role} #{attempt}` | `once settled the tab is named "...": the rename did not happen; `no tab`: CAO ran the step without the session (`session_name` rejected, workspace label ambiguous), see the log lines; `no step's tab was seen ...`: every step finished between samples, re-run |
| `Every real step wrote result.json (the Reviewer also its verdict file) and the plugin acted on it` | for every step: `result.json` is valid, the Reviewer's `verdict` file exists, and the Task moved on (published, looped back or blocked), so the plugin used the files and never CAO's `last_message` | the message names the Task, role and job: the missing or malformed file, `the worker reported an error`, or `did not act on it` |
| `A step past its timeout settles as an error in CAO's handoff result and its tab survives teardown: false`, then `The plugin closes the timed-out step's tab before the role's next step` | a throwaway workspace ran a real Implementer with `timeout` 5 s that is told to sleep; CAO's `GET /handoff-results/{job_id}` read `state: error`, the tab was still in the workspace, then the plugin's role-tab close removed it. The PASS line quotes CAO's error message, and adds `(no mention of a timeout)` when it does not say so | `ended as running`: CAO never timed the step out (the timeout is not enforced); `reads state ...`: the result is not an error; `is gone`: CAO tore the tab down despite `teardown: false`; `still in the Task Workspace`: the plugin's close failed |

The saved responses (`--out`) include `CAO handoff-results (timed-out step)` and one `Herdr tab list` per Task: attach the timed-out step's PASS line to the sub-issue as the recorded result.

### Running it in Docker

`compose.yaml` at the repository root runs the doctor and the integration check in a container that holds every real tool, pinned: Herdr 0.9.5, CAO v2.5.5, Plannotator 0.29.32, `omp` 19.6.1 and `gh` 2.108.0. On start it runs `herdr server`, sets CAO's `terminal.backend = herdr` and `terminal.herdr_session = default` before `cao-server` starts (so the restart caveat above never applies), installs the agent profiles from `.ginflow/agents/`, and turns on the container's own Inbox. `node --test` does not run there.

Once:

1. Log in to `omp` on your machine. Your `~/.omp` is mounted read-write, and its `agent` folder (your login and settings) is mounted on its own, so a `~/.omp/agent` that is a symlink to a folder elsewhere still works. Without either, compose refuses to start; with an empty agent folder, the check stops with exit 3 before anything is created.
2. Copy `docker/integration/integration.env.example` to `docker/integration/integration.env` (untracked) and fill it in: `GINFLOW_SANDBOX_REPO`, and the bot's token or GitHub App. An App's private key goes in `docker/integration/secrets/github-app.pem` (untracked). A `.ginflow/.env.local` in your checkout overrides these settings. The token reaches the check only: Herdr, CAO and the Inbox start without it, so the agents never see it. If your omp config reaches a service on your machine through `localhost` (a model proxy at `http://localhost:20128`, say), list its ports in `INTEGRATION_HOST_PORTS`: inside the container `localhost` is the container, so each listed port is relayed to the same port on your machine. Without it the agents start with no model.
3. Log in to `gh` as yourself, never as the bot: `gorch integration gh-login`. The login is kept in the `gh-config` Docker volume.

Then:

```sh
gorch integration build
gorch integration prereqs                       # the doctor
gorch integration                                # the full check
gorch integration -- --keep --timeout 60      # args after -- go to integration-check.js
gorch integration -- --branch plan/ready --keep  # run an existing marked branch from the sandbox repo
```

For `--branch`, first commit the spec with `status: shaped` on a dedicated branch and push it to the configured throwaway sandbox. The selected branch tip must itself be the commit that sets exactly one spec to `status: shaped`. The harness runs the real watcher against that commit in an isolated local Parent Branch; it does not seed or push the selected source branch. Generated task refs and PRs use the spec slug and are cleaned up unless `--keep` is set; the selected branch and pre-existing refs/PRs are preserved. Output covers branch/ref provenance, watcher handoff, task scheduling, each Blocked Run posted to the Inbox and the Human Decision taken from it, each task's review/publish result, and Parent PR outcome. When a Task asks a question, the check prints where to answer it and keeps polling until you send the reply in the Inbox (`http://127.0.0.1:19400/` in Docker, with `--service-ports`); the Task then goes on from your decision (narrow: the Scribe records it in the spec and the Implementer runs again; fix manually; abandon). It reads nothing from the terminal, so it waits under `docker compose run -T` too; with `--no-prompt`, a Blocked Run ends the wait. Cleanup also resolves the run's Inbox threads. This harness does not infer or run a project build command.

`gorch integration --help` lists the commands. They work from any directory and always use the checkout the `gorch` command links to; each runs `docker compose` with the project pinned to `orch`, so the `gh-config` volume is the same from every checkout. Docker is the only prerequisite (no Node).

Your checkout is mounted read-only, so the check runs the code you have now, with no rebuild. The saved responses land in `.local/integration-check/<UTC time>/` unless you pass `--out` (a path inside the container, such as `gorch integration -- --out /out/mine`). A terminal is attached for the two Inbox prompts, and `gorch integration` publishes the container's Inbox at `http://127.0.0.1:19400/` on your machine. The check's Inbox links name the container's own port, which startup prints: open them with `19400` instead. To skip those two checks, pass `--no-prompt` after `--`.

A tool that does not come up stops the check with exit 3 and the end of its log. `gorch integration shell` opens `bash` after the same startup, even when a tool failed, so you can look around (`cao ...`, `gh ...`). `gorch integration smoke` checks the image itself: versions, startup and argument passing, with no credentials and no model credits.

The container runs as root. With rootful Docker and a non-root login, what it writes on your machine (new files in `~/.omp`, and `.local/integration-check/` or `docker/integration/secrets/` when Docker creates them) belongs to root. `gorch integration` creates those two folders as you before the container starts; use rootless Docker if root-owned files in `~/.omp` are a problem.

## When something is wrong

- `another poll is running; skipping`: a Poll holds the lock. Harmless.
- An unreachable Inbox, Herdr or GitHub changes nothing; the next Poll retries.
- A Task colliding with drift on the Parent Branch: see the Drift section of [README.md](README.md#modules-src).
