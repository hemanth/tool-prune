#!/usr/bin/env bash
set -euo pipefail

# Mount multiple MCP servers behind tool-prune-mcp into openai/mcpfs (mcpfs-fusefs).
# Instead of exposing every upstream tool in tools/, mcpfs only sees the calibrated
# top-K pruned tools (with compacted schemas) for QUERY while transparently forwarding
# tools/call, resources/list, resources/read, and prompts/list to the owning upstream.
#
# Usage:
#   ./examples/mcpfs/mount-pruned.sh [mount-dir]
#
# Environment overrides:
#   QUERY       Task query to focus tool selection (default: "inspect GitHub pull requests and query Postgres tables")
#   TOP_K       Max tools to expose (default: 5)
#   MAX_TOKENS  Optional schema token budget (default: 1500)
#   UPSTREAM_1  First upstream MCP server (default: https://api.githubcopilot.com/mcp/)
#   UPSTREAM_2  Second upstream MCP server (default: stdio://npx -y @modelcontextprotocol/server-postgres postgresql://localhost/mydb)
#   HTTP_PORT   If set (e.g. 8787), runs tool-prune-mcp in Streamable HTTP mode and mounts http://127.0.0.1:$HTTP_PORT/mcp

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
PROXY_BIN="${REPO_ROOT}/js/bin/tool-prune-mcp.js"

MOUNT_DIR="${1:-/tmp/pruned-mcp}"
QUERY="${QUERY:-inspect GitHub pull requests and query Postgres tables}"
TOP_K="${TOP_K:-5}"
MAX_TOKENS="${MAX_TOKENS:-1500}"
UPSTREAM_1="${UPSTREAM_1:-https://api.githubcopilot.com/mcp/}"
UPSTREAM_2="${UPSTREAM_2:-stdio://npx -y @modelcontextprotocol/server-postgres postgresql://localhost/mydb}"

mkdir -p "${MOUNT_DIR}"

if ! command -v mcpfs-fusefs >/dev/null 2>&1; then
  echo "error: mcpfs-fusefs not found in PATH. Install openai/mcpfs first." >&2
  echo "see: https://github.com/openai/mcpfs" >&2
  exit 1
fi

if [[ -n "${HTTP_PORT:-}" ]]; then
  echo "Starting tool-prune-mcp Streamable HTTP proxy on http://127.0.0.1:${HTTP_PORT}/mcp ..."
  node "${PROXY_BIN}" \
    --http "${HTTP_PORT}" \
    --query "${QUERY}" \
    --top-k "${TOP_K}" \
    --max-tokens "${MAX_TOKENS}" \
    --allow-retarget \
    --upstream "${UPSTREAM_1}" \
    --upstream "${UPSTREAM_2}" &
  PROXY_PID=$!
  trap 'kill "${PROXY_PID}" 2>/dev/null || true' EXIT

  sleep 1
  echo "Mounting pruned MCP proxy at ${MOUNT_DIR} ..."
  exec mcpfs-fusefs mount "http://127.0.0.1:${HTTP_PORT}/mcp" "${MOUNT_DIR}"
else
  echo "Mounting pruned MCP proxy via stdio:// at ${MOUNT_DIR} ..."
  echo "  query:      ${QUERY}"
  echo "  top-k:      ${TOP_K}"
  echo "  max-tokens: ${MAX_TOKENS}"
  exec mcpfs-fusefs mount stdio:// "${MOUNT_DIR}" -- \
    node "${PROXY_BIN}" \
      --query "${QUERY}" \
      --top-k "${TOP_K}" \
      --max-tokens "${MAX_TOKENS}" \
      --allow-retarget \
      --upstream "${UPSTREAM_1}" \
      --upstream "${UPSTREAM_2}"
fi
