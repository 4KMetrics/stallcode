#!/usr/bin/env bash
# Preview a PR locally on LOCAL bindings (D1/KV/dummy secrets — click freely):
#   ./scripts/preview-pr.sh 144
# Serves at https://127.0.0.1:8788 (self-signed cert — accept the warning).
set -euo pipefail
pr="${1:?usage: preview-pr.sh <pr-number>}"
gh pr checkout "$pr"
# wrangler dev hot-reloads worker code but NOT the static-asset manifest: a
# leftover server on the port serves fresh HTML pointing at hashes it cannot
# resolve (404 CSS, unstyled page). Evict any squatter before serving.
lsof -ti :8788 | xargs kill 2>/dev/null || true
npm run build
npm run e2e:vars
npm run migrate:local
exec npx wrangler dev --config dist/server/wrangler.json --persist-to .wrangler/state --port 8788 --ip 127.0.0.1 --local-protocol https
