#!/bin/sh
# Ready-made PIN_OFFSITE_CMD hook: `PIN_OFFSITE_CMD='sh /opt/pin-private/deploy/offsite-restic.sh "$1"'`.
# Copies the latest backup set into an encrypted restic repository (S3-compatible or SFTP), forgets snapshots older
# than 30 days (erased content must not outlive the documented retention off-host) and runs a weekly partial read check.
# Settings: /etc/pin/restic.env (root-only, sourced here so credentials never sit in the environment of other
# processes): RESTIC_REPOSITORY, RESTIC_PASSWORD_FILE, optional AWS_* for S3, PIN_RESTIC_KEEP_WITHIN (default 30d),
# PIN_RESTIC_CHECK_DAY (ISO weekday, default 7 = Sunday). Output goes to the caller's log (scheduled-job.sh).
set -eu
dir=${1:?backup directory}
env_file=${PIN_RESTIC_ENV:-/etc/pin/restic.env}
umask 077
if [ -f "$env_file" ]; then
  set -a; . "$env_file"; set +a
fi
: "${RESTIC_REPOSITORY:?RESTIC_REPOSITORY is not set}"
: "${RESTIC_PASSWORD_FILE:?RESTIC_PASSWORD_FILE is not set}"
# A password in argv or env would leak through ps; only the file is accepted.
unset RESTIC_PASSWORD RESTIC_PASSWORD_COMMAND RESTIC_KEY_HINT
[ -f "$RESTIC_PASSWORD_FILE" ] || { echo "restic password file $RESTIC_PASSWORD_FILE is missing" >&2; exit 1; }
mode=$(stat -c %a "$RESTIC_PASSWORD_FILE" 2>/dev/null || stat -f %Lp "$RESTIC_PASSWORD_FILE")
case "$mode" in 400|600) ;; *) echo "restic password file must be mode 600 or 400, found $mode" >&2; exit 1;; esac
keep=${PIN_RESTIC_KEEP_WITHIN:-30d}
case "$keep" in [0-9]*d) ;; *) echo 'PIN_RESTIC_KEEP_WITHIN must look like 30d' >&2; exit 1;; esac
command -v restic >/dev/null || { echo 'restic is not installed' >&2; exit 1; }

# Latest set = the five Pin file shapes sharing the newest stamp. Nothing else in the directory, and never the KEK
# or secrets/, is ever listed.
latest=$(ls "$dir" | sed -n 's/^pin-\([0-9]\{8\}T[0-9]\{6\}Z\)\.dump$/\1/p' | sort | tail -1)
[ -n "$latest" ] || { echo "no complete backup found in $dir" >&2; exit 1; }
list=$(mktemp)
trap 'rm -f "$list"' EXIT
for f in "pin-$latest.dump" "pin-artifacts-$latest.tgz" "pin-checkpoint-$latest.txt" "pin-anchors-$latest.jsonl" "pin-anchor-key-$latest.pub" "pin-witness-heads-$latest.tgz"; do
  [ -f "$dir/$f" ] && printf '%s\n' "$dir/$f" >> "$list"
done
if grep -q -i -E 'kek|secrets' "$list"; then echo 'refusing to upload key material' >&2; exit 1; fi

restic cat config >/dev/null 2>&1 || restic init
restic backup --files-from "$list" --host pin --tag "pin-$latest" --quiet
# One group, so snapshots with different file names still age out together.
restic forget --keep-within "$keep" --group-by host --prune --quiet
if [ "$(date -u +%u)" = "${PIN_RESTIC_CHECK_DAY:-7}" ]; then
  restic check --read-data-subset=5%
fi
echo "restic copy of $latest done"
