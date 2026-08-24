#!/usr/bin/env bash
# Full production verification: clean install, lint, typecheck, build, tests.
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci
npm run lint
npm run typecheck
npx tsx scripts/check-function-config.ts
npx tsx scripts/check-csp-fonts.ts
npm run build
npm test
bash scripts/deno-check.sh
deno test --allow-all --no-check --ignore=supabase/functions/_shared/readiness-cache.test.ts supabase/functions/
echo "All verification steps passed."
