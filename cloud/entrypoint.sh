#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${AGY_REPO_DIR:-/opt/agy}"
WEB_DIR="${AGY_WEB_DIR:-$REPO_DIR/web}"
DATA_DIR="${AGY_DATA_DIR:-/data}"

# Verify ARM64 host/container architecture
ARCH="$(uname -m)"
if [ "$ARCH" != "aarch64" ] && [ "$ARCH" != "arm64" ] && [ "${AGY_SKIP_CORE:-0}" != "1" ]; then
  echo "[entrypoint] WARNING: Expected Linux ARM64 (aarch64), detected '$ARCH'." >&2
  echo "[entrypoint] core/language_server.tar.xz is an ARM64 binary (use Oracle Cloud ARM64, Hetzner CAX, AWS Graviton, or QEMU binfmt)." >&2
fi

# Build web/generated/** if running directly on a VPS without Docker build step
if [ ! -f "$WEB_DIR/generated/bridge.core.js" ]; then
  echo "[entrypoint] web/generated missing -> running web/build.sh..."
  bash "$WEB_DIR/build.sh"
fi

mkdir -p "$DATA_DIR/projects"

exec node "$REPO_DIR/cloud/server.mjs"
