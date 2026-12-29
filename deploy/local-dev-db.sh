#!/bin/sh
# Private Mac-only Pin database in local Docker (colima). Separate from the VPS demo:
# models approved here are never shared with the team deployment.
set -eu
[ -f deploy/compose.yml ] || { echo 'Run from the Pin workspace'; exit 1; }
env_file=secrets/local.env
umask 077
mkdir -p secrets
if [ ! -f "$env_file" ]; then
  {
    echo "PIN_DB_PASSWORD=$(openssl rand -hex 24)"
    echo "PIN_APP_DB_PASSWORD=$(openssl rand -hex 24)"
    echo "PIN_BOOTSTRAP_PASSWORD=$(openssl rand -hex 12)"
  } > "$env_file"
  echo "Created $env_file (owner-only). Sign in as admin/employee/reviewer with PIN_BOOTSTRAP_PASSWORD from it."
fi
# Content key-encryption key: 32 random bytes, owner-only, never printed. Losing it makes this database's chat content unreadable.
if [ ! -f secrets/local-content-kek ]; then
  head -c 32 /dev/urandom > secrets/local-content-kek
  echo "Created secrets/local-content-kek (owner-only). Back it up separately from the database."
fi
set -a; . "./$env_file"; set +a
if ! docker container inspect pin-local-db >/dev/null 2>&1; then
  # Password reaches the container through an env file, never through docker's argv.
  db_env=$(mktemp)
  trap 'rm -f "$db_env"' EXIT
  printf 'POSTGRES_USER=pin\nPOSTGRES_DB=pin\nPOSTGRES_PASSWORD=%s\n' "$PIN_DB_PASSWORD" > "$db_env"
  docker run -d --name pin-local-db --restart unless-stopped --env-file "$db_env" \
    -p 127.0.0.1:55433:5432 -v pin-local-db:/var/lib/postgresql/data \
    postgres:17.11-alpine3.24@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb >/dev/null
fi
docker start pin-local-db >/dev/null
until docker exec pin-local-db pg_isready -U pin -d pin >/dev/null 2>&1; do sleep 1; done
export DATABASE_URL="postgres://pin:${PIN_DB_PASSWORD}@127.0.0.1:55433/pin"
export PIN_CONTENT_KEK_FILE=secrets/local-content-kek
node --import tsx deploy/migrate.ts
echo 'Local Pin database ready on 127.0.0.1:55433'
