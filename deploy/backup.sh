#!/bin/sh
# Private backup: Postgres dump, artifact volume and an independent Trail checkpoint, then 30-day pruning.
# From the Mac (default): pulls over ssh into var/backups. On the VPS (PIN_ON_HOST=1, used by the systemd timer):
# writes to PIN_BACKUP_DIR (default /var/backups/pin). Same-host backups are not disaster recovery; see the runbook.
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
keep_days=${PIN_BACKUP_KEEP_DAYS:-30}
case "$keep_days" in ''|*[!0-9]*) echo 'PIN_BACKUP_KEEP_DAYS must be a number of days' >&2; exit 1;; esac
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$dir"
chmod 700 "$dir"
# Restrict output: pg_dump includes private credentials, budgets and retained records.
umask 077
# Write to .partial and rename, so a failed capture never looks like a complete backup.
capture() {
  host_run "$1" > "$dir/$2.partial"
  mv "$dir/$2.partial" "$dir/$2"
}
trap 'rm -f "$dir"/pin-*.partial' EXIT
# The checkpoint comes first: the dump is taken later, so it always contains every checkpointed head, and
# restore-check.sh can require each of them even when events are appended while the backup runs.
capture 'docker exec pin-private-db-1 psql -U pin -d pin -Atc "SELECT workspace,seq,hash FROM events e WHERE seq=(SELECT max(seq) FROM events WHERE workspace=e.workspace)"' "pin-checkpoint-$stamp.txt"
capture 'docker exec pin-private-db-1 pg_dump -U pin -Fc pin' "pin-$stamp.dump"
capture 'docker run --rm -v pin-private_artifacts:/data:ro alpine:3.22 tar -C /data -czf - .' "pin-artifacts-$stamp.tgz"
# Signed anchors and their public key: when run from the Mac this is the independent off-host copy that keeps
# a later database rewrite detectable (scripts/verify-trail.ts).
capture 'docker run --rm -v pin-private_anchors:/data:ro alpine:3.22 sh -c "cat /data/anchors.jsonl 2>/dev/null; true"' "pin-anchors-$stamp.jsonl"
capture 'docker run --rm -v pin-private_anchors:/data:ro alpine:3.22 sh -c "cat /data/anchor-key-*.pub 2>/dev/null; true"' "pin-anchor-key-$stamp.pub"
# The anchor witness's own hash-chained head logs, one per key, and its signed key-rotation record that links them
# (verify with verify-trail.ts --witness-log or pin-witness verify-log [--rotations]). The witness key is never copied.
capture 'docker run --rm -v pin-private_witness:/data:ro alpine:3.22 sh -c "cd /data && ls heads-*.jsonl rotations.jsonl 2>/dev/null > /tmp/list; if [ -s /tmp/list ]; then tar -czf - -T /tmp/list; fi"' "pin-witness-heads-$stamp.tgz"
# Prune only after a complete new backup exists, and only our own three file shapes in this directory.
# The content KEK and secrets/ are never under it.
find "$dir" -maxdepth 1 -type f -mtime +"$keep_days" \( -name 'pin-2*.dump' -o -name 'pin-artifacts-2*.tgz' -o -name 'pin-checkpoint-2*.txt' -o -name 'pin-anchors-2*.jsonl' -o -name 'pin-anchor-key-2*.pub' -o -name 'pin-witness-heads-2*.tgz' \) -exec rm -f {} +
echo "Private backup and independent Trail checkpoint retained under $dir for $stamp (older than $keep_days days pruned)"
