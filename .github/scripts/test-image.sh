#!/usr/bin/env bash
# Starts an image with the quick-start Compose file and uses it: the page, a file in one request and over a restart,
# and a file in pieces. The tests run the source; this is the check of what an image adds to it: another user, a
# read-only file system, Node's permission model, the built page, the volume and the health check.
#
# Needs Docker, curl and jq, and port 3000 free. The image is a local one, under the name the Compose file gives it.
#
# Usage: IMAGE_TAG=<tag> .github/scripts/test-image.sh
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${IMAGE_TAG:?the tag of the image to start}"
site=http://127.0.0.1:3000
api=$site/api/vault
work=$(mktemp -d)

quickstart() { docker compose -p archivum-image-test -f docker-compose.quickstart.yml "$@"; }
# Up and healthy: what stands in front of a container goes by its health check.
start() { quickstart up -d --wait --wait-timeout 120 --no-build --pull never; }
fail() { echo "FAIL  $1"; exit 1; }

finish() {
  local status=$?
  [[ $status == 0 ]] || quickstart logs --tail 40
  quickstart down -v > /dev/null 2>&1
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT

# back <what> <vault id>: the one download the vault has gives the file, and there is no second
back() {
  curl -fsS -o "$work/back" "$api/$2/download"
  cmp "$work/file" "$work/back"
  [[ $(curl -sS -o /dev/null -w '%{http_code}' "$api/$2/download") == 404 ]] || fail "$1: there is a second download"
  echo "ok    $1"
}

start
script=$(curl -fsS "$site/" | grep -oE '/assets/[^"]+\.js' | head -n 1) || fail 'the page names no script'
[[ $(curl -fsS -o /dev/null -w '%{content_type}' "$site$script") == *javascript* ]] || fail 'the script of the page is missing'
echo 'ok    the page and its script'

head -c 200000 /dev/urandom > "$work/file"
id=$(curl -fsS -F maxDownloads=1 -F "file=@$work/file" "$api" | jq -er .vaultId)
quickstart restart
start
back 'a file in one request, over a restart' "$id"

session=$(curl -fsS --json '{"totalSize": 200000, "maxDownloads": 1}' "$api/upload/init")
upload="$api/upload/$(jq -er .uploadId <<< "$session")"
token="x-session-token: $(jq -er .sessionToken <<< "$session")"
curl -fsS -o /dev/null -H "$token" -F chunkIndex=0 -F "chunk=@$work/file" "$upload/chunk"
id=$(curl -fsS -X POST -H "$token" "$upload/complete" | jq -er .vaultId)
back 'a file in pieces' "$id"

[[ $(docker inspect -f '{{.RestartCount}}' "$(quickstart ps -q)") == 0 ]] || fail 'the server ended by itself'
errors=$(quickstart logs --no-log-prefix | jq -Rr 'fromjson? | select(.level >= 50) | .msg')
[[ -z $errors ]] || fail "errors in the log: $errors"
echo 'ok    the server never ended by itself and has no error in its log'
