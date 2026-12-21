# orch

**orch** is the home of **Ginflow**, a spec-first workflow for multi-agent coding, and **gorch** (gin-orchestrator), the Herdr plugin that runs it.

## Installation

On Linux or macOS, install the **gorch** command for your user with `curl` and Git:

```sh
curl -fsSL https://raw.githubusercontent.com/ginn1111/orch/main/install.sh | sh
```

[The installer](install.sh) links `gorch` into `~/.local/bin` before it tries to build the plugin. It leaves an existing command alone. If your shell can't find `gorch`, run `export PATH="$HOME/.local/bin:$PATH"` and add it to your shell profile.

```sh
gorch doctor
```

If plugin setup stopped because Node.js 20+, Rust or Herdr 0.8.0+ was missing, follow the doctor's recommendations, then run `gorch plugin`. No global npm install is needed. Keep the checkout at `~/.local/share/orch` (or `$XDG_DATA_HOME/orch`): the command, Herdr and the `gorch-shape` skill link to it.

**To update**, run `gorch update` (`gorch update --check` only compares your commit with `origin/main`), or rerun the same command. Both only fast-forward a clean checkout on `main`. If you already maintain your own clone, run `npm run setup` there instead.

**For each target repository**, check the [runtime prerequisites](#prerequisites), then replace `~/code/my-app` with the repository path:

```sh
gorch init ~/code/my-app
```

[`init`](#2-prepare-a-target-repository-init) prompts for missing settings and runs the doctor. Once it passes, [start polling](#1-start-polling) in Herdr.

## How it works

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
| `.ginflow/` | the workflow a target repository carries (role prompts, spec and PR templates), and the seed of the global role config (`workflow.yaml`, CAO agent profiles) |
| `docs/` | spec, ADRs, architecture diagrams |
| `GLOSSARY.md` | the domain language |

## Setup details

Run the examples below from your orch checkout. If you used the [one-line installer](#installation), go there with:

```sh
cd "${XDG_DATA_HOME:-$HOME/.local/share}/orch"
```

`gorch --help` lists commands. `gorch init --help` lists installer options. `gorch integration --help` lists the container integration-check commands. Exit status: 0 done, 1 install error, 2 bad arguments or missing prerequisites.

### Prerequisites

After the [one-line installer](#installation), run `gorch doctor` from any directory in your own terminal (not an agent shell). It lists missing tools and how to install them, even if Node is missing. It never installs anything. Once the tools are on `PATH`, it checks the Herdr version and server, CAO settings and reachability, the Inbox and your `gh` login. It exits 0 if the automated checks pass or 2 if something is missing.

Set `GINFLOW_CAO_URL` or `GINFLOW_INBOX_COMMAND` in your shell if you use a different server or a remote Inbox. The doctor needs no target repository. Select the terminal font yourself; `init` checks the bot's access to each repository.

- **Node.js 20+**. gorch has no npm dependencies.
- **A Rust toolchain** (stable, with `cargo`) to build the Task radar renderer, which is drawn by Ratatui.
- **Herdr 0.8.0 or later**, running (`herdr status server` says running). Linux or macOS.
- **A Nerd Font Mono** in the terminal that runs Herdr, so the Task board icons take one cell each.
- **CAO** (`cao` and `cao-server`), reachable (default `http://localhost:9889`), with its Herdr terminal backend so each agent step opens as a tab in its Task Workspace. The installer does not change CAO's settings; set them yourself:

  ```sh
  cao config set terminal.backend herdr
  cao config set terminal.herdr_session default
  ```

  Restart `cao-server` after changing these, and only while no Task is running.
- **Plannotator Inbox**, turned on once with `plannotator inbox` (locally, or on a VPS reached through an Inbox command such as an ssh wrapper).
- **`gh`**, logged in as yourself.
- **A GitHub bot** with write access to the target repository: a bot account's token, or a GitHub App installed on the repository (Contents, Pull requests and Issues write) with its private key in a file.

### 1. Install the plugin: `plugin`

The one-liner and `npm run setup` both run `plugin`. It:

1. checks Node, Herdr and `cargo`, and stops with the full list if any is missing; a missing `plannotator` or `gh` is only a warning;
2. builds the radar renderer (`gorch/radar/target/release/gorch-radar`);
3. links the plugin into Herdr (`herdr plugin link gorch`). If Herdr already has a gorch from another checkout or from GitHub, it stops and asks you to unlink or uninstall that one;
4. links the `gorch-shape` skill into `~/.agents/skills` and `~/.claude/skills`, whichever exist. `--skills-dir <dir>` (repeatable) picks other folders. A `gorch-shape` entry that is not this checkout's skill is left alone;
5. seeds the global role config in `~/.config/gorch/` from this repository's `.ginflow/`, copying only files you do not have yet;
6. installs the CAO agent profiles from `~/.config/gorch/agents/` with `cao install`.

The global role config holds your agent choices for every repository:

```
~/.config/gorch/              # or $GORCH_CONFIG_DIR, or $XDG_CONFIG_HOME/gorch
├── workflow.yaml             # roles -> CAO agent and provider, max_review_loops, step_timeout_seconds
└── agents/                   # CAO agent profiles: model, provider and tools in the frontmatter
    ├── ginflow-implementer.md
    ├── ginflow-reviewer.md
    └── ginflow-scribe.md
```

Edit these files to change models or providers, then run `npm run setup` again to reinstall the profiles in CAO. gorch reads `workflow.yaml` on every Poll. A repository that commits its own `.ginflow/workflow.yaml` overrides it key by key, each role replaced whole. Commit one to pin a repository to its own agents ([ADR 0004](docs/adr/0004-global-role-config-read-at-run-time.md)).

### 2. Prepare a target repository: `init`

```sh
gorch init <target-repo>
```

The target must be a Git repository whose `origin` is on GitHub. `init`:

1. copies the Ginflow prompts and templates the repository lacks into `.ginflow/`. Files you changed are kept and listed;
2. adds `.ginflow/.env.local` to `.gitignore`;
3. adds the settings `.ginflow/.env.local` lacks, and sets the file to mode 600. Keys already in the file are kept;
4. runs the doctor against the repository (below).

On a terminal it asks for each missing setting: the CAO URL, the Inbox command, and the bot (a token, typed without echo, or a GitHub App's ID and key path). To answer without prompts, for example from a script:

```sh
# A bot token, read from standard input (never pass a token as an argument)
pass show github/gorch-bot | gorch init ~/code/my-app --token-stdin

# Or a GitHub App
gorch init ~/code/my-app \
  --cao-url http://localhost:9889 \
  --inbox-command plannotator \
  --app-id 123456 --app-key ~/.config/ginflow/app.pem
```

A token and an App together are rejected: the bot has one identity. Then commit `.ginflow/` and `.gitignore` in the target repository, never `.ginflow/.env.local`.

### Configure

`init` writes the untracked project file `<target-repo>/.ginflow/.env.local`. You can edit it by hand later; it looks like this:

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

The project file beats the environment, which beats `$HERDR_PLUGIN_CONFIG_DIR/config.json`. gorch warns when a file holding credentials is readable by others or not ignored by git. Set `GINFLOW_REPO` in the environment or `config.json` when Herdr does not run from the target repository. Every setting and its default is listed in [gorch/USAGE.md → Setup](gorch/USAGE.md#setup).

### Check

`init` ends with the doctor. It reads but never creates anything: `cao-server` and its Herdr settings, Herdr, the Inbox, the bot's credential, your own `gh` login, the bot's write access to the target repository, and a role config in `~/.config/gorch/` or the repository. It prints `All prerequisites hold: ...` and exits 0, or one line per missing piece and exits 2. Fix what it reports and run `init` again; nothing it already did is repeated.

The integration check has its own doctor, which tests against a throwaway sandbox repository instead:

```sh
GINFLOW_SANDBOX_REPO=owner/sandbox-repo node gorch/bin/integration-check.js --prereqs-only
gorch integration prereqs        # the same, in the container
```

Run both from your own terminal, not an agent's shell.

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
gorch integration                               # the same check in a container with every tool installed
```

The container setup is in [gorch/USAGE.md → Running it in Docker](gorch/USAGE.md#running-it-in-docker).

Issues and specs are tracked in [GitHub Issues](https://github.com/ginn1111/orch/issues).
