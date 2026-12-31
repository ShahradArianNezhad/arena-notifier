#!/usr/bin/env bash
#
# Start Agent Ping — the dashboard plus your personal webhook URL.
#
#   ./start.sh                            # → http://localhost:8787
#   PORT=9000 ./start.sh                  # any env var server.js understands
#   AGENTPING_NTFY_PROXY=off ./start.sh   # e.g. send ntfy traffic directly
#
# There is no install step: Agent Ping has no dependencies, it only needs Node 18.17+.

set -euo pipefail

cd "$(dirname "$0")/agent-ping"

if ! command -v node >/dev/null 2>&1; then
  echo "start.sh: node is not on PATH — install Node 18.17+ from https://nodejs.org" >&2
  exit 1
fi

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 18 ]; then
  echo "start.sh: Node $(node -p 'process.versions.node') is too old — Agent Ping needs 18.17+ (global fetch)." >&2
  exit 1
fi

exec node server.js "$@"
