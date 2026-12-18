#!/usr/bin/env bash
# Smoke test for the integration-check image, run on the host: `bash docker/integration/smoke-test.sh`.
# It builds the image, then checks what the container does. It needs no credentials and costs no model credits;
# the real proof is still a full run of the integration check (gorch/USAGE.md -> Running it in Docker).
set -uo pipefail
cd "$(dirname "$0")/../.."

failures=0
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1${2:+: $2}"
  failures=$((failures + 1))
}
# check NAME CMD...: PASS when CMD exits 0; otherwise FAIL with the last lines of its output.
check() {
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then pass "$name"; else fail "$name" "$(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"; fi
}
# in_image SH: run a shell snippet in the image, bypassing the entrypoint (nothing is started).
in_image() { docker compose run --rm -T --entrypoint sh integration -c "$1"; }

if ! docker compose build integration; then
  fail "docker compose build"
  exit 1
fi

# ---- the image ---------------------------------------------------------------------------------------------------
check "node >= 20" in_image 'node -e "process.exit(+process.versions.node.split(\".\")[0] >= 20 ? 0 : 1)"'
check "git >= 2.38" in_image 'git merge-tree -h 2>&1 | grep -q -- --write-tree'
check "herdr 0.9.5" in_image 'herdr --version | grep -qx "herdr 0.9.5"'
check "plannotator 0.29.32" in_image 'plannotator --version | grep -q "0.29.32"'
check "omp 19.6.1" in_image 'omp --version | grep -q "omp/19.6.1"'
check "cao 2.5.5" in_image 'cao --version | grep -q "2.5.5"'
check "cao-server on PATH" in_image 'command -v cao-server'
check "gh on PATH" in_image 'gh --version'
check "git identity" in_image 'test -n "$(git config --system user.email)"'
check "git trusts /work" in_image 'git config --system --get-all safe.directory | grep -qx "\*"'
check "checkout is read-only" in_image '! touch /work/.probe 2>/dev/null'
check "omp login mounted" in_image 'test -d /root/.omp/natives/19.6.1'
check ".omp mount never creates the host dir" sh -c 'docker compose -f compose.yaml config | grep -q "create_host_path: false"'

# ---- startup and the check (the real entrypoint) ---------------------------------------------------------------
# in_container ARGS...: run the service as an operator would, without a terminal.
in_container() { docker compose run --rm -T integration "$@"; }
# expect NAME STATUS PATTERN ARGS...: PASS when `in_container ARGS...` exits STATUS and its output matches PATTERN (grep -E).
expect() {
  local name=$1 want=$2 pattern=$3 out got
  shift 3
  out=$(in_container "$@" 2>&1)
  got=$?
  if [ "$got" -eq "$want" ] && printf '%s' "$out" | grep -qE -- "$pattern"; then pass "$name"; else fail "$name" "exit $got; $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"; fi
}
# The doctor ran, and none of the tools the container starts is reported missing (only GitHub lines may be).
doctor_sees_local_tools() {
  local out
  out=$(in_container --prereqs-only 2>&1)
  printf '%s' "$out" | grep -qE 'Prerequisites missing|All prerequisites hold' || { printf '%s' "$out"; return 1; }
  ! printf '%s' "$out" | grep -E '^  - (cao-server|CAO settings|herdr|Inbox):'
}

check "herdr running after startup" in_container bash -c 'herdr status server | grep -qx "status: running"'
expect "CAO backend is herdr" 0 'herdr' cao config get terminal.backend
expect "CAO herdr session is default" 0 'default' cao config get terminal.herdr_session
check "agent profiles installed" in_container bash -c 'for a in ginflow-implementer ginflow-reviewer ginflow-scribe; do ls /root/.aws/cli-agent-orchestrator/agent-context | grep -q "^$a" || exit 1; done'
check "cao-server answers" in_container curl -s -o /dev/null http://localhost:9889/health
check "Inbox on" in_container plannotator inbox status
expect "--help reaches the check" 0 'Options:' --help
expect "--timeout value kept" 0 'Options:' --timeout 30 --help
expect "unknown option rejected" 2 'unknown option --bogus' --bogus
check "doctor sees every local tool" doctor_sees_local_tools
check "second run starts clean" doctor_sees_local_tools
check "/out is writable" in_container bash -c 'touch /out/.smoke-probe && rm /out/.smoke-probe'
# ---- review fixes --------------------------------------------------------------------------------------------------
# omp's login and settings live in its agent dir, which on some hosts is a symlink out of ~/.omp: it is mounted on its own.
check "omp reads its agent dir" in_container bash -c 'test "$(omp config path)" = /root/.omp-agent && ls -A /root/.omp-agent | grep -q .'
check "a missing omp agent dir stops the check" sh -c '
  out=$(docker compose run --rm -T -e PI_CODING_AGENT_DIR=/nonexistent integration --prereqs-only 2>&1); status=$?
  [ "$status" -eq 3 ] && printf "%s" "$out" | grep -q "omp agent dir" || { printf "exit %s; %s" "$status" "$out" | tail -n 3; exit 1; }'
# The Inbox binds the container's 127.0.0.1 on a random port: it is relayed on 19400 and published on the host's 127.0.0.1.
# As the host's browser asks for it (Plannotator refuses a Host it does not answer on).
check "Inbox reachable from outside the container" in_container bash -c 'curl --noproxy "*" -fsS -o /dev/null -H "Host: 127.0.0.1:19400" "http://$(hostname -i):19400/"'
check "Inbox relay published on the host's 127.0.0.1:19400" sh -c 'docker compose -f compose.yaml config --format json | node -e "
  const ports = JSON.parse(require(\"fs\").readFileSync(0)).services.integration.ports ?? [];
  process.exit(ports.some((p) => p.host_ip === \"127.0.0.1\" && p.published === \"19400\" && p.target === 19400) ? 0 : 1)"'
# The bot's token goes to the check only: never into the environment of Herdr, CAO or the Inbox (the agents run under them).
check "bot token kept from the tools" sh -c '
  docker compose run --rm -T -e GINFLOW_GITHUB_TOKEN=smoke-secret-token -e GH_TOKEN=smoke-secret-token integration bash -c "
    for pid in \$(pgrep -x \"herdr|cao-server|plannotator\"); do
      if tr \"\\0\" \"\\n\" < /proc/\$pid/environ | grep -q smoke-secret-token; then echo \"pid \$pid (\$(tr \"\\0\" \" \" < /proc/\$pid/cmdline)) has it\"; exit 1; fi
    done
    pgrep -x herdr >/dev/null && pgrep -x cao-server >/dev/null && pgrep -x plannotator >/dev/null"'
check "/out is .local/integration-check on the host" sh -c 'docker compose -f compose.yaml config | grep -B1 "target: /out" | grep -q "source: .*/\.local/integration-check$"'

# ---- summary -----------------------------------------------------------------------------------------------------
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
