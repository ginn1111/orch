# Docker Compose for the integration check

## Intent

Run the hand-run integration check (`gorch/bin/integration-check.js`) against the real tools with one command, in a clean, repeatable environment, without installing Herdr, CAO, Plannotator, `gh` and `omp` on the operator's machine.

## Goals

- `docker compose build`, then `docker compose run --rm integration [check args]` runs the integration check. Arguments after the service name go to `integration-check.js` unchanged (`--prereqs-only`, `--keep`, `--no-prompt`, `--timeout`, `--out`).
- Every tool is installed and preconfigured in the image; nothing is set up by hand except the logins below.
- The two interactive Inbox checks work: the service gets a terminal.

## Non-goals

- Running `node --test`. The unit and scenario suite stays outside the image.
- Changing the integration check. It runs exactly as it does on a host.
- CI. The check stays by hand only (it costs model credits).

## Anti-goals

- Credentials baked into the image or committed to the repository.
- A setup that only works by accident of the operator's host paths.

## Approaches

1. **One image, one compose service (chosen).** The image holds every tool; an entrypoint starts Herdr, configures and starts CAO, starts the Inbox, then runs the check. Compose supplies secrets, mounts and a TTY. Chosen because CAO opens each agent step as a tab through Herdr's local socket, and the agent, the plugin and the check share the worktrees on disk: the tools expect one machine.
2. **Separate services (Herdr, CAO, Inbox, runner) sharing volumes and Herdr's socket.** Rejected: the agent CLI and the repository would have to sit in the Herdr container at the same paths the others see; fragile, and nothing gained for a by-hand check.
3. **Slim image mounting the host's binaries (`~/.local/bin/herdr`, `plannotator`, `omp`).** Rejected: works only on this machine, so it is not a preconfigured image.

## Design

**Image.** Pinned versions: Node 20+, git 2.38+ (`merge-tree --write-tree`), `gh`, Herdr 0.9.5, CAO 2.5.5 (Python 3.11+, `uv`), Plannotator, `omp`.

**Entrypoint**, in order, each step waiting until the tool answers:

1. start `herdr server` (headless);
2. `cao config set terminal.backend herdr` and `cao config set terminal.herdr_session default`;
3. install the agent profiles from `.ginflow/agents/` (`ginflow-implementer`, `ginflow-reviewer`, `ginflow-scribe`);
4. start `cao-server` (after the settings, so the restart caveat never applies), and turn the Inbox on (`plannotator inbox`);
5. `exec node gorch/bin/integration-check.js "$@"`. Any other command given instead (`gh auth login`, `bash`) runs as is, after the same startup, so the operator can log in or look around.

**Mounts and secrets.**

| What | How |
| --- | --- |
| The code under test | the operator's checkout, bind-mounted; no rebuild after a code change |
| Agent login and settings | the host's `~/.omp`, mounted read-write (`omp` writes sessions and logs there) |
| The operator's own GitHub login | a named volume for `gh`'s config; the operator logs in once with `docker compose run --rm integration gh auth login`. It must not be the bot (the check strips `GH_TOKEN` from this environment, `gorch/src/config.js:114`) |
| The bot | the checkout's `.ginflow/.env.local` as the plugin already reads it; a GitHub App key file mounted so the path in that file resolves inside the container |
| `GINFLOW_SANDBOX_REPO`, `GINFLOW_BOT_LOGIN` | an untracked env file next to the compose file, with a committed example |
| Saved responses | a host folder mounted for `--out` |

**Docs.** A short section in `gorch/USAGE.md` (Doctor / integration check) on running it through compose, and a line in the root README.

## Left to the builder

- Exact install commands and pins for each tool (Herdr's install script, CAO from its GitHub tag, Plannotator and `omp` binaries).
- File layout (proposed: `compose.yaml` at the root, `docker/integration/` for the Dockerfile and entrypoint).
- How the entrypoint waits for each tool, and how it shuts them down when the check exits.
- The container user and `HOME`, so the `~/.omp` mount and `gh` volume land where the tools look.
- Whether the checkout mount can be read-only (the check writes its state to a temp directory, but confirm nothing writes into the checkout).
