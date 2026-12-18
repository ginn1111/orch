# Integration check in Docker Compose: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `docker compose run --rm integration [check args]` runs `gorch/bin/integration-check.js` against real Herdr, CAO, Plannotator, `gh` and `omp`, all installed and preconfigured in one image.

**Architecture:** One image (`docker/integration/Dockerfile`) with pinned tools; one compose service (`compose.yaml` at the root) that mounts the checkout read-only, the host's `~/.omp`, a `gh` config volume, a secrets folder and an output folder; an entrypoint that starts Herdr, configures CAO and installs the agent profiles, starts `cao-server` and the Inbox, then runs the check (or any other command). A host-side `smoke-test.sh` is the test: it builds the image and asserts on what the container does, with no credentials needed.

**Tech Stack:** Docker, Docker Compose v2 (v5.8.1 here), bash, Node 20, uv, CAO 2.5.5, Herdr 0.9.5, Plannotator 0.29.32, omp 19.6.1.

**Spec:** `docs/superpowers/specs/2026-12-18-integration-check-docker-design.md`

## Global Constraints

- Pinned versions: Herdr `0.9.5`, CAO `v2.5.5`, Plannotator `v0.29.32`, omp `v19.6.1` (the host's `~/.omp/natives/19.6.1` is mounted, so `omp` must stay on this version), Node `20`, git `>= 2.38`.
- Image architectures: `amd64` and `arm64`, from Docker's `TARGETARCH`.
- No credential in the image or in a tracked file. Untracked: `docker/integration/integration.env`, `docker/integration/secrets/`.
- `node --test` never runs in the container; `gorch/` code is not changed.
- The checkout is mounted read-only at `/work`; the container runs as `root` with `HOME=/root`.
- CAO settings: `terminal.backend = herdr`, `terminal.herdr_session = default`, set before `cao-server` starts.
- Every `docker compose run` in `smoke-test.sh` uses `-T` (the service has `tty: true`; the script runs without a terminal).
- Commit messages: conventional prefixes (`feat`, `docs`, `chore`), no co-author or assistant attribution.

## Review Focus

1. **Git inside the container has no identity and does not trust `/work`.** The check commits in its clone and runs `git check-ignore` in `/work` (another owner). Expect commits and reads to work. Test: Task 1 asserts `git config --system user.email` is set and `safe.directory` is `*`.
2. **The host has no `~/.omp`.** A plain bind mount would create an empty root-owned `~/.omp` on the host and the agent would fail late. Expect compose to refuse to start. Test: Task 1 asserts `docker compose config` shows `create_host_path: false` for the `.omp` mount.
3. **Arguments reach the check intact**, including options with values. Test: Task 2 asserts `--bogus` exits 2 with `unknown option --bogus`, and `--timeout 30 --help` exits 0 with `Options:`.
4. **A second run right after the first** (stale Herdr socket, CAO state). Expect each run to start clean. Test: Task 2 runs `--prereqs-only` twice and asserts both reach the doctor.
5. **Saved responses must survive the container.** Expect them in `.local/integration-check/` on the host. Test: Task 2 asserts a file written to `/out` appears on the host.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `docker/integration/Dockerfile` | the image: base, apt packages, pinned tool downloads with checksums, CAO via uv, git system config |
| `docker/integration/entrypoint.sh` | start the tools and wait for each; dispatch to the check or to the given command |
| `docker/integration/smoke-test.sh` | host-side test: build, then PASS/FAIL assertions; exit 1 on any FAIL |
| `docker/integration/integration.env.example` | committed template for the untracked `integration.env` |
| `compose.yaml` | the `integration` service, its mounts and env file |
| `.gitignore` | ignore `docker/integration/integration.env`, `docker/integration/secrets/` |
| `gorch/USAGE.md`, `README.md` | how to run it |

---

### Task 1: The image and the compose service

**Files:**
- Create: `docker/integration/Dockerfile`, `compose.yaml`, `docker/integration/integration.env.example`, `docker/integration/smoke-test.sh`
- Modify: `.gitignore`

**Interfaces:**
- Produces: image `orch-integration-check`, service `integration`; `smoke-test.sh` with helpers `pass NAME`, `fail NAME DETAIL`, `check NAME CMD...` (runs CMD, PASS on exit 0) and a final `exit $failures>0`. Task 2 appends assertions to it.
- Produces: the Dockerfile's `ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]`. Task 1 ships a placeholder `entrypoint.sh` that is `exec "$@"`; Task 2 replaces it.

- [ ] **Step 1: Write `smoke-test.sh` with the image assertions**

`#!/usr/bin/env bash`, `set -uo pipefail`, `cd` to the repo root (two levels up from the script). It first runs `docker compose build integration` (FAIL and exit 1 if it fails). Then, each through `docker compose run --rm -T --entrypoint sh integration -c '<cmd>'`:

```bash
check "node >= 20"            ... 'node -e "process.exit(+process.versions.node.split(\".\")[0] >= 20 ? 0 : 1)"'
check "git >= 2.38"           ... 'git merge-tree -h 2>&1 | grep -q -- --write-tree'
check "herdr 0.9.5"           ... 'herdr --version | grep -qx "herdr 0.9.5"'
check "plannotator 0.29.32"   ... 'plannotator --version | grep -q "0.29.32"'
check "omp 19.6.1"            ... 'omp --version | grep -q "omp/19.6.1"'
check "cao 2.5.5"             ... 'cao --version | grep -q "2.5.5"'
check "cao-server on PATH"    ... 'command -v cao-server'
check "gh on PATH"            ... 'gh --version'
check "git identity"          ... 'test -n "$(git config --system user.email)"'
check "git trusts /work"      ... 'git config --system --get-all safe.directory | grep -qx "\*"'
check "checkout is read-only" ... '! touch /work/.probe 2>/dev/null'
check "omp login mounted"     ... 'test -d /root/.omp/natives/19.6.1'
```

And on the host: `check ".omp mount never creates the host dir" sh -c 'docker compose config | grep -q "create_host_path: false"'`.

- [ ] **Step 2: Run it to see it fail**

Run: `bash docker/integration/smoke-test.sh`
Expected: FAIL at the build (no `compose.yaml`), exit 1.

- [ ] **Step 3: Write the Dockerfile**

- `FROM node:20-bookworm` (git 2.39, Python 3.11).
- apt: `ca-certificates curl git tmux procps jq` and `gh` from the GitHub CLI apt repository (`https://cli.github.com/packages`, keyring `githubcli-archive-keyring.gpg`).
- `ARG TARGETARCH`; map `amd64` → Herdr `x86_64`, Plannotator/omp `x64`; `arm64` → `aarch64` / `arm64`. Fail the build on any other value.
- Herdr: `https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-${arch}` to `/usr/local/bin/herdr`, verified with `sha256sum -c` against `14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d` (x86_64) or `17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c` (aarch64).
- Plannotator: `https://github.com/backnotprop/plannotator/releases/download/v0.29.32/plannotator-linux-${arch}` plus its `.sha256` asset; verify, install to `/usr/local/bin/plannotator`.
- omp: `https://github.com/can1357/oh-my-pi/releases/download/v19.6.1/omp-linux-${arch}` to `/usr/local/bin/omp`. If the release publishes checksums, verify them.
- uv: `COPY --from=ghcr.io/astral-sh/uv:<current release, pinned> /uv /uvx /usr/local/bin/`; then `UV_TOOL_BIN_DIR=/usr/local/bin UV_TOOL_DIR=/opt/uv-tools uv tool install "git+https://github.com/awslabs/cli-agent-orchestrator.git@v2.5.5"`.
- `git config --system user.name "ginflow integration check"`, `git config --system user.email "integration-check@localhost"`, `git config --system --add safe.directory '*'`.
- `ENV HOME=/root`; `WORKDIR /work`; `COPY entrypoint.sh /usr/local/bin/`; `ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]`.
- Placeholder `docker/integration/entrypoint.sh`: `#!/usr/bin/env bash` and `exec "$@"`, mode 755.

- [ ] **Step 4: Write `compose.yaml`, the env example and the ignores**

```yaml
services:
  integration:
    build: docker/integration
    image: orch-integration-check
    init: true
    stdin_open: true
    tty: true
    working_dir: /work
    env_file:
      - path: docker/integration/integration.env
        required: false
    volumes:
      - { type: bind, source: ., target: /work, read_only: true }
      - { type: bind, source: "${HOME}/.omp", target: /root/.omp, bind: { create_host_path: false } }
      - { type: volume, source: gh-config, target: /root/.config/gh }
      - { type: bind, source: ./docker/integration/secrets, target: /run/secrets/ginflow, read_only: true }
      - { type: bind, source: ./.local/integration-check, target: /out }
volumes:
  gh-config: {}
```

`integration.env.example`, every line commented except the first, with one comment line each: `GINFLOW_SANDBOX_REPO=owner/sandbox-repo`; `# GINFLOW_BOT_LOGIN=`; `# GINFLOW_GITHUB_TOKEN=`; `# GINFLOW_GITHUB_APP_ID=`; `# GINFLOW_GITHUB_APP_PRIVATE_KEY_PATH=/run/secrets/ginflow/github-app.pem` (with a note to put the key in `docker/integration/secrets/github-app.pem`). Header note: a `.ginflow/.env.local` in the checkout overrides these.

`.gitignore`: add `docker/integration/integration.env` and `docker/integration/secrets/`. (`.local/` is already ignored.)

- [ ] **Step 5: Run the smoke test**

Run: `bash docker/integration/smoke-test.sh`
Expected: every line PASS, exit 0.

- [ ] **Step 6: Commit**

```bash
git add docker/integration compose.yaml .gitignore
git commit -m "feat(docker): image and compose service for the integration check"
```

---

### Task 2: Startup and the check, plus the docs

**Files:**
- Modify: `docker/integration/entrypoint.sh` (replace the placeholder), `docker/integration/smoke-test.sh` (append), `gorch/USAGE.md`, `README.md`

**Interfaces:**
- Consumes: Task 1's image, service and `check` helper.
- Produces: env `INTEGRATION_STARTUP_TIMEOUT` (seconds per tool, default `60`); exit code `3` when a tool does not come up; startup logs in `/tmp/integration-logs/{herdr,cao-server,inbox}.log`.

- [ ] **Step 1: Append the startup assertions to `smoke-test.sh`**

Through `docker compose run --rm -T integration ...` (the real entrypoint this time):

```bash
check "herdr running after startup"   ... bash -c 'herdr status server | grep -q running'
check "CAO backend is herdr"          ... cao config get terminal.backend      # then grep -q herdr on its output
check "CAO herdr session is default"  ... cao config get terminal.herdr_session   # grep -q default
check "agent profiles installed"      ... bash -c 'for a in ginflow-implementer ginflow-reviewer ginflow-scribe; do ls /root/.aws/cli-agent-orchestrator/agent-context | grep -q "^$a" || exit 1; done'   # CAO's default install dir (agents.dirs.cao_installed)
check "cao-server answers"            ... curl -s -o /dev/null http://localhost:9889/health
check "Inbox on"                      ... plannotator inbox status
check "--help reaches the check"      ... --help                 # exit 0, output contains "Options:"
check "--timeout value kept"          ... --timeout 30 --help    # exit 0, output contains "Options:"
check "unknown option rejected"       ... --bogus                # exit 2, output contains "unknown option --bogus"
check "doctor sees every local tool"  ... --prereqs-only         # output contains "Prerequisites missing" or "All prerequisites hold", and no line starting "  - cao-server:", "  - CAO settings:", "  - herdr:", "  - Inbox:"
check "second run starts clean"       ... --prereqs-only         # same assertion, run again right after
check "/out reaches the host"         ... bash -c 'touch /out/.smoke-probe'   # then test -f .local/integration-check/.smoke-probe on the host, and remove it
```

The doctor assertion holds with or without credentials: without them only GitHub lines are missing.

- [ ] **Step 2: Run it to see the new lines fail**

Run: `bash docker/integration/smoke-test.sh`
Expected: Task 1's lines PASS; the startup lines FAIL (the placeholder starts nothing; `--help` fails because there is no `--help` command), exit 1.

- [ ] **Step 3: Write `entrypoint.sh`**

`#!/usr/bin/env bash`, `set -euo pipefail`. Functions:

- `wait_for NAME CMD...`: run CMD (output discarded) every second until it succeeds or `INTEGRATION_STARTUP_TIMEOUT` seconds pass; on success print `startup: NAME ready`; on timeout print `startup: NAME did not answer within Ns`, the last 20 lines of its log, and return 1.
- `start_tools`, in this order:
  1. `herdr server` in the background, log to `herdr.log`; `wait_for herdr` on `herdr status server | grep -q running`. (Confirm with `herdr server --help` that the bare command runs the headless server.)
  2. `cao config set terminal.backend herdr`, `cao config set terminal.herdr_session default`.
  3. `cao install` each `/work/.ginflow/agents/*.md`.
  4. `cao-server` in the background, log to `cao-server.log`; `wait_for cao-server` on `curl -s -o /dev/null http://localhost:9889/health`.
  5. `plannotator inbox --background --no-open`, log to `inbox.log`; `wait_for Inbox` on `plannotator inbox status`.
- Dispatch:
  - no arguments, or the first starts with `-`: the check. If `start_tools` fails, exit 3. Unless the arguments contain `--out`, `--help`, `-h` or `--prereqs-only`, append `--out /out/$(date -u +%Y%m%dT%H%M%SZ)`. Then `exec node /work/gorch/bin/integration-check.js "$@"`.
  - otherwise (`gh auth login`, `bash`, `cao ...`): run `start_tools`; on failure print `startup failed; running the command anyway` and go on. `exec "$@"`.

- [ ] **Step 4: Run the smoke test**

Run: `bash docker/integration/smoke-test.sh`
Expected: every line PASS, exit 0.

- [ ] **Step 5: Write the docs**

`gorch/USAGE.md`, a subsection `### Running it in Docker` at the end of `## Doctor`:
- one-time: copy `docker/integration/integration.env.example` to `integration.env` and fill it in; an App key goes in `docker/integration/secrets/github-app.pem`; log in to `omp` on the host first (its `~/.omp` is mounted read-write); `docker compose run --rm integration gh auth login` as yourself, never the bot (kept in the `gh-config` volume);
- `docker compose build`; `docker compose run --rm integration --prereqs-only`; `docker compose run --rm integration` (arguments go to the check; saved responses land in `.local/integration-check/<UTC time>/`);
- a `.ginflow/.env.local` in the checkout overrides `integration.env`;
- `bash docker/integration/smoke-test.sh` checks the image itself without credentials;
- a startup failure exits 3 and prints the tool's log.

`README.md`, under `## Development`, one line: `docker compose run --rm integration` runs the integration check in a container; see `gorch/USAGE.md` → Running it in Docker.

- [ ] **Step 6: Commit**

```bash
git add docker/integration/entrypoint.sh docker/integration/smoke-test.sh gorch/USAGE.md README.md
git commit -m "feat(docker): start the tools and run the integration check in the container"
```

---

## After the plan (the operator, not the implementer)

Fill in `integration.env`, run `gh auth login` in the container, then `docker compose run --rm integration --prereqs-only` and the full run. The full run costs model credits and is the real proof; its result goes on issue #25.
