# Sourced before any local or remote writes. SSH configuration supplies the user and port.
require_ssh_target() {
  case "${PIN_SSH_TARGET:-}" in
    ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*)
      echo 'Set PIN_SSH_TARGET to an explicit SSH host alias or hostname.' >&2
      return 1 ;;
  esac
}

backup_mode() {
  case "${PIN_ON_HOST:-0}" in
    0) require_ssh_target ;;
    1) return 0 ;;
    *) echo 'PIN_ON_HOST must be 0 (SSH) or 1 (on the server).' >&2; return 1 ;;
  esac
}

host_run() {
  backup_mode || return 1
  if [ "${PIN_ON_HOST:-0}" = 1 ]; then sh -c "$1"; else ssh "$PIN_SSH_TARGET" "$1"; fi
}
