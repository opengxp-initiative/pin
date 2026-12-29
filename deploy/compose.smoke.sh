#!/bin/sh
# One unique project, no host ports, no external model, no deployment configuration.
set -eu
cd "$(dirname "$0")/.."
umask 077
SMOKE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/pin-smoke.XXXXXXXX")
COMPOSE_PROJECT_NAME="pin-smoke-$(openssl rand -hex 6)"
SMOKE_DB_PASSWORD=$(openssl rand -hex 24)
export SMOKE_DIR COMPOSE_PROJECT_NAME SMOKE_DB_PASSWORD
mkdir "$SMOKE_DIR/app" "$SMOKE_DIR/witness" "$SMOKE_DIR/export"
compose() {
  docker compose --env-file /dev/null --project-name "$COMPOSE_PROJECT_NAME" -f deploy/compose.smoke.yml "$@"
}
cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ]; then compose logs --tail 8 gateway witness extract >&2 || true; fi
  compose down --volumes --remove-orphans --rmi local >/dev/null || status=1
  docker image rm "$COMPOSE_PROJECT_NAME-tools" >/dev/null 2>&1 || true
  rm -rf "$SMOKE_DIR"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
openssl genpkey -algorithm ed25519 -out "$SMOKE_DIR/witness.pem"
openssl pkey -in "$SMOKE_DIR/witness.pem" -pubout -out "$SMOKE_DIR/witness.pub"
openssl genpkey -algorithm ed25519 -out "$SMOKE_DIR/app/admission.pem"
openssl pkey -in "$SMOKE_DIR/app/admission.pem" -pubout -out "$SMOKE_DIR/admission.pub"
printf '%s' "$(openssl rand -hex 32)" >"$SMOKE_DIR/app/extract"
SMOKE_EXTRACT_HASH=$(openssl dgst -sha256 -r "$SMOKE_DIR/app/extract" | cut -d ' ' -f1)
export SMOKE_EXTRACT_HASH
printf 'PIN_APP_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)" >"$SMOKE_DIR/app/test.env"
compose build gateway
compose build extract
compose build app
compose up --wait --wait-timeout 120 --no-build db witness synthetic gateway extract
compose run --no-deps --rm -T app
compose run --no-deps --rm -T verify
