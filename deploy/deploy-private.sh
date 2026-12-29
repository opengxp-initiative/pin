#!/bin/sh
set -eu
. "$(dirname "$0")/host-run.sh"
require_ssh_target
[ -f deploy/compose.yml ] || { echo 'Run from the Pin workspace'; exit 1; }
list=$(mktemp "${TMPDIR:-/tmp}/pin-deploy.XXXXXX")
trap 'rm -f "$list"' EXIT
# Curated allowlist; private planning, brand sources, credentials and runtime data never enter build context.
printf '%s\n' package.json package-lock.json tsconfig.json .dockerignore deploy/Dockerfile.db > "$list"  # *.db is ignored; rg drops the exception
rg --files apps/server apps/web apps/extract packages/content-crypto packages/core packages/privacy packages/runtime-pi packages/sdk vendor/ink deploy scripts crates |
  rg -v '(^|/)(node_modules|dist|target|secrets)(/|$)|\.env|\.log$|deploy/local-start.ts|deploy/deploy-private.sh' >> "$list"
ssh "$PIN_SSH_TARGET" 'install -d -m 700 /opt/pin-private /opt/pin-private/secrets'
rsync -a --files-from="$list" ./ "$PIN_SSH_TARGET":/opt/pin-private/
# Runtime secrets transfer independently into mode-0700 directory; never Docker context or image.
rsync -a secrets/deploy.env secrets/deepseek secrets/extract-token "$PIN_SSH_TARGET":/opt/pin-private/secrets/
# The content KEK is created on the VPS when missing and is never transferred or printed. Never overwrite it:
# a different key makes existing chat content unreadable. Back it up separately from the database.
ssh "$PIN_SSH_TARGET" 'umask 077; [ -f /opt/pin-private/secrets/content-kek ] || head -c 32 /dev/urandom > /opt/pin-private/secrets/content-kek'
# The Trail anchor key (Ed25519) belongs to the anchor witness only: created on the VPS, never transferred or printed,
# owned by the witness user (uid 10001) and mounted into no other container. Copy only its public key off-host.
# The former app-held secrets/anchor-key is no longer mounted; retire it as the runbook describes.
ssh "$PIN_SSH_TARGET" 'umask 077; [ -f /opt/pin-private/secrets/witness-key ] || openssl genpkey -algorithm ed25519 -out /opt/pin-private/secrets/witness-key'
# The admission ticket key (Ed25519, docs/architecture/admission-tickets.md) is created on the VPS as well: the private
# half is mounted into the app only, the public half into the egress gateway only. It is never transferred or printed.
ssh "$PIN_SSH_TARGET" 'umask 077; cd /opt/pin-private/secrets; [ -f admission-key ] || openssl genpkey -algorithm ed25519 -out admission-key; openssl pkey -in admission-key -pubout -out admission-key.pub'
# The app containers and the gateway run as uid 1000: files they read must be owned by it, still owner-only.
ssh "$PIN_SSH_TARGET" 'set -eu
chmod 700 /opt/pin-private/secrets
chmod 600 /opt/pin-private/secrets/*
chown 1000:1000 /opt/pin-private/secrets/deepseek /opt/pin-private/secrets/content-kek /opt/pin-private/secrets/extract-token \
  /opt/pin-private/secrets/admission-key /opt/pin-private/secrets/admission-key.pub
chown 10001:10001 /opt/pin-private/secrets/witness-key
cd /opt/pin-private
docker compose --env-file secrets/deploy.env -f deploy/compose.yml build db app migrate browser extract witness gateway ingress
docker compose --env-file secrets/deploy.env -f deploy/compose.yml up -d --wait db
docker compose --env-file secrets/deploy.env -f deploy/compose.yml run --rm migrate
docker compose --env-file secrets/deploy.env -f deploy/compose.yml up -d --wait witness gateway browser extract app ingress
# Host rules Docker does not apply (relay port from the gateway network only); idempotent, also run at boot.
sh deploy/host-firewall.sh >/dev/null
docker exec -i pin-private-db-1 psql -q -U pin -d pin < deploy/pgaudit.sql
# Last, so that a failed check cannot skip a configuration step.
sh deploy/egress-check.sh'
