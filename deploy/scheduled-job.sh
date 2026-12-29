#!/bin/sh
# Runs on the VPS under systemd: `scheduled-job.sh backup` or `scheduled-job.sh restore-check`.
# Logs to /var/log/pin/<job>.log. On failure it raises an alert and exits non-zero, so the unit shows as failed.
# Settings come from /etc/pin/backup.env (PIN_BACKUP_DIR, PIN_BACKUP_KEEP_DAYS, PIN_OFFSITE_CMD, PIN_ALERT_CMD).
set -u
job=${1:?backup or restore-check}
here=$(cd "$(dirname "$0")" && pwd)
log=/var/log/pin/$job.log
export PIN_ON_HOST=1
umask 077
say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$log"; }
# Alert hook: PIN_ALERT_CMD receives the message as its only argument (mail, webhook, pager). Always also goes to syslog.
alert() {
  say "FAILED: $1"
  logger -p user.err -t pin-backup "$1"
  [ -z "${PIN_ALERT_CMD:-}" ] || sh -c "$PIN_ALERT_CMD \"\$1\"" alert "$1" >> "$log" 2>&1 || say 'alert command itself failed'
}
run() { "$@" >> "$log" 2>&1; }
case "$job" in
  backup)
    say 'backup start'
    run sh "$here/backup.sh" || { alert 'Pin backup failed'; exit 1; }
    # Off-host copy is the only part that makes this disaster recovery; it receives the backup directory.
    if [ -n "${PIN_OFFSITE_CMD:-}" ]; then
      run sh -c "$PIN_OFFSITE_CMD" offsite "${PIN_BACKUP_DIR:-/var/backups/pin}" || { alert 'Pin off-host backup copy failed'; exit 1; }
    else
      say 'warning: PIN_OFFSITE_CMD is not set; backups exist only on this host'
    fi
    say 'backup ok'
    ;;
  restore-check)
    say 'restore drill start'
    run sh "$here/restore-check.sh" latest || { alert 'Pin restore drill failed'; exit 1; }
    say 'restore drill ok'
    ;;
  *) echo 'unknown job' >&2; exit 2;;
esac
