#!/usr/bin/env bash
# The UI screenshot lab: renders the real Svelte UI against the fake backend of the unit tests, and
# the real extension pages against stubbed chrome APIs, in headless browsers, and writes PNGs.
#
#   bash scripts/ui-shots/run.sh                    # everything in Chromium, plus the app in WebKit
#   bash scripts/ui-shots/run.sh --only detail      # only shots whose name contains "detail" (a comma separates several)
#   bash scripts/ui-shots/run.sh --engine chromium  # one engine (chromium or webkit)
#   MYPASS_SHOTS_PORT=1441 bash scripts/ui-shots/run.sh   # beside a run in another checkout
#
# It never starts the MyPass app and never reads a vault, the Keychain or a browser profile: the
# data is the fictitious set in seed.ts and every browser is a fresh, empty Playwright context.
# Output: scripts/ui-shots/out/ (git-ignored), with an INDEX.md listing every file.
set -euo pipefail

lab="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$lab/../.." && pwd)"

command -v pnpm >/dev/null || { echo "ui-shots: pnpm is required (see BUILD.md)" >&2; exit 1; }

# Vite, Svelte and the UI's own dependencies come from the repository install.
[ -d "$root/node_modules" ] || (cd "$root" && pnpm install --frozen-lockfile)

# Playwright has its own manifest and lockfile here, so the app's stay free of it. The browsers are
# kept inside this folder's node_modules as well, away from the per-user cache.
export PLAYWRIGHT_BROWSERS_PATH=0
(cd "$lab" && pnpm install --ignore-workspace --frozen-lockfile --silent)
(cd "$lab" && pnpm --ignore-workspace exec playwright install --only-shell chromium webkit)

exec node "$lab/capture.mjs" "$@"
