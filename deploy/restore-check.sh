#!/bin/sh
# Pass a UTC stamp, or `latest`. Mac (default) reads var/backups; PIN_ON_HOST=1 reads PIN_BACKUP_DIR on the VPS.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/host-run.sh"
backup_mode
if [ "${PIN_ON_HOST:-0}" = 1 ]; then
  dir=${PIN_BACKUP_DIR:-/var/backups/pin}
else
  [ -f deploy/compose.yml ] || exit 1
  dir=var/backups
fi
stamp=${1:?Pass the UTC stamp of a backup, or latest}
if [ "$stamp" = latest ]; then
  newest=$(ls "$dir"/pin-checkpoint-*.txt 2>/dev/null | sort | tail -n 1)
  [ -n "$newest" ] || { echo 'No backup found' >&2; exit 1; }
  stamp=${newest##*/pin-checkpoint-}
  stamp=${stamp%.txt}
fi
case "$stamp" in *[!0-9TZ]*|'') exit 1;; esac
dump="$dir/pin-$stamp.dump"
archive="$dir/pin-artifacts-$stamp.tgz"
checkpoint="$dir/pin-checkpoint-$stamp.txt"
[ -f "$dump" ] && [ -f "$archive" ] && [ -f "$checkpoint" ] || exit 1
restore_id="pin_restore_$(date -u +%Y%m%d%H%M%S)"
volume_id="$restore_id"
# Unique disposable targets; production DB and artifact volume are never restored over.
host_run "docker exec pin-private-db-1 createdb -U pin $restore_id; docker volume create $volume_id >/dev/null"
trap 'host_run "docker exec pin-private-db-1 dropdb -U pin $restore_id; docker volume rm $volume_id >/dev/null"' EXIT
host_run "docker exec -i pin-private-db-1 pg_restore -U pin --no-owner -d $restore_id" < "$dump"
host_run "docker run --rm -i -v $volume_id:/data alpine:3.22 tar -C /data -xzf -" < "$archive"
# Each workspace has its own hash chain; fail unless every link verifies. A NULL hash, prev_hash or payload is a
# broken link (bool_and alone would skip it).
chain=$(host_run "docker exec pin-private-db-1 psql -U pin -d $restore_id -v ON_ERROR_STOP=1 -Atc \"WITH chain AS (SELECT *,lag(hash,1,repeat('0',64)) OVER (PARTITION BY workspace ORDER BY seq) AS expected_prev FROM events) SELECT count(*)||'|'||COALESCE(bool_and(COALESCE(prev_hash=expected_prev AND hash=encode(digest(prev_hash||E'\\n'||payload_text,'sha256'),'hex'),false)),true) FROM chain\"")
echo "Restored events|chain valid: $chain"
[ "${chain##*|}" = true ] || { echo 'Trail chain verification failed' >&2; exit 1; }
# Every head in the independently captured checkpoint must be in the restored chain with the same hash. `seq` is the
# table's primary key, so it names one row. The dump is taken after the checkpoint and may hold later events.
seqs=$(cut -d'|' -f2 "$checkpoint" | paste -sd, -)
case "$seqs" in *[!0-9,]*) echo 'Saved checkpoint is malformed' >&2; exit 1;; esac
if [ -n "$seqs" ]; then
  # Both sides sorted bytewise here: the database's collation and this shell's locale need not agree.
  head=$(host_run "docker exec pin-private-db-1 psql -U pin -d $restore_id -v ON_ERROR_STOP=1 -Atc \"SELECT workspace,seq,hash FROM events WHERE seq IN ($seqs)\"" | LC_ALL=C sort)
  [ "$head" = "$(LC_ALL=C sort "$checkpoint")" ] || { echo 'Restored Trail head does not match the saved checkpoint' >&2; exit 1; }
else
  [ "${chain%%|*}" = 0 ] || { echo 'Saved checkpoint is empty but the restored Trail is not' >&2; exit 1; }
fi
echo 'Restored_trail_head_matches_checkpoint'
host_run "docker run --rm -v $volume_id:/data:ro alpine:3.22 sh -c 'cd /data; for path in *; do [ -f \"\$path\" ] || continue; actual=\$(sha256sum \"\$path\"); [ \"\${actual%% *}\" = \"\$path\" ] || exit 1; done; echo Restored_artifact_digests_valid'"
echo 'Disposable database and artifact restore checks completed; temporary targets removed on exit.'
