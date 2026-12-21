#!/usr/bin/env bash
# Post-deploy smoke checks. Usage: scripts/smoke.sh <base-url> [expected-sha]
# Checks content, not only status, so an SPA HTML fallback cannot pass as an asset.
# Sends no mail: the contact check posts {} and expects a validation error.
set -euo pipefail
base=${1:?usage: smoke.sh <base-url> [expected-sha]}
expected_sha=${2:-${EXPECTED_SHA:-}}
require_nonempty=${SMOKE_REQUIRE_NONEMPTY:-0}
if [[ $require_nonempty != 0 && $require_nonempty != 1 ]]; then
  echo "usage: SMOKE_REQUIRE_NONEMPTY must be 0 or 1 (got: $require_nonempty)" >&2
  exit 2
fi
skip_health=${SMOKE_SKIP_HEALTH:-0}
if [[ $skip_health != 0 && $skip_health != 1 ]]; then
  echo "usage: SMOKE_SKIP_HEALTH must be 0 or 1 (got: $skip_health)" >&2
  exit 2
fi
if [[ $skip_health == 1 && -n $expected_sha ]]; then
  echo "usage: SMOKE_SKIP_HEALTH=1 cannot be combined with expected-sha (legacy pre-#70 Workers do not expose /api/health SHA)" >&2
  exit 2
fi
health_retries=${SMOKE_HEALTH_RETRIES:-6}
health_retry_delay=${SMOKE_HEALTH_RETRY_DELAY:-2}
if ! [[ $health_retries =~ ^(0|[1-9][0-9]?)$ ]] || (( health_retries > 60 )); then
  echo "usage: SMOKE_HEALTH_RETRIES must be an integer 0..60 (got: $health_retries)" >&2
  exit 2
fi
if ! [[ $health_retry_delay =~ ^(0|[1-9][0-9]?)$ ]] || (( health_retry_delay > 60 )); then
  echo "usage: SMOKE_HEALTH_RETRY_DELAY must be an integer 0..60 (got: $health_retry_delay)" >&2
  exit 2
fi
body=$(mktemp)
fail=0

# check <name> <expected-status> <grep-pattern> <curl args...>
check() {
  local name=$1 want=$2 pattern=$3; shift 3
  local got
  got=$(curl -sS --max-time 20 -o "$body" -w '%{http_code}' "$@") || got=curl-error
  if [[ $got == "$want" ]] && LC_ALL=C grep -aq -- "$pattern" "$body"; then
    echo "ok   $name"
  else
    echo "FAIL $name: status $got, want $want and /$pattern/"
    fail=1
  fi
}

check /                 200 '<title>TaiwanHaul'        "$base/"
check /privacy          200 '<title>Privacy Notice'    "$base/privacy"
check /robots.txt       200 '^User-agent:'             "$base/robots.txt"
check /llms.txt         200 '^# TaiwanHaul'            "$base/llms.txt"
check font              200 '^wOF2'                    "$base/assets/fonts/TwemojiCountryFlags.woff2"
# Health: require 200 JSON, D1 ok, status ok or degraded (stale/missing FX still serves TWD), and expected SHA if given.
# Set SMOKE_SKIP_HEALTH=1 ONLY for legacy pre-#70 rollback targets that lack /api/health.
if [[ $skip_health == 1 ]]; then
  echo "skip /api/health (SMOKE_SKIP_HEALTH=1 legacy mode; SHA not verified via /api/health)"
else
  attempt=0
  while true; do
    meta=$(curl -sS --max-time 20 -o "$body" -w '%{http_code} %{content_type}' "$base/api/health") || meta=curl-error
    type=${meta#* }; type=$(tr '[:upper:]' '[:lower:]' <<<"${type%%;*}")
    if [[ ${meta%% *} == 200 && $type =~ ^[[:space:]]*application/json[[:space:]]*$ ]] \
      && jq -se '
        length == 1
        and (.[0].status == "ok" or .[0].status == "degraded")
        and .[0].checks.d1 == "ok"
        and (.[0].sha | type == "string" and length > 0 and . != "unknown")
      ' "$body" >/dev/null 2>&1; then
      health_status=$(jq -r '.status' "$body")
      health_sha=$(jq -r '.sha' "$body")
      if [[ -z $expected_sha || $health_sha == "$expected_sha" ]]; then
        echo "ok   /api/health ($health_status, sha=$health_sha)"
        break
      fi
      if (( attempt < health_retries )); then
        attempt=$((attempt + 1))
        echo "wait /api/health: sha=$health_sha, want $expected_sha (retry $attempt/$health_retries in ${health_retry_delay}s)"
        if (( health_retry_delay > 0 )); then
          sleep "$health_retry_delay"
        fi
        continue
      fi
    fi
    echo "FAIL /api/health: got $meta, body=$(cat "$body"), want 200 application/json with d1=ok, status=ok|degraded${expected_sha:+, sha=$expected_sha}"
    fail=1
    break
  done
fi
# Search: parse the JSON; set SMOKE_REQUIRE_NONEMPTY=1 post-cutover to require non-empty results.
# Default (0) accepts [] so pre-cutover staging and rollback runs do not fail on an unseeded index.
meta=$(curl -sS --max-time 20 -o "$body" -w '%{http_code} %{content_type}' "$base/api/search?q=pineapple%20cake&locale=en&market=SG") || meta=curl-error
type=${meta#* }; type=$(tr '[:upper:]' '[:lower:]' <<<"${type%%;*}")
if [[ $require_nonempty == 1 ]]; then
  search_jq='length == 1 and (.[0].results | type == "array" and length > 0)'
  search_want='non-empty results array'
else
  search_jq='length == 1 and (.[0].results | type == "array")'
  search_want='results array'
fi
if [[ ${meta%% *} == 200 && $type =~ ^[[:space:]]*application/json[[:space:]]*$ ]] \
  && jq -se "$search_jq" "$body" >/dev/null 2>&1; then
  echo "ok   /api/search"
else
  echo "FAIL /api/search: got $meta, want 200 application/json with one JSON document holding a $search_want"
  fail=1
fi
check /api/contact      400 '"error":"validation"'     -X POST -H 'Content-Type: application/json' -H "Origin: $base" -d '{}' "$base/api/contact"

exit $fail
