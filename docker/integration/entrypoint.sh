#!/usr/bin/env bash
# Starts the real tools the integration check drives, then runs it:
#   docker compose run --rm integration [check args]   -> node gorch/bin/integration-check.js [check args]
#   docker compose run --rm integration <command> ...  -> the command, after the same startup (gh auth login, bash, cao ...)
# A tool that does not come up stops the check with exit 3 and the end of its log.
set -euo pipefail

TIMEOUT=${INTEGRATION_STARTUP_TIMEOUT:-60}
LOGS=/tmp/integration-logs
CAO_URL=http://localhost:9889
mkdir -p "$LOGS"

# wait_for NAME LOG CMD...: retry CMD every second until it succeeds or TIMEOUT seconds pass.
wait_for() {
  local name=$1 log=$2 deadline=$((SECONDS + TIMEOUT))
  shift 2
  until "$@" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "startup: $name did not answer within ${TIMEOUT}s; the end of $log:" >&2
      tail -n 20 "$log" >&2 || true
      return 1
    fi
    sleep 1
  done
  echo "startup: $name ready" >&2
}

herdr_running() { herdr status server | grep -qx 'status: running'; }

start_tools() {
  herdr server >"$LOGS/herdr.log" 2>&1 &
  wait_for herdr "$LOGS/herdr.log" herdr_running || return 1

  # Set before cao-server starts, so the restart caveat in USAGE.md never applies here.
  { cao config set terminal.backend herdr && cao config set terminal.herdr_session default; } >"$LOGS/cao-config.log" 2>&1 \
    || { echo "startup: setting CAO's Herdr backend failed:" >&2; cat "$LOGS/cao-config.log" >&2; return 1; }

  local profile
  for profile in /work/.ginflow/agents/*.md; do
    cao install "$profile" >>"$LOGS/cao-install.log" 2>&1 \
      || { echo "startup: cao install $profile failed:" >&2; tail -n 20 "$LOGS/cao-install.log" >&2; return 1; }
  done

  cao-server >"$LOGS/cao-server.log" 2>&1 &
  wait_for cao-server "$LOGS/cao-server.log" curl -s -o /dev/null "$CAO_URL/health" || return 1

  # This container's own throwaway Inbox, never your real one. `--open` is what turns an Inbox on the first time (with no browser here it only
  # prints the address); `--no-connect` keeps it from registering itself with the agents it finds, such as the omp in your mounted ~/.omp.
  plannotator inbox --open --no-connect >"$LOGS/inbox.log" 2>&1 || true
  wait_for Inbox "$LOGS/inbox.log" plannotator inbox status || return 1
}

# The check: no arguments, or options only.
if [ $# -eq 0 ] || [[ $1 == -* ]]; then
  start_tools || exit 3
  out=yes
  for arg in "$@"; do
    case $arg in --out | --help | -h | --prereqs-only) out=no ;; esac
  done
  [ "$out" = yes ] && set -- "$@" --out "/out/$(date -u +%Y%m%dT%H%M%SZ)"
  exec node /work/gorch/bin/integration-check.js "$@"
fi

# Any other command still runs when a tool failed, so you can log in or look around.
start_tools || echo "startup failed; running the command anyway" >&2
exec "$@"
