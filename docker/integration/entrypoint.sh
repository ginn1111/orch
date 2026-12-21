#!/usr/bin/env bash
# Starts the real tools the integration check drives, then runs it:
#   gorch integration [-- check args]               -> node gorch/bin/integration-check.js [check args]
#   gorch integration shell / gh-login             -> bash / gh auth login, after the same startup (see gorch/bin/gorch)
# A tool that does not come up stops the check with exit 3 and the end of its log.
set -euo pipefail

TIMEOUT=${INTEGRATION_STARTUP_TIMEOUT:-60}
LOGS=/tmp/integration-logs
CAO_URL=http://localhost:9889
RELAY_PORT=19400
mkdir -p "$LOGS"

# The bot's token is for the check alone (the plugin hands it only to gh and git push). Herdr, CAO and the Inbox start without it, so the
# agents they run never see it.
without_token() { env -u GINFLOW_GITHUB_TOKEN -u GH_TOKEN -u GITHUB_TOKEN "$@"; }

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
tcp_open() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

# INTEGRATION_HOST_PORTS (space- or comma-separated): host services the mounted configs name as localhost, such as omp's model provider.
# Each port on the container's 127.0.0.1 is relayed to the same port on the host.
relay_host_ports() {
  local port
  for port in ${INTEGRATION_HOST_PORTS//,/ }; do
    if ! tcp_open host.docker.internal "$port"; then
      echo "startup: nothing answers on the host's port $port (INTEGRATION_HOST_PORTS); start that service, or listen on more than 127.0.0.1 if Docker cannot reach it." >&2
      return 1
    fi
    node /usr/local/lib/tcp-relay.js 127.0.0.1 "$port" host.docker.internal "$port" >"$LOGS/host-relay-$port.log" 2>&1 &
    wait_for "host port $port relay" "$LOGS/host-relay-$port.log" tcp_open 127.0.0.1 "$port" || return 1
  done
}

start_tools() {
  # omp's login and settings: compose mounts ~/.omp/agent there on its own, since it may be a symlink out of ~/.omp.
  local agent_dir=${PI_CODING_AGENT_DIR:-/root/.omp/agent}
  if [ ! -d "$agent_dir" ] || [ -z "$(ls -A "$agent_dir" 2>/dev/null)" ]; then
    echo "startup: the omp agent dir $agent_dir is missing or empty, so the agents would run without your omp login." >&2
    echo "         Log in to omp on your machine; compose mounts its ~/.omp/agent (gorch/USAGE.md -> Running it in Docker)." >&2
    return 1
  fi

  relay_host_ports || return 1

  without_token herdr server >"$LOGS/herdr.log" 2>&1 &
  wait_for herdr "$LOGS/herdr.log" herdr_running || return 1

  # Set before cao-server starts, so the restart caveat in USAGE.md never applies here.
  { cao config set terminal.backend herdr && cao config set terminal.herdr_session default; } >"$LOGS/cao-config.log" 2>&1 \
    || { echo "startup: setting CAO's Herdr backend failed:" >&2; cat "$LOGS/cao-config.log" >&2; return 1; }

  local profile
  for profile in /work/.ginflow/agents/*.md; do
    cao install "$profile" >>"$LOGS/cao-install.log" 2>&1 \
      || { echo "startup: cao install $profile failed:" >&2; tail -n 20 "$LOGS/cao-install.log" >&2; return 1; }
  done

  without_token cao-server >"$LOGS/cao-server.log" 2>&1 &
  wait_for cao-server "$LOGS/cao-server.log" curl -s -o /dev/null "$CAO_URL/health" || return 1

  # This container's own throwaway Inbox, never your real one. `--open` is what turns an Inbox on the first time (with no browser here it only
  # prints the address); `--no-connect` keeps it from registering itself with the agents it finds, such as the omp in your mounted ~/.omp.
  without_token plannotator inbox --open --no-connect >"$LOGS/inbox.log" 2>&1 || true
  wait_for Inbox "$LOGS/inbox.log" plannotator inbox status || return 1

  local inbox_port
  inbox_port=$(plannotator inbox status | sed -n 's|^ *URL: *http://[^:]*:\([0-9]*\)/.*|\1|p')
  node /usr/local/lib/tcp-relay.js 0.0.0.0 "$RELAY_PORT" 127.0.0.1 "$inbox_port" >"$LOGS/inbox-relay.log" 2>&1 &
  wait_for "Inbox relay" "$LOGS/inbox-relay.log" curl --noproxy '*' -s -o /dev/null "http://$(hostname -i):$RELAY_PORT/" || return 1
  echo "startup: the Inbox is at http://127.0.0.1:$RELAY_PORT/ on your machine (run with --service-ports). The check's Inbox links name" >&2
  echo "         the container's own port $inbox_port: open them with $RELAY_PORT instead." >&2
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
