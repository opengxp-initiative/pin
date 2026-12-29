#!/bin/sh
# Escrows one VPS content key-encryption key (KEK) to the operator's Mac. Run it once for every KEK: the current one,
# and each new KEK before a rotation moves content keys onto it.
# Usage: ./deploy/escrow-kek.sh [content-kek | content-kek-next]   (a file in /opt/pin-private/secrets; default content-kek)
# The key crosses ssh straight into an owner-only file; it is never printed, never placed under var/backups,
# never in the Docker context and never in git. Only fingerprints are shown: the file's SHA-256 and Pin's KEK id
# (`file:` + the first 12 hex of SHA-256("pin-kek-id" || key)), which is what content_keys and the Trail record.
set -eu
. "$(dirname "$0")/host-run.sh"
require_ssh_target
[ -f deploy/compose.yml ] || { echo 'Run from the Pin workspace'; exit 1; }
name=${1:-content-kek}
case "$name" in
  *[!a-z0-9-]*) name=invalid ;;
esac
case "$name" in
  content-kek | content-kek-?*) ;;
  *) echo 'Name a KEK file in /opt/pin-private/secrets, such as content-kek or content-kek-next'; exit 1 ;;
esac
umask 077
remote=/opt/pin-private/secrets/$name
dir=secrets/escrow
partial="$dir/escrow-$$.partial"

mkdir -p "$dir"
chmod 700 "$dir"
trap 'rm -f "$partial"' EXIT

ssh "$PIN_SSH_TARGET" "cat $remote" > "$partial"
[ "$(wc -c < "$partial" | tr -d ' ')" = 32 ] || { echo 'The copied key is not 32 bytes; nothing was kept.'; exit 1; }
local_fp=$(shasum -a 256 "$partial" | cut -d' ' -f1)
remote_fp=$(ssh "$PIN_SSH_TARGET" "sha256sum $remote" | cut -d' ' -f1)
[ "$local_fp" = "$remote_fp" ] || { echo 'Fingerprint mismatch with the VPS; nothing was kept.'; exit 1; }
kek_id=$({ printf pin-kek-id; cat "$partial"; } | shasum -a 256 | cut -c1-12)

for existing in "$dir"/content-kek-*-"$kek_id".bin; do
  [ -e "$existing" ] || continue
  echo "KEK file:$kek_id is already escrowed as $existing; nothing was changed."
  exit 0
done
file="$dir/content-kek-$(date -u +%Y%m%d)-$kek_id.bin"
[ ! -e "$file" ] || { echo "Refusing to overwrite $file."; exit 1; }

chmod 600 "$partial"
mv "$partial" "$file"
printf '%s  %s\n' "$local_fp" "$(basename "$file")" > "$file.sha256"
chmod 600 "$file.sha256"
echo "Escrowed the VPS KEK $name to $file (mode 600)."
echo "Pin KEK id: file:$kek_id"
echo "SHA-256 fingerprint (matches the VPS): $local_fp"
echo
echo 'Next: store this file in your password manager or vault, then keep it offline.'
echo 'Do not copy it into var/backups, the repository or a Docker context. Database backups deliberately exclude it.'
