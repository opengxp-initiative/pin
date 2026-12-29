#!/bin/sh
# Idempotent. Run as root ON THE VPS from /opt/pin-private: `sh deploy/install-timers.sh [--with-dgx-bridge]`.
# Installs the backup and restore-drill timers and prepares /var/backups/pin, /var/log/pin and /etc/pin/backup.env.
# Always installs pin-host-firewall.service (deploy/host-firewall.sh, applied now and at every boot); with
# --with-dgx-bridge also the relay forwarder, which listens on the gateway's `egress` bridge address only.
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run as root on the VPS' >&2; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
units='pin-backup.service pin-backup.timer pin-restore-check.service pin-restore-check.timer pin-host-firewall.service'
[ "${1:-}" = --with-dgx-bridge ] && units="$units pin-dgx-bridge.service"
install -d -m 700 /var/backups/pin /etc/pin
install -d -m 750 /var/log/pin
# Never overwrite operator settings.
if [ ! -f /etc/pin/backup.env ]; then
  umask 077
  cat > /etc/pin/backup.env <<'EOF'
# PIN_BACKUP_DIR=/var/backups/pin
# PIN_BACKUP_KEEP_DAYS=30
# Off-host copy, run after every backup with the backup directory as $1, e.g.:
# PIN_OFFSITE_CMD='rsync -a --ignore-existing -e "ssh -i /etc/pin/offsite_key" "$1"/ backup@offsite.example:/srv/pin/'
# Or the ready-made encrypted restic copy (see the runbook; settings go in root-only /etc/pin/restic.env):
# PIN_OFFSITE_CMD='sh /opt/pin-private/deploy/offsite-restic.sh "$1"'
# Failure alert, receives the message as $1, e.g. a webhook or mail command:
# PIN_ALERT_CMD='/usr/local/bin/notify-ops'
EOF
fi
chmod +x "$src/scheduled-job.sh"
for unit in $units; do install -m 644 "$src/systemd/$unit" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl enable --now pin-backup.timer pin-restore-check.timer
systemctl enable pin-host-firewall.service
systemctl restart pin-host-firewall.service
sh "$src/host-firewall.sh" --check
if [ "${1:-}" = --with-dgx-bridge ]; then
  systemctl enable pin-dgx-bridge.service
  # Picks up a changed listen address (the unit used to bind the docker0 address).
  systemctl restart pin-dgx-bridge.service
fi
systemctl list-timers 'pin-*' --no-pager
