#!/usr/bin/env bash
# Scenix Immich DEMO seeder — temporary demo box only (see docs/IMMICH-DEMO.md).
# Creates the admin account, mints an API key, uploads $MEDIA_DIR, and builds the
# "Goa 2024" + "Family" albums. JSON summary (userId, apiKey, album ids) -> stdout,
# progress -> stderr.
#
#   BASE=http://127.0.0.1:2283/api EMAIL=scenix-demo@scenix.local PASSWORD=scenixdemo123 \
#     bash scripts/immich-demo-seed.sh [MEDIA_DIR] > ~/immich-demo/seed-result.json
#
# Needs curl, jq, GNU date. The account step is idempotent (falls back to /auth/login);
# re-running the whole script uploads the files again as new assets.
set -euo pipefail

BASE="${BASE:-http://127.0.0.1:2283/api}"
EMAIL="${EMAIL:-scenix-demo@scenix.local}"
PASSWORD="${PASSWORD:-scenixdemo123}"
KEY_NAME="${KEY_NAME:-scenix-tv-demo}"
MEDIA_DIR="${1:-$HOME/immich-demo/media}"
COOKIE="$(mktemp)"; trap 'rm -f "$COOKIE"' EXIT

echo "== 1. admin account ==" >&2
resp=$(curl -sS -c "$COOKIE" -X POST "$BASE/auth/admin-sign-up" \
        -H 'Content-Type: application/json' \
        -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Scenix Demo\"}" || true)
case "$resp" in
  *'"email"'*) echo "created admin $EMAIL" >&2 ;;
  *) echo "admin-sign-up -> ${resp:0:160}; using /auth/login instead" >&2
     curl -sS -c "$COOKIE" -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
       -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" >/dev/null ;;
esac
USERID=$(curl -sS -b "$COOKIE" "$BASE/users/me" | jq -r .id)
echo "userId=$USERID" >&2

echo "== 2. api key (permissions=[all]) ==" >&2
# v3.4.1 returns the usable value as .secret (the old docs call it .key) -> fall back defensively.
KEYJSON=$(curl -sS -b "$COOKIE" -X POST "$BASE/api-keys" -H 'Content-Type: application/json' \
          -d "{\"name\":\"$KEY_NAME\",\"permissions\":[\"all\"]}")
KEY=$(printf '%s' "$KEYJSON" | jq -r '.secret // .key // empty')
echo "apiKey=${KEY:0:8}… len=${#KEY}" >&2

# v3.4.1 upload = single-step multipart POST /api/assets (no deviceAssetId/checksum fields).
upload() { # $1=file $2=epoch-seconds  -> prints asset id
  local iso; iso=$(date -u -d "@$2" +%Y-%m-%dT%H:%M:%S.000Z)
  curl -sS -H "x-api-key: $KEY" -X POST "$BASE/assets" \
    -F "assetData=@$1" -F "fileCreatedAt=$iso" -F "fileModifiedAt=$iso" | jq -r .id
}

echo "== 3. uploads ==" >&2
GOA=(); VID=(); FAM=(); n=0
for f in "$MEDIA_DIR"/images/goa_*.jpg; do                 # Goa trip: from 2024-01-15, ~2h apart
  [ -e "$f" ] || continue
  GOA+=("$(upload "$f" $((1705276800 + n*7200)))"); n=$((n+1))
done
for f in "$MEDIA_DIR"/video/*; do                          # videos sit inside the Goa album
  [ -e "$f" ] || continue
  VID+=("$(upload "$f" $((1707500000 + n*3600)))"); n=$((n+1))
done
n=0
for f in "$MEDIA_DIR"/images/fam_*.jpg; do                 # Family: from 2023-04-01, daily
  [ -e "$f" ] || continue
  FAM+=("$(upload "$f" $((1680307200 + n*86400)))"); n=$((n+1))
done
echo "uploaded goaImages=${#GOA[@]} videos=${#VID[@]} familyImages=${#FAM[@]}" >&2

arr() { [ $# -eq 0 ] && { echo '[]'; return; }; printf '%s\n' "$@" | jq -R . | jq -sc .; }

echo "== 4. albums ==" >&2
mk_album() { # $1=name $2=desc rest=ids -> full AlbumResponseDto
  jq -nc --arg n "$1" --arg d "$2" --argjson ids "$(arr "${@:3}")" \
     '{albumName:$n, description:$d, assetIds:$ids}' \
  | curl -sS -H "x-api-key: $KEY" -H 'Content-Type: application/json' -X POST "$BASE/albums" -d @-
}
GOA_ALBUM=$(mk_album "Goa 2024" "Scenix demo album (images + videos)" "${GOA[@]}" "${VID[@]}")
FAM_ALBUM=$(mk_album "Family"   "Scenix demo album (images)"          "${FAM[@]}")

jq -n --arg base "$BASE" --arg email "$EMAIL" --arg password "$PASSWORD" --arg key "$KEY" \
      --arg user "$USERID" --argjson goa "$GOA_ALBUM" --argjson fam "$FAM_ALBUM" \
      --argjson goaIds "$(arr "${GOA[@]}")" --argjson vidIds "$(arr "${VID[@]}")" \
      --argjson famIds "$(arr "${FAM[@]}")" \
  '{baseUrl:$base, email:$email, password:$password, apiKey:$key, userId:$user,
    albums:[{name:$goa.albumName,id:$goa.id,assetCount:$goa.assetCount,
             startDate:$goa.startDate,endDate:$goa.endDate,thumbnail:$goa.albumThumbnailAssetId},
            {name:$fam.albumName,id:$fam.id,assetCount:$fam.assetCount,
             startDate:$fam.startDate,endDate:$fam.endDate,thumbnail:$fam.albumThumbnailAssetId}],
    uploadedAssetIds:{goaImages:$goaIds,videos:$vidIds,familyImages:$famIds}}'
