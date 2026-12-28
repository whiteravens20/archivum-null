#!/usr/bin/env bash
# Starts an image with the quick-start Compose file and sends files through it. The tests run the source; this is the
# check of what an image adds to it: another user, a read-only file system and Node's permission model.
#
# Needs Docker, curl and jq, and port 3000 free. The image is a local one, under the name the Compose file gives it.
#
# Usage: IMAGE_TAG=<tag> .github/scripts/test-image.sh
set -euo pipefail

cd "$(dirname "$0")/../.."
: "${IMAGE_TAG:?the tag of the image to start}"
quickstart() { docker compose -p archivum-image-test -f docker-compose.quickstart.yml "$@"; }
api=http://127.0.0.1:3000/api/vault
work=$(mktemp -d)

finish() {
  local status=$?
  [[ $status == 0 ]] || quickstart logs --tail 40
  quickstart down -v > /dev/null 2>&1
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT

# back <what> <vault id> <file>: the one download the vault has gives the same file, and leaves no vault
back() {
  curl -fsS -o "$work/back" "$api/$2/download"
  cmp "$3" "$work/back"
  [[ $(curl -sS -o /dev/null -w '%{http_code}' "$api/$2/download") == 404 ]] || { echo "$1: there is a second download"; exit 1; }
  echo "ok  $1"
}

quickstart up -d --no-build --pull never
curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o /dev/null http://127.0.0.1:3000/api/health

head -c 200000 /dev/urandom > "$work/file"
id=$(curl -fsS -F maxDownloads=1 -F "file=@$work/file" "$api" | jq -er .vaultId)
back 'a file in one request' "$id" "$work/file"

session=$(curl -fsS --json '{"totalSize": 200000, "maxDownloads": 1}' "$api/upload/init")
upload="$api/upload/$(jq -er .uploadId <<< "$session")"
token="x-session-token: $(jq -er .sessionToken <<< "$session")"
curl -fsS -o /dev/null -H "$token" -F chunkIndex=0 -F "chunk=@$work/file" "$upload/chunk"
id=$(curl -fsS -X POST -H "$token" "$upload/complete" | jq -er .vaultId)
back 'a file in pieces' "$id" "$work/file"
