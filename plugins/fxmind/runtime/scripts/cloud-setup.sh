#!/usr/bin/env bash
# fxmind setup for cloud sessions (Claude Code on the web / Claude Projects threads).
#
# NOT NEEDED with the plugin from 1.2.48 on: the plugin carries the runtime and installs its
# dependencies itself. Kept only for older plugin versions.
#
# Paste into the cloud environment's "Setup script" (Project settings > Environment),
# or call it from there:
#   curl -fsSL https://raw.githubusercontent.com/proelias7/fxmind/main/scripts/cloud-setup.sh | bash
#
# It installs the fxmind runtime globally so the plugin's MCP (installed on your
# claude.ai account) can start in every cloud thread. It never touches the repository.
# Optional: FXMIND_REF=<tag|branch|sha> pins the version (default: main). It must match
# the plugin version on your account, or the plugin MCP refuses to start.
set -euo pipefail

REF="${FXMIND_REF:-main}"
SOURCE="github:proelias7/fxmind#${REF}"

if ! command -v node >/dev/null 2>&1; then
  echo "[fxmind] Node.js not found; install Node.js 20.9+ in this environment first." >&2
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=9)?0:1)'; then
  echo "[fxmind] Node.js $(node -v) is too old; fxmind needs 20.9+." >&2
  exit 1
fi

echo "[fxmind] installing ${SOURCE} globally..."
npm install -g --no-fund --no-audit "${SOURCE}"

ROOT="$(npm root -g)/fxmind"
if [ ! -f "${ROOT}/scripts/mcp-server.js" ]; then
  echo "[fxmind] install finished but ${ROOT}/scripts/mcp-server.js is missing." >&2
  exit 1
fi
echo "[fxmind] ok: $(node -p "require('${ROOT}/package.json').version") at ${ROOT}"
