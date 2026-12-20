#!/usr/bin/env sh
# Cloud BROWSER / xdg-open hook: emits ANTIGRAVITY_OPEN_URL so cloud/server.mjs
# forwards Google OAuth or preview links straight to the connected iPhone PWA.
if [ -n "$1" ]; then
  printf 'ANTIGRAVITY_OPEN_URL: %s\n' "$1"
fi
exit 0
