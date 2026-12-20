# orch

**orch** is the home of **Ginflow**, a spec-first workflow for multi-agent coding, and **gorch** (gin-orchestrator), the Herdr plugin that runs it.

You write a **Shaped Spec**: acceptance criteria, Decision Boundaries, and a **Task Graph** in its frontmatter. Commit it with `status: shaped` and gorch takes over:

- each Task gets its own branch, Git worktree and Herdr workspace, stacked on the Tasks it depends on;
- CAO runs an **Implementer** agent in the worktree, then a fresh **Reviewer** that returns a **Review Verdict**;
- work that passes review is pushed by a bot and opened as a task PR labelled `ready_to_merge`;
- work that hits a question the spec does not answer becomes a **Blocked Run**. It stays off GitHub and waits in the Plannotator Inbox until a **Decision Maker** answers; a **Scribe** agent records the answer in the spec;
- once every Task is reviewed, gorch opens one **Parent PR** into `main`.

gorch never merges anything: humans merge every PR on GitHub.

```mermaid
flowchart LR
  you[Operator] -->|"commit status: shaped"| repo[(Git repo)]
  herdr[Herdr + gorch] -->|"branches, worktrees"| repo
  herdr -->|"run Implementer / Reviewer / Scribe"| cao[CAO server]
  cao -->|"edit + commit in worktree"| repo
  herdr -->|"Blocked Runs"| inbox[Plannotator Inbox]
  inbox -->|"Human Decisions"| herdr
  herdr -->|"push, PRs (bot)"| gh[GitHub]
```

The terms in bold are defined in [GLOSSARY.md](GLOSSARY.md). The design is in [PROPOSAL.md](PROPOSAL.md) and [docs/specs/ginflow-light-orchestrator.md](docs/specs/ginflow-light-orchestrator.md); decisions are in [docs/adr/](docs/adr/).

## Repository layout

| Path | What it is |
| --- | --- |
| `gorch/` | the Herdr plugin: manifest (`herdr-plugin.toml`), entry points (`bin/`), modules (`src/`), tests and test fakes |
| `.ginflow/` | the workflow a target repository carries: `workflow.yaml`, role prompts, spec and PR templates |
| `docs/` | spec, ADRs, architecture diagrams |
| `GLOSSARY.md` | the domain language |

## Installation

### Prerequisites

- **Node.js 20+**. gorch has no npm dependencies.
- **A Rust toolchain** (stable, with `cargo`) to build the Task radar renderer, which is drawn by Ratatui.
- **A Nerd Font Mono** in the terminal that runs Herdr, so the Task board icons take one cell each.
- **Herdr 0.8.0 or later**, running (`herdr status server` says running). Linux or macOS.
- **CAO** (`cao-server`), reachable (default `http://localhost:9889`), with its Herdr terminal backend so each agent step opens as a tab in its Task Workspace:

  ```sh
  cao config set terminal.backend herdr
  cao config set terminal.herdr_session default
  ```

  Restart `cao-server` after changing these, and only while no Task is running. The agent profiles named in `.ginflow/workflow.yaml` must be installed in CAO.
- **Plannotator Inbox**, turned on once with `plannotator inbox` (locally, or on a VPS reached through an Inbox command such as an ssh wrapper).
- **`gh`**, logged in as yourself.
- **A GitHub bot** with write access to the target repository: a bot account's token, or a GitHub App installed on the repository (Contents, Pull requests and Issues write) with its private key in a file.

### Install the plugin

```sh
git clone git@github.com:ginn1111/orch.git
cd orch
npm run radar:build         # builds the radar renderer (gorch/radar/target/release/gorch-radar)
node --test                 # optional: run the test suite
herdr plugin link gorch
```

### Prepare the target repository

The repository you want gorch to work on needs the Ginflow files. Copy `.ginflow/` from this repository into it, then adjust `.ginflow/workflow.yaml` (the CAO agent and provider per role, `max_review_loops`, `step_timeout_seconds`).

### Configure

Put the settings in the untracked project file `<target-repo>/.ginflow/.env.local` (highest precedence), the environment, or `$HERDR_PLUGIN_CONFIG_DIR/config.json`:

```sh
# <target-repo>/.ginflow/.env.local
GINFLOW_CAO_URL=http://localhost:9889
GINFLOW_INBOX_COMMAND=plannotator

# The bot: either a token ...
GINFLOW_GITHUB_TOKEN=<bot token>
# ... or a GitHub App (never both)
# GINFLOW_GITHUB_APP_ID=123456
# GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=/path/to/app.pem
```

Add `.ginflow/.env.local` to the target repository's `.gitignore` and `chmod 600` it; gorch warns when a file holding credentials is readable by others or not ignored. Set `GINFLOW_REPO` in the environment or `config.json` when Herdr does not run from the target repository. Every setting and its default is listed in [gorch/USAGE.md → Setup](gorch/USAGE.md#setup).

### Check

The doctor checks every prerequisite at once and creates nothing. It needs a throwaway sandbox repository the bot can write to:

```sh
GINFLOW_SANDBOX_REPO=owner/sandbox-repo node gorch/bin/integration-check.js --prereqs-only
```

It prints `All prerequisites hold: ...` and exits 0, or one line per missing piece and exits 2. Run it from your own terminal, not an agent's shell.

## Usage

Preview the interactive radar with twelve sample Tasks using `npm run radar` from the repository root or `herdr plugin pane open --plugin gorch --entrypoint preview` in Herdr. The preview skips configuration, live state and polling. Use the arrow keys to inspect Tasks and **q** to exit. If the renderer is not built, the command prints the build step (`npm run radar:build`). Set `GINFLOW_RADAR_BIN` to use a binary from another path.

### 1. Start polling

gorch works in **Polls**: one pass that moves every Task as far forward as it can. Open the long-lived poller pane:

```sh
herdr plugin pane open --plugin gorch --entrypoint poller
```

The pane opens a live radar: a scope on the left and an attention strip on the right (above the scope in a narrow pane). Each point on the scope represents one Task, marked with its stage letter (W, B, R, P, D). From the outside in, the rings show waiting, implementation, review, published PRs and merged Tasks. Red points pulse while a decision is pending or being applied. They stay on the last observed ring. On startup the radar estimates that ring from the PR when available. An x marks an abandoned Task. The sweep arm turns once per poll.

The strip lists the Tasks that need you, most urgent first: blocked, held, review loop at its limit, then a step running over 20 minutes. When none does, it shows the running steps and the header reads "all clear". Below come the other Tasks and the details of the selected one.

**Up**/**Down** step through the strip, **Left**/**Right** and the mouse wheel cycle through Tasks by Spec and Task ID, and a click on a point or a strip row selects it. Clicking the selected Task only selects it. **Enter** focuses the selected workspace if it is still open. **s** switches the scope look, **?** toggles help and **q** stops the poller. If the scope is too small to show every Task apart, a Task board replaces it: Tasks grouped by Spec with a stage badge, a five-step progress bar and their status, scrolling to keep the selection visible.

The scope is drawn with kitty graphics by default; **s** switches to plain ASCII for terminals without them, and `GORCH_RADAR_STYLE=ascii` starts there. The radar captures the mouse, so a plain drag no longer selects text in the pane: hold **Shift** (**Option** on macOS in most terminals) while dragging to select text.

For a single poll, schedule `herdr plugin action invoke gorch.poll` from a systemd timer or launchd job. The default interval is 90 seconds (`GINFLOW_POLL_INTERVAL`).

### 2. Shape and hand off a spec

On a dedicated branch (never `main`), copy `.ginflow/templates/shaped.md` to `docs/shaped/{slug}.md` and fill it in:

```yaml
---
slug: auth-token-refresh
status: shaped
followup_count: 0
tasks:
  - id: api
    title: Token refresh endpoint
    acceptance: [AC-1, AC-2]
  - id: ui
    title: Silent refresh in the client
    depends_on: [api]
    acceptance: [AC-3]
---
```

Below the frontmatter, write the acceptance criteria (`- **AC-1**: ...`, each owned by exactly one Task), the Allowed File Scope and the Decision Boundaries. Commit it. That commit is the handoff, and the branch becomes the **Parent Branch**.

### 3. Follow the Tasks

On the next Poll each Task gets a branch `feat/{slug}/{task_id}`, a worktree `.worktrees/{slug}/{task_id}`, and a Herdr workspace labelled `{slug}/{task_id}` whose first tab is a status pane. Each agent step opens as a tab in that workspace.

| State | Meaning |
| --- | --- |
| `WAITING` | a dependency has not passed review yet, or the Task is held |
| `EXECUTING` | the Implementer is running |
| `REVIEWING` | the Reviewer is running |
| `READY_TO_MERGE` | the task PR is open and labelled `ready_to_merge` |
| `NEED_DECISION` | a Blocked Run waits in the Inbox |
| `RECONCILING` | a Human Decision is being applied |

To show the state on the workspace's sidebar, add to Herdr's `config.toml`:

```toml
[ui.sidebar.spaces]
rows = [
  "$label",
  "$state  $step  $loop  $pr",
]
```

### 4. Answer Blocked Runs

When a Task shows `NEED_DECISION`, answer in its Inbox thread `ginflow/{slug}/{task_id}`:

| Answer | What happens |
| --- | --- |
| *Narrow the spec* (or an answer to a Decision Boundary question) | the Scribe records the decision in the spec and the Task restarts at implementation |
| *Fix it manually* | run `gorch.attach`, commit the fix in the worktree; the next Poll reviews it again |
| *Abandon* | the Task's worktree, workspace and unpublished branch are removed; Tasks stacked on it become Blocked Runs |

### 5. Merge

Merge the task PRs on GitHub. A PR with several dependencies lists `Merge after:` links: merge those first. When the Parent Branch holds every Task's reviewed work, gorch marks the Parent PR ready; review it and merge it into `main`.

### Actions

Run these from a Task's workspace, or pass `slug/task_id`:

| Action | What it does |
| --- | --- |
| `gorch.poll` | runs one Poll now |
| `gorch.attach` | opens a terminal in the focused Task's worktree |
| `gorch.block` | requests a change to a published Task: `ready_to_merge` off, a question in its Inbox thread, dependents held |
| `gorch.rerun` | restarts the Task at implementation |

Keybinding examples are in [gorch/herdr-plugin.toml](gorch/herdr-plugin.toml).

## Further reading

- [gorch/USAGE.md](gorch/USAGE.md): the full operator guide, including every setting, the doctor's output and troubleshooting.
- [gorch/README.md](gorch/README.md): how the plugin is built, module by module, and its test seam.
- [GLOSSARY.md](GLOSSARY.md): the domain language.

## Development

```sh
node --test                                    # unit and scenario tests, with fake gh, herdr, plannotator and CAO
node gorch/bin/integration-check.js --help     # end-to-end check against real tools (by hand, costs model credits)
make integration                               # the same check in a container with every tool installed
```

The container setup is in [gorch/USAGE.md → Running it in Docker](gorch/USAGE.md#running-it-in-docker).

Issues and specs are tracked in [GitHub Issues](https://github.com/ginn1111/orch/issues).
