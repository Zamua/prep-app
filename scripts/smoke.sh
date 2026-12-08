#!/bin/sh
# The deployed public contract. A failure names the check, the URL, the
# status and the start of the body, so a one-off can still be named after
# the fact. SMOKE_PARKED=1 checks a deploy with PREP_PARKED set instead; it
# is never inferred, so a deploy parked by mistake fails.
set -eu

base=${1:?usage: scripts/smoke.sh https://host [expected-build-id]}
expected=${2:-}
parked=${SMOKE_PARKED:-0}
base=${base%/}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

# fail CHECK URL STATUS BODY-FILE REASON
fail() {
  {
    printf 'smoke FAILED: %s\n' "$1"
    printf '  url:    %s\n' "$2"
    printf '  status: %s\n' "$3"
    printf '  reason: %s\n' "$5"
    if [ -s "$4" ]; then
      printf '  body, first 20 lines:\n'
      head -n 20 "$4" | awk '{ print "    " $0 }'
    else
      printf '  body: empty\n'
    fi
  } >&2
  exit 1
}

# fetch CHECK URL OUT [curl args]: the body lands in OUT; anything but a 200
# fails CHECK, a transport error included (status 000). Every request asks not
# to be counted as use.
fetch() {
  check=$1 url=$2 out=$3
  shift 3
  : >"$out"
  if ! status=$(curl -sS --max-time 15 -H 'X-Activity-Skip: 1' -o "$out" -w '%{http_code}' "$@" "$url" 2>"$tmp/curl.err"); then
    fail "$check" "$url" "${status:-000}" "$out" "$(tr '\n' ' ' <"$tmp/curl.err")"
  fi
  [ "$status" = 200 ] || fail "$check" "$url" "$status" "$out" "expected 200"
}

fetch healthz "$base/healthz" "$tmp/healthz"
[ "$(cat "$tmp/healthz")" = ok ] || fail healthz "$base/healthz" 200 "$tmp/healthz" "body is not ok"

landing_url="$base/"
if [ -n "$expected" ]; then
  landing_url="$base/?deploy-check=$expected"
fi
# Just after a deploy, one edge can still answer with the previous build (or,
# when only PREP_PARKED changed, the previous state) while others serve the new
# one, so a stale answer is asked for again for a while.
build_wait=${SMOKE_BUILD_WAIT_S:-60}
deadline=$(($(date +%s) + build_wait))
pause=1
while :; do
  fetch landing "$landing_url" "$tmp/landing.html" -H 'Cache-Control: no-cache'
  grep -qF '<!doctype html>' "$tmp/landing.html" || fail landing "$landing_url" 200 "$tmp/landing.html" "no <!doctype html>"
  grep -qF '<title>' "$tmp/landing.html" || fail landing "$landing_url" 200 "$tmp/landing.html" "no <title>"
  state=0
  ! grep -qF 'data-parked' "$tmp/landing.html" || state=1
  built=1
  [ -z "$expected" ] || grep -qF "$expected" "$tmp/landing.html" || built=0
  [ "$built$state" != "1$parked" ] || break
  served=$(grep -oE '[0-9a-f]{40}' "$tmp/landing.html" | head -n 1 || true)
  left=$((deadline - $(date +%s)))
  if [ "$left" -le 0 ]; then
    [ "$built" = 1 ] || fail landing-build "$landing_url" 200 "$tmp/landing.html" "expected build $expected, page carries ${served:-no build id} after ${build_wait}s"
    fail landing-parked "$landing_url" 200 "$tmp/landing.html" "expected parked=$parked, page is parked=$state after ${build_wait}s"
  fi
  [ "$pause" -le "$left" ] || pause=$left
  printf 'smoke: waiting for build %s parked=%s, page carries %s parked=%s\n' "${expected:-any}" "$parked" "${served:-no build id}" "$state" >&2
  sleep "$pause"
  pause=$((pause * 2))
  [ "$pause" -le 10 ] || pause=10
done

if [ "$parked" = 1 ]; then
  api="$base/api/v1/decks"
  # Its own wait: the edge that answers this can lag the one that served the page.
  deadline=$(($(date +%s) + build_wait))
  while :; do
    status=$(curl -sS --max-time 15 -H 'X-Activity-Skip: 1' -o "$tmp/api" -w '%{http_code}' "$api" 2>"$tmp/curl.err") ||
      fail parked-api "$api" "${status:-000}" "$tmp/api" "$(tr '\n' ' ' <"$tmp/curl.err")"
    if [ "$status" = 503 ] && grep -qF '"detail"' "$tmp/api"; then
      break
    fi
    [ "$(date +%s)" -lt "$deadline" ] || fail parked-api "$api" "$status" "$tmp/api" "expected the JSON 503 after ${build_wait}s"
    sleep 2
  done
  printf 'smoke passed (parked): %s\n' "$base"
  exit 0
fi

fetch manifest "$base/manifest.json" "$tmp/manifest.json"
python3 - "$tmp/manifest.json" 2>"$tmp/py.err" <<'PY' || fail manifest "$base/manifest.json" 200 "$tmp/manifest.json" "$(tail -n 1 "$tmp/py.err")"
import json
import sys

with open(sys.argv[1]) as source:
    manifest = json.load(source)
if manifest.get("short_name") != "prep" or manifest.get("start_url") != "/":
    raise SystemExit("manifest contract mismatch")
PY

fetch openapi "$base/openapi.json" "$tmp/openapi.json"
python3 - "$tmp/openapi.json" 2>"$tmp/py.err" <<'PY' || fail openapi "$base/openapi.json" 200 "$tmp/openapi.json" "$(tail -n 1 "$tmp/py.err")"
import json
import sys

with open(sys.argv[1]) as source:
    document = json.load(source)
if document.get("openapi") != "3.1.0" or document.get("info", {}).get("title") != "prep":
    raise SystemExit("OpenAPI contract mismatch")
if len(document.get("paths", {})) < 1:
    raise SystemExit("OpenAPI paths missing")
PY

printf 'smoke passed: %s\n' "$base"
