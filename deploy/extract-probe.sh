#!/bin/sh
# Runtime isolation probe of the extraction worker exactly as deploy/compose.yml defines it: starts only the
# `extract` service under a throwaway project name, then runs the worker's self-check inside the live container
# (non-root, read-only root, no secret files or credential variables, no outbound connection). Exits non-zero on any
# violation. Used by CI after building the image; safe to run on a host with other Compose projects.
#   sh deploy/extract-probe.sh [image]   (default: build from deploy/Dockerfile.extract)
set -eu
cd "$(dirname "$0")/.."
image=${1:-}
project=pin-extract-probe-$$
# Interpolation needs every required value of the file; none of these reach the extract service.
PIN_EXTRACT_TOKEN_SHA256=$(openssl rand -hex 32)
export PIN_EXTRACT_TOKEN_SHA256 PIN_DB_PASSWORD=probe PIN_APP_DB_PASSWORD=probe PIN_BOOTSTRAP_PASSWORD=probe
compose() { docker compose -p "$project" -f deploy/compose.yml "$@"; }
trap 'compose down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
if [ -n "$image" ]; then
  docker tag "$image" pin-private-extract:0.1.0
  compose up -d --no-deps --no-build --wait extract
else
  compose up -d --no-deps --build --wait extract
fi
compose exec -T extract node dist/apps/extract/src/main.js --self-check
