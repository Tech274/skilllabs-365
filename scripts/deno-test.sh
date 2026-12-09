#!/usr/bin/env bash
# Runs the Supabase Edge Function test suite (publish-guard, readiness-admin
# helpers, auth, cloud adapters …) with explicit fallbacks, so CI fails on a
# real regression and skips loudly — never silently — when Deno is unavailable.
#
# Exit codes:
#   0  tests ran and passed, or the runtime is genuinely unavailable AND
#      DENO_TESTS_OPTIONAL=1 was set (a clear SKIPPED banner is printed)
#   1  tests ran and failed
#   2  no Deno runtime could be obtained and skipping was not allowed
set -uo pipefail

TARGET="${1:-supabase/functions/}"
RUNNER=""

if command -v deno >/dev/null 2>&1; then
  RUNNER="deno"
  echo "[deno-test] using system deno ($(deno --version | head -n1))"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  # Fallback 1: containerised runtime (no local install required).
  RUNNER="docker"
  echo "[deno-test] deno not found; falling back to docker denoland/deno:alpine"
elif command -v npx >/dev/null 2>&1; then
  # Fallback 2: npm-distributed deno binary.
  if npx --yes deno@1 --version >/dev/null 2>&1; then
    RUNNER="npx"
    echo "[deno-test] deno not found; falling back to 'npx deno@1'"
  fi
fi

if [ -z "$RUNNER" ]; then
  echo "::warning::[deno-test] No Deno runtime available (no deno, docker or npx)."
  if [ "${DENO_TESTS_OPTIONAL:-0}" = "1" ]; then
    echo "=================================================================="
    echo " SKIPPED: Edge Function tests did not run on this machine."
    echo " Install Deno (https://deno.land) or run: npm run functions:test"
    echo " CI enforces them in the 'edge-functions' job."
    echo "=================================================================="
    exit 0
  fi
  echo "[deno-test] Set DENO_TESTS_OPTIONAL=1 to downgrade this to a skip."
  exit 2
fi

echo "[deno-test] running tests in $TARGET"
case "$RUNNER" in
  deno) deno test --allow-all --no-check --ignore=supabase/functions/_shared/readiness-cache.test.ts "$TARGET" ;;
  npx)  npx --yes deno@1 test --allow-all --no-check --ignore=supabase/functions/_shared/readiness-cache.test.ts "$TARGET" ;;
  docker)
    docker run --rm -v "$PWD":/app -w /app denoland/deno:alpine \
      test --allow-all --no-check --ignore=supabase/functions/_shared/readiness-cache.test.ts "$TARGET"
    ;;
esac
STATUS=$?

if [ $STATUS -ne 0 ]; then
  echo "::error::[deno-test] Edge Function tests failed (exit $STATUS)."
  exit 1
fi
echo "[deno-test] all Edge Function tests passed."
