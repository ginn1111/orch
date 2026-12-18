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

# ---- summary -----------------------------------------------------------------------------------------------------
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
