# Private demo operations

This runbook covers the private Pin demo only. It uses synthetic data. The VPS service and database bind to loopback; reach them through SSH. Do not put customer or patient documents into this demo.

Set `export PIN_SSH_TARGET=pin-staging` in your operator shell after configuring and verifying that SSH alias for your own host. Use SSH configuration for the user and port. Deploy, key escrow and remote backups have no default destination. Only backup and restore checks support `PIN_ON_HOST=1` for direct execution on the server. Leave it unset or use `0` for remote operation.

## Endpoints and model route

- Private VPS web/API: `http://localhost:3300` after opening `ssh -N -L 3300:127.0.0.1:3300 "$PIN_SSH_TARGET"` from the Mac. The deployed app listens on VPS loopback port 3300.
- Mac preview: `http://localhost:3000`. `deploy/local-start.ts` starts the server on Mac loopback port 3000 and expects the Postgres tunnel below.
- Postgres tunnel for the Mac preview: `ssh -N -L 55432:127.0.0.1:55432 "$PIN_SSH_TARGET"`. Postgres 17.11 remains on VPS loopback port 55432; the database volume is separate from the app container.
- The VPS app reaches the owner-hosted DGX Spark model through a private SSH relay. On the Mac, keep these two tunnels open:

  ```sh
  ssh -N -L 14000:127.0.0.1:8888 spark
  ssh -N -R 14000:127.0.0.1:14000 "$PIN_SSH_TARGET"
  ```

  The model endpoint is not public. `spark/default` is a routing alias whose observed model metadata is `DeepSeek-v4.1-Flash-EXL3`, EXL3-quantized. Computation is on the owner-hosted DGX, not on the Mac; prompts sent through the VPS are retained by the private Pin server.

## Model Registry and bootstrap

Model routes live in the Registry (`records` kinds `model` head and immutable `model-revision`), not in environment variables. Administrators propose a route (`POST /api/v1/models`) or a change (`POST /api/v1/models/:route/revisions`); a different human with `gates:decide` or the admin role approves, rejects or revokes it (`POST /api/v1/models/:route/decision`), each with password reauthentication, a reason and a Trail event. `GET /api/v1/models/registry` lists versions without secret material. Runs freeze the approved revision (`{route, revisionId, version}` plus the resolved route) into their manifest; a later revision or revocation blocks continuation and dispatch.

Registration validates endpoints without contacting them: http(s) only, no credentials, query or fragment; hosted routes need https, a non-private host and prices; loopback is allowed only for `company-private` and `test`. A route's `credentialRef` is a secret name resolved server-side: `deepseek` reads the file in `PIN_DEEPSEEK_KEY_FILE`; other names read `PIN_CREDENTIAL_FILE_<NAME>`. Secret names are one server-wide namespace that any workspace administrator can reference, so every name must be bound to the hosts it may be sent to with `PIN_CREDENTIAL_HOSTS_<NAME>` (comma-separated host names; model endpoint, OIDC issuer or SMTP host). A secret is sent only to a bound host: a name without a binding is refused for every destination (HTTP 503 naming the variable to set), and a bound secret is refused for any other host (403). `deepseek` is bound to `api.deepseek.com` unless set, and may only be attached to a priced `hosted` route.

Startup bootstrap (`apps/server/src/registry-seed.ts`):

- Empty Registry: seeds `test` and `deepseek` as approved by `bootstrap`.
- `PIN_LOCAL_ENDPOINT` + `PIN_LOCAL_MODEL` (+ `PIN_LOCAL_PROVENANCE`) seed a missing `local` route as **proposed**.
- Compatibility for the private demo: `PIN_LOCAL_APPROVED=1` approves that seed only when the Registry was empty (the first seed), recorded as `approvedBy: 'bootstrap-env'` in the head and in the `model.approved` Trail event. Afterwards the variables never override or re-approve an entry; change routes through the Registry. Remove `PIN_LOCAL_APPROVED` from `deploy/compose.yml` once the route has been re-approved by a second person.
- The `test` route additionally requires `PIN_ENABLE_TEST_PROVIDER=1`.

## Workspaces (demo provisioning)

Every record, Trail chain, policy, Registry and use case belongs to one workspace, and every store read and write names its workspace and tenant. The bootstrap workspace is `demo` in tenant `demo-org`; its users (`admin`, `employee`, `reviewer`) keep their names.

`POST /api/v1/workspaces` creates a second workspace in the caller's own tenant, together with its first admin user. It needs an admin human session, the caller's password (reauthentication), a reason, and the new admin's login name and password. The new password must have at least 16 characters, comes only from the request and is never returned or logged. Workspace ids and login names are unique across all workspaces. The request cannot choose a tenant. The call records a Trail event in the caller's workspace and a genesis event in the new workspace's own chain, and seeds the new workspace with the default policy, Registry routes and use case.

This is a demo provisioning path: there is no way to rename or remove a workspace. A person of the tenant joins another workspace through `POST /api/v1/admin/members` and switches with `POST /api/v1/auth/switch-workspace` (see `docs/architecture/identity-sso.md`, "Workspace membership"). The `/budget` USD ceiling is shared by all workspaces; `GET /api/v1/budget` adds the caller's own workspace spend. The synthetic fixture service (`SYN-*` records, port 3001) belongs to `demo`; other workspaces cannot use fixture lookups, writes or the browser reader.

## Health and demo use

With the VPS API tunnel open, check `http://localhost:3300/health`. A healthy response reports `status: ok`. For the Mac preview, start the Postgres tunnel, then run `node --import tsx deploy/local-start.ts` from the repository root; check `http://localhost:3000/health`. Stop the local process with Ctrl-C.

The synthetic employee, reviewer and admin accounts are bootstrapped from the private deployment configuration. Do not print or copy that configuration. The admin/reviewer role does not grant casual conversation browsing; controlled review is assigned and purpose-scoped.

The web demo covers login, pasted TXT retention, completeness analysis, an exact Markdown draft and its diff. The browser file chooser path was not verified by UI automation. The native app was built and launched, but the real-service native folder workflow remains unaccepted; see [acceptance and known gaps](../qualification/acceptance.md).

For the optional hosted comparison, run `node --import tsx scripts/demo-inference.ts --hosted` against the local preview. This submits one synthetic prompt to the hosted DeepSeek route. The observed run settled at ledger cost USD 0.0000525 with no held reservation. This is the application ledger estimate, not a provider invoice; actual billing may be lower. The cumulative demo allowance remains USD 5, with a USD 4.50 admission ceiling and USD 0.50 uncertainty reserve. Do not use private source material on this route.

## Deploy and backup

Private deployment is authorized and performed from the repository root with `./deploy/deploy-private.sh`. The script copies an explicit source allowlist, transfers runtime secrets separately with restrictive permissions, builds the images, waits for the database, applies migrations, and waits for the loopback-only app and browser to become healthy. Any failed remote step stops deployment. It does not publish a public endpoint. Take `./deploy/backup.sh` before a database image upgrade and check health through the SSH tunnel afterward. Do not put secret values into terminal output, command arguments, logs, Docker build context, or evidence.

### Database migrations

Use the [synthetic scale rehearsal](scale-rehearsal.md) to measure index and expiry contention on a disposable database before rollout.

Schema changes are numbered, forward-only SQL files in `deploy/migrations/` (`NNNN_name.sql`, contiguous from `0001`). `deploy/migrate.ts` (compose service `migrate`, run by `deploy-private.sh` before the app starts) applies pending files in order under a dedicated Postgres advisory lock. It records each file's name and SHA-256 checksum in `schema_version`, refuses to continue if an already-applied file has changed, and then applies the least-privilege runtime grants from `applyRuntimeGrants` in `apps/server/src/migrations.ts` (also used by the test harness). The migration job connects as the database owner; the app connects as `pin_app`, which cannot update, delete, truncate or insert `events` directly.

Each file runs in its own transaction except the concurrent index build for 0023. Its session lock stays held through verification and the ledger commit. Allow disk space for the index, sort and WAL. Old transactions can delay the build. Inspect `pg_stat_progress_create_index` and `pg_stat_activity` before cancelling. After an interruption, rerun the job. A valid matching index is reused. If verification fails, inspect `pg_index.indisvalid`, `indisready` and `pg_get_indexdef` for `records_conversation_runs` on `records`. Have the database owner repair a confirmed failed build before retrying. Investigate unrelated objects separately. Never advance the ledger by hand.

The server never runs DDL. At start it verifies that every known migration is applied with the expected checksum and refuses to start otherwise, naming the missing migration. For a throwaway local database only, `PIN_DEV_AUTO_MIGRATE=1` applies migrations at start. `PIN_SKIP_MIGRATION` no longer exists.

To add a migration, create the next numbered file. Never edit an applied file (the checksum check will refuse it); to change a trigger or function, `CREATE OR REPLACE` it in a new file. Write migrations to be idempotent where practical and test them with `tests/migrations.test.ts`. The protected record kinds live in `pin_protect_record()` in `0002_trail_protection.sql`; later changes to that list go in a new migration.

Rollback is forward-only: fix a bad migration with a new one, or restore the pre-deploy backup (see below) into a separate database. Migrations must preserve data; take `./deploy/backup.sh` before applying a schema-changing release.

Create a private backup with `./deploy/backup.sh`. It writes timestamped files under `var/backups/` with owner-only permissions: a custom-format Postgres dump, an artifact-volume tarball, a Trail checkpoint containing each workspace's latest sequence and hash, and a copy of the signed Trail anchors with their public key (see [Trail anchoring](#trail-anchoring)). Protect these files as sensitive records. A Trail hash chain and a checkpoint help detect changes relative to the checkpoint; neither makes the live database immutable.

For recovery, preserve the current database and artifact volume. Restore the dump and artifact tarball into a separate, isolated database/volume using the matching deployed schema, then verify application health, expected records, artifact digests, and Trail sequence/hash values against the saved checkpoint. Reconcile any checkpoint mismatch before considering cutover. Keep the original backup and current volumes until validation is complete. The backup script does not perform or validate a restore. `sh deploy/restore-check.sh BACKUP_UTC_STAMP` (or `latest`) restores into unique disposable VPS targets, verifies every workspace's Trail hash chain, requires the restored Trail head to equal the saved checkpoint, checks artifact hashes, then removes those targets. It exits non-zero on any mismatch. The first owner-approved drill passed on 4 October 2026 (backup `20261004T103037Z`). Backup, artifact and checkpoint captures are separate operations; reconcile mismatched capture points before cutover.

### Network layout (bridge)

Compose uses private bridge networks, not host networking. Docker Engine 28.0 or later is required: every internal network uses gateway mode `isolated` (moby PR 49262, Engine 28.0.0), which gives the bridge no address on the host. `deploy/egress-check.sh` fails on an older engine.

- `app` has no published port and only internal networks: `data` (with `db`, `migrate`, `demo`), `browser`, `extract`, `witness` and `models` (with `gateway`). It has no default route, no route to any address of the VPS (the docker0 address `172.17.0.1`, the relay address, the public interface) and no internet route. Inside the container it listens on `0.0.0.0:3300`.
- `ingress` publishes `127.0.0.1:3300` (the app) and `127.0.0.1:55432` (the database, for the maintenance tunnel `ssh -N -L 55432:127.0.0.1:55432 "$PIN_SSH_TARGET"` used by the Mac preview). Docker publishes no port of a container that has only internal networks, so this plain TCP forwarder (`deploy/ingress-forward.mjs`, app image, no secrets, no volumes, read-only) is the only container on `edge`, a network without outbound NAT. It copies bytes only, so the TLS reverse proxy's `X-Forwarded-For` reaches the app unchanged and `PIN_TRUST_PROXY=1` still means the host proxy. To close the database publish, delete `5432=db:5432` from its command and the `55432` line from its ports. The app, `migrate` and `demo` reach the database as `db:5432`.
- `browser` is on its own internal network: it can reach the app and nothing else (no internet, no database, no secrets). The app sets `PIN_BROWSER_WS_ENDPOINT=ws://browser:3100/` and drives it with `chromium.connect` (`playwright-core`). Requests are routed and fulfilled inside the app process, so the browser never needs to reach the fixture. The app still validates the fixed fixture destination. Without `PIN_BROWSER_WS_ENDPOINT` the browser tool fails with a clear message; `PIN_BROWSER_EXECUTABLE` (a local Chromium) is a development fallback only. The Playwright version in `deploy/Dockerfile.browser` must equal `playwright-core` in `package-lock.json`. Playwright starts Chromium without its own sandbox by default, so container isolation (non-root, all capabilities dropped, read-only root, no egress) is the boundary.
- `extract` (the extraction worker, `deploy/Dockerfile.extract`) is on a third internal network shared with the app only. It parses every uploaded PDF and DOCX; the app never does (invariant 10). The app reaches it as `PIN_EXTRACT_URL=http://extract:3200` and presents the token in `PIN_EXTRACT_TOKEN_FILE` (compose secret `extract_token`, file `secrets/extract-token`); the worker gets only `PIN_EXTRACT_TOKEN_SHA256` from `secrets/deploy.env`. See [Extraction worker](#extraction-worker) below.
- `witness` (the anchor witness) and `gateway` (the egress gateway) each sit on their own internal network with the app: `witness` and `models`. The gateway alone is also on `egress`, the only compose network with outbound NAT; see [Other outbound traffic](#egress-gateway-model-egress-fr-37) for what that means for SMTP, OIDC, a TSA and webhooks.
- DGX relay: the relay (`ssh -R 14000:127.0.0.1:14000 "$PIN_SSH_TARGET"`) listens on VPS `127.0.0.1:14000`. `deploy/systemd/pin-dgx-bridge.service` (socat) forwards the `egress` bridge's host address, `PIN_RELAY_ADDRESS` (default `10.213.240.1`, subnet `PIN_EGRESS_SUBNET`, default `10.213.240.0/24`, bridge name `pin-egress`), port 14000, to that loopback relay; install it with `sh deploy/install-timers.sh --with-dgx-bridge` (needs `socat`). Only the gateway maps `host.docker.internal` to that address (`extra_hosts` in `deploy/compose.yml`); the app sends `local` route requests to the gateway (`PIN_LOCAL_ENDPOINT=http://host.docker.internal:14000/v1` names the upstream, which `deploy/gateway/gateway.json` allows) and has no route to the relay itself. If `10.213.240.0/24` collides with a network on the VPS, set `PIN_EGRESS_SUBNET` and `PIN_RELAY_ADDRESS` in `secrets/deploy.env`, the same `PIN_RELAY_ADDRESS` in `/etc/pin/relay.env` (read by the relay unit and the firewall script), and `<PIN_RELAY_ADDRESS>/32` as the relay's `allowedNetworks` in `deploy/gateway/gateway.json` (the gateway connects to the relay only there; `deploy/egress-check.sh` fails otherwise).
- Host firewall: Docker's rules (including the `DOCKER-USER` chain) filter traffic forwarded *through* the host, not connections from a container to an address *of* the host, which pass the `INPUT` chain. `deploy/host-firewall.sh` (idempotent, installed by `install-timers.sh` as `pin-host-firewall.service`, re-applied at boot and by `deploy-private.sh`) adds an `INPUT` chain `PIN-HOST-INPUT`: the relay port is accepted from loopback and from `pin-egress` to the relay address only, and dropped on every other interface; the `edge` bridge (`pin-edge`) may not open connections to the host. `sh deploy/host-firewall.sh --check` reports whether the rules are in place. The app needs none of this (it has no route to the host); the rules cover the forwarder and any other container on the VPS.
- What `deploy/egress-check.sh` proves, after every deploy and in CI: every app network is internal and isolated; the app has no published port, extra host or provider secret; from the app's networks there is no default route, no route to `172.17.0.1` or the relay address, and no connection to them or to the model hosts; from the gateway's networks the model hosts are reachable and the relay address is on-link. On the VPS it also runs the check inside the real app container, confirms the app reaches `http://gateway:8480/healthz`, and, while the relay is up, that the gateway's network reaches it and the forwarder's does not.
- Residual risk, stated honestly: the relay port rule and the forwarder's host isolation are enforced by the host's `iptables`, not by Docker. If `pin-host-firewall.service` is not installed, the forwarder container (not the app) could connect to the relay. Root on the VPS can change any of it. IPv6 is not configured on these networks; enabling it needs the same review.

### VPS steps for the bridge and browser change (once)

Expect about one minute of app downtime and about ten seconds of database downtime (containers are recreated; volumes are kept).

1. `./deploy/backup.sh` from the Mac and confirm the three files. The escrowed KEK is unchanged.
2. On the VPS: `sudo apt-get install -y socat` (only for the DGX route).
3. `./deploy/deploy-private.sh`. It builds `app`, `migrate`, `browser` and `extract`, runs migrations, and starts `browser`, `extract` and `app` (the `db` container is recreated on the new network).
4. On the VPS: `cd /opt/pin-private && sudo sh deploy/install-timers.sh --with-dgx-bridge`, edit `/etc/pin/backup.env` (off-host copy and alert hook), then run `sudo systemctl start pin-backup.service` once.
5. Verify: `curl -s http://127.0.0.1:3300/health` on the VPS; `docker compose -f deploy/compose.yml ps` shows `healthy` for every service that has a health check (the gateway has none and shows `Up`; `deploy/egress-check.sh` checks it through `gateway:8480/healthz`); the tunnel at `localhost:3300` loads; an `apps.browser` run on the test route returns the fixture text. (Since the network isolation change below the app can no longer reach the relay itself; `deploy/egress-check.sh` checks the gateway's path to it.)
6. Re-publish and approve the `local` route endpoint as above, if the DGX route is in use.

### Network isolation change (once, November 2026)

The release that moves the app onto internal networks only renames and recreates networks (`pin` becomes `data` and `edge`; every internal network gains gateway mode `isolated`; `egress` gets a fixed subnet) and adds the `ingress` forwarder. Expect a few minutes of downtime; volumes are kept.

1. On the VPS: `docker version --format '{{.Server.Version}}'` must print 28 or later; upgrade Docker Engine first otherwise. Check that `10.213.240.0/24` is free (`ip -4 route`); if not, choose another subnet as described under [Network layout](#network-layout-bridge).
2. On the Mac: `./deploy/backup.sh` and confirm the files.
3. On the VPS: `cd /opt/pin-private && docker compose --env-file secrets/deploy.env -f deploy/compose.yml down` (volumes are kept), so the networks are recreated.
4. On the Mac: `./deploy/deploy-private.sh`. It builds `ingress`, starts it after the app, applies `deploy/host-firewall.sh` and ends with `deploy/egress-check.sh`, which must print no `FAIL`.
5. On the VPS: `sudo sh deploy/install-timers.sh` (add `--with-dgx-bridge` if the relay forwarder is in use). It installs `pin-host-firewall.service` and restarts the relay forwarder on its new address; it ends with `host-firewall.sh --check`.
6. Verify: `curl -s http://127.0.0.1:3300/health` on the VPS, the Mac tunnels to `localhost:3300` and `localhost:55432` work as before, and `sudo iptables -S PIN-HOST-INPUT` lists the rules. With the Mac relay up, rerun `sh deploy/egress-check.sh`: the relay lines must read `ok` instead of `skip`.

### Isolated combined topology check

From the repository root run `sh deploy/compose.smoke.sh`. Use a Linux Docker Engine 28+ host with Compose v2, OpenSSL and enough room for the locked Rust and Node builds. Dependency retrieval needs connectivity during the build. The running services have only internal networks. The verifier has networking disabled. No port is published. The script uses a new project name, an empty database and throwaway keys, then removes the project and temporary files on exit.

The driver starts the real Fastify server from the build stage. Its in-process test route handles the document workflow. That route never calls the gateway, so a separate synthetic company-private route exercises admission, SSE and configured-item recording. Only the gateway shares the fixture's network. There are no provider keys, model weights, paid calls or budget reservations. The independent verification container reads the witness public key directly from setup and verifies both the witness log and the database event export. A deliberately altered copy must fail.

Expected output, apart from build and lifecycle logs, is

```text
PASS app has no default route
PASS gateway refused missing and invalid admission tickets
PASS extract parsed PDF and DOCX uploads
PASS gateway admitted the signed request and preserved fixture identity
PASS pin-chain verified the complete Trail through its signed head
PASS pin-chain refused an altered event
```

This checks service interaction. Keep the final-image probes, deployment-specific egress checks, independent key custody and recovery rehearsals as separate gates.

### First deploy of the combined topology (once)

The release that brings the extraction worker, the anchor witness and the egress gateway together changes secrets, networks and signing keys at once. Expect a few minutes of downtime; volumes are kept. Each step is described in its own section below; this is the order.

1. On the Mac: `./deploy/backup.sh` and confirm the files; the escrowed KEK is unchanged. Then create `secrets/extract-token` and add `PIN_EXTRACT_TOKEN_SHA256` to `secrets/deploy.env` with the token-rotation recipe under "Extraction worker" below. Do not use `node scripts/init-demo.mjs` for this on a Mac that deploys to the VPS: it also creates a random `secrets/content-kek` when none exists locally, and local tools treat that file as the VPS key.
2. On the VPS: `cd /opt/pin-private && docker compose --env-file secrets/deploy.env -f deploy/compose.yml down`. The `pin` network must be recreated so that its disabled outbound NAT takes effect.
3. On the Mac: `./deploy/deploy-private.sh`. It copies the extract token, creates `secrets/witness-key` and `secrets/admission-key` (with `.pub`) on the VPS when missing, builds and starts `witness`, `gateway`, `browser`, `extract` and `app`, and ends with `deploy/egress-check.sh`, which must print no `FAIL`.
4. Retire the app-held anchor key as in [Anchor witness](#anchor-witness), "First switch from the app-held key", after `./deploy/backup.sh` has captured the witness public key; record its fingerprint off the VPS.
5. Run the IQ/OQ again (the runner in the app container or `npm run qualify` over the tunnel, see [IQ/OQ](../qualification/iq-oq.md)): IQ-EXTRACT, IQ-WITNESS and IQ-GATEWAY must pass. Stored configuration and criteria digests changed with the canonical-digest release (FR-34), so re-run use-case qualification as well.
6. Re-publish and approve the `local` route endpoint if it is in use (above), and set up an egress path before enabling SMTP, OIDC, a TSA or webhooks ([Other outbound traffic](#egress-gateway-model-egress-fr-37)).

### Extraction worker

The `extract` service parses untrusted PDF and DOCX uploads outside the app process (design and limits: [document extraction](../architecture/document-extraction.md#extraction-worker-invariant-10)). It holds no secrets, has no volume and no egress, runs as uid 1000 on a read-only root, and is limited to 1 GB, 1 CPU and 64 PIDs.

- **First setup (once).** `node scripts/init-demo.mjs` creates `secrets/extract-token` (random, never printed) and appends `PIN_EXTRACT_TOKEN_SHA256` to `secrets/deploy.env` when it is missing; existing values are never replaced. `deploy/deploy-private.sh` copies the token next to the other runtime secrets, builds `extract` and starts it before `app` (`app` waits for it to be healthy).
- **Rotate the token.** Replace `secrets/extract-token` with 64 new hex characters, set `PIN_EXTRACT_TOKEN_SHA256` in `secrets/deploy.env` to its SHA-256 (`tr -d '\n' < secrets/extract-token | shasum -a 256`), deploy, and recreate both services: `docker compose --env-file secrets/deploy.env -f deploy/compose.yml up -d --force-recreate extract app`.
- **Health.** `docker compose -f deploy/compose.yml ps extract` shows `healthy`. Uploads answer 502 when the worker is down and 503 when `PIN_EXTRACT_URL` is unset; they never fall back to parsing in the app. Retrying after a 503 `busy` is safe.
- **Isolation check.** `sh deploy/extract-probe.sh` builds the image, starts the compose-defined service under a throwaway project name and runs the worker's self-check inside it; it exits non-zero if the container runs as root, has a writable root, sees a secret file or credential variable, or can open a connection to `1.1.1.1:443`. CI runs it on every pull request. On a running deployment the same report is in the IQ (`IQ-EXTRACT`), or directly: `docker compose -f deploy/compose.yml exec -T extract node dist/apps/extract/src/main.js --self-check`.
- **Logs.** The worker writes one JSON line at start-up and never logs document content; refusals go back to the app as codes.
- **Kubernetes.** Create the Secret first (`kubectl create secret generic pin-extract-token --from-literal=token=$(openssl rand -hex 32)`) and pass its SHA-256 as `extract.tokenSha256`; the chart refuses to render without it.
- **Mac preview and local development.** `deploy/local-start.ts` and `deploy/local-dev.ts` start the worker as a child process on loopback with a clean environment and a per-start token (`deploy/local-extract.ts`), so the parsers leave the app process there too, without container confinement.

### Scheduled backups and restore drills (VPS)

`deploy/install-timers.sh` (idempotent; run as root on the VPS, never from the Mac) installs two systemd timers that call `deploy/scheduled-job.sh`:

- `pin-backup.timer`: daily at 02:30 UTC. Runs `backup.sh` with `PIN_ON_HOST=1`, writing `pin-checkpoint-*.txt` first, then `pin-*.dump` and `pin-artifacts-*.tgz` (so the dump always contains every checkpointed head), to `/var/backups/pin` (directory 700, files 600) through `.partial` files, so a failed capture is never mistaken for a backup. After a complete backup it deletes only files of those three shapes older than 30 days (`PIN_BACKUP_KEEP_DAYS`), matching the 30-day rolling retention. It never touches `secrets/` or the escrowed KEK.
- `pin-restore-check.timer`: Sundays 04:30 UTC. Runs `restore-check.sh latest`: restore into disposable targets, verify every Trail chain and the saved checkpoint head, check artifact digests, remove the targets.
- Logs: `/var/log/pin/backup.log` and `restore-check.log`. Failures also go to syslog (`pin-backup`) and leave the unit failed (`systemctl list-timers 'pin-*'`, `systemctl status pin-backup.service`).
- Failure notification: set `PIN_ALERT_CMD` in `/etc/pin/backup.env`; it receives the message as `$1` (mail, webhook, pager). The in-app email outbox cannot be reached from outside the server process, so no default alert ships. Until you set it, failures are visible only in syslog and unit state.
- Off-host copy: set `PIN_OFFSITE_CMD`; it receives the backup directory as `$1` (for example rsync over SSH to a host you control, or an object store with a write-only credential). The job logs a warning on every run while it is unset.

#### Encrypted off-host copy with restic

`deploy/offsite-restic.sh` is a ready-made `PIN_OFFSITE_CMD` (restic 0.19.x, BSD-2-Clause; install it on the VPS from your package source or the signed GitHub release). Per run it uploads only the newest backup set (`pin-<stamp>.dump`, artifacts, checkpoint, anchors and anchor key) into an encrypted, deduplicated repository, then runs `forget --keep-within 30d --group-by host --prune`, so snapshots, and the erased content in them, age out off-host with the local 30-day roll. On Sundays (`PIN_RESTIC_CHECK_DAY`, ISO weekday) it also runs `restic check --read-data-subset=5%`. Output goes to `/var/log/pin/backup.log`; any failure fails the job and raises `PIN_ALERT_CMD`. The script never lists the KEK or `secrets/` and refuses to run if such a name appears.

Setup (as root on the VPS):

1. Create the destination (an S3-compatible bucket or an SFTP account you control) with a credential that can write and prune that repository only. Prune needs delete rights, so for an immutable copy use bucket versioning or object lock on top.
2. `umask 077; head -c 32 /dev/urandom | base64 > /etc/pin/restic-password`. Keep a copy of this password offline in your vault: without it the repository is unreadable, and it must not be stored in the same place as the repository.
3. Create `/etc/pin/restic.env` (mode 600, root): `RESTIC_REPOSITORY=s3:https://s3.example.com/pin-backups` (or `sftp:backup@host:/srv/pin`), `RESTIC_PASSWORD_FILE=/etc/pin/restic-password`, and for S3 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`. The hook sources this file itself, so credentials are not in the unit environment. The password file must be mode 600 or 400; `RESTIC_PASSWORD` in the environment is ignored.
4. In `/etc/pin/backup.env`: `PIN_OFFSITE_CMD='sh /opt/pin-private/deploy/offsite-restic.sh "$1"'`. Run `systemctl start pin-backup.service` and read `/var/log/pin/backup.log`.
5. Egress (invariant 12): allow outbound HTTPS (S3) or SSH (SFTP) to the single destination host only, and nothing else new. restic contacts no other service.

Restore from restic (any machine with restic, the repository settings and the password):

```
export RESTIC_REPOSITORY=... RESTIC_PASSWORD_FILE=/path/to/password   # plus AWS_* for S3
restic snapshots
restic restore latest --target /var/restore/pin      # or a snapshot id
```

The files land under their original path inside the target. Then follow the database and artifact restore steps above, and restore the KEK separately from escrow (it is deliberately not in the repository). Test this restore once after setup.

Same-host backups protect against mistakes and a bad migration, not against loss of the VPS, its disk or an intruder with root. The scheduled copy plus an off-host copy is the minimum for disaster recovery. The Mac `./deploy/backup.sh` (an ssh pull) is also an off-host copy and can continue alongside; it prunes `var/backups` the same way. The KEK stays separate (see below). Encrypt off-host copies at rest and hold them to the same 30-day retention, or erased content stays recoverable longer than documented.

### Content key escrow and rotation

Chat content is encrypted with per-conversation keys that are wrapped by a key-encryption key (KEK): `/opt/pin-private/secrets/content-kek` on the VPS, `secrets/local-content-kek` on the Mac. Each wrapped key records the id of the KEK that wrapped it (`file:` and 12 hex characters, a fingerprint, not key material). Losing a KEK that still wraps live keys makes that chat content unreadable, so escrow every KEK. Design: [content encryption](../architecture/content-encryption.md).

**Escrow.**

- Run `./deploy/escrow-kek.sh` (the current `content-kek`) or `./deploy/escrow-kek.sh content-kek-next` (a new KEK before a rotation) from the workspace. It streams the KEK over ssh into `secrets/escrow/content-kek-<UTC date>-<KEK id>.bin` (directory 0700, file 0600, ignored by version control and Docker), compares its SHA-256 with the VPS without printing key material, writes the fingerprint next to it and prints the Pin KEK id. A KEK that is already escrowed is reported and not copied again. The first escrow (4 Oct 2026, `content-kek-20261004.bin`) predates the id in the name; rerunning the script once adds an id-named copy.
- Then store that file in your password manager or vault and keep it offline. Never put it under `var/backups`, in the repository or in a Docker context.
- Database backups deliberately exclude the KEK. A stolen backup together with the KEK would undo crypto-shredding: an erased chat is unreadable only because its wrapped key is gone from the live database.
- Backups roll every 30 days. Content erased by a user or by retention becomes unrecoverable once every backup taken before the erasure has aged out, or once every KEK that wrapped its key in those backups is destroyed. Until then, restoring an older backup together with its KEK makes that content readable again.
- To restore with an escrowed KEK: restore the dump and artifact volume as above, find the KEK ids the restored database needs (`rotate-kek.ts --status`, below, against the restored database), verify the matching escrow files against their `.sha256` (`shasum -a 256 secrets/escrow/content-kek-<date>-<id>.bin`), then install the newest as the restored deployment's `content-kek` and any older one in `PIN_CONTENT_KEK_PREVIOUS_FILES` (owner-only, owned by the container user) before starting the app. The app refuses to start while a live key is wrapped by a KEK it does not hold; a wrong KEK fails closed. Replace the KEK of a live deployment only through the rotation below.

**Rotation (VPS, planned maintenance).** It rewraps each conversation's data key under a new KEK in batches of 200, one transaction per batch. It never reads or rewrites content ciphertext, skips destroyed keys (they stay destroyed) and is safe to rerun after an interruption. The app is stopped for about a minute, because the compose file mounts one KEK; online rotation is described in the design note. Migration `0016_kek_rotation` must be applied (the job checks).

1. `./deploy/backup.sh` from the Mac.
2. Create the new KEK beside the current one: `ssh "$PIN_SSH_TARGET" 'umask 077; cd /opt/pin-private/secrets; [ ! -e content-kek-next ] && head -c 32 /dev/urandom > content-kek-next && chown 1000:1000 content-kek-next'`.
3. Escrow it before any key moves: `./deploy/escrow-kek.sh content-kek-next`. Note both ids: the new one printed here, and the current one (escrow file name, or step 5 prints it).
4. `./deploy/deploy-private.sh` if this release is not deployed yet (the image bundles `dist/scripts/rotate-kek.js`, and the deploy applies migrations).
5. On the VPS, in `/opt/pin-private`, with `dc='docker compose --env-file secrets/deploy.env -f deploy/compose.yml'`: `$dc stop app`, then run the job with the new KEK active and the current one unwrap-only:
   ```sh
   $dc run --rm \
     -v /opt/pin-private/secrets/content-kek-next:/run/secrets/content_kek_next:ro \
     -e PIN_CONTENT_KEK_FILE=/run/secrets/content_kek_next -e PIN_CONTENT_KEK_PREVIOUS_FILES=/run/secrets/content_kek \
     migrate node dist/scripts/rotate-kek.js
   ```
   Exit 0: no live key is left under an older KEK. Exit 2: some are (rerun). Exit 1: an error; the open batch was rolled back, nothing is half-written; fix the cause and rerun. `--status` reports live keys per KEK without changing anything. Each workspace's Trail gets `content.kek.rotation-started` and `content.kek.rotation-finished` (rotation id, KEK ids, counts); a started event without a finished one marks an interrupted run.
6. Swap the files: `cd secrets && mv content-kek content-kek-retired && mv content-kek-next content-kek && cd ..`.
7. Verify retirement with only the new KEK mounted: `$dc run --rm migrate node dist/scripts/rotate-kek.js --verify-retired file:<old id>`. Exit 0 records `content.kek.retirement-verified` in the Trail; exit 2 means live keys still reference the old KEK: do not retire it, go back to step 5 with both files.
8. `$dc up -d app` and check `/health`. The startup check opens one key per KEK id.

**Retirement.** After step 7 passes, delete `secrets/content-kek-retired` on the VPS (`shred -u`). Keep the old KEK's escrow copy until every backup taken before the rotation has aged out (30 days), because those backups need it; then destroy the escrow copy and its `.sha256`. From then on, chat content in pre-rotation backups, including content erased since, is unrecoverable.

**Customer KMS.** `PIN_CONTENT_KEY_PROVIDER=transit` keeps the KEK in HashiCorp Vault or OpenBao Transit (see the design note). Moving from the file KEK to the KMS is the same rotation: the file KEK stays set as unwrap-only until `--verify-retired` passes.

### Egress gateway (model egress, FR-37)

Design: [decision record](../architecture/egress-gateway-decision.md) and [admission tickets](../architecture/admission-tickets.md). The `gateway` container is the only one with provider keys (`secrets/deepseek`) and model egress. The app signs an admission ticket per model attempt with `secrets/admission-key` (created on the VPS by `deploy-private.sh`, never transferred) and sends the request to `http://gateway:8480/<host><path>`. The gateway's allow-list and credential files are in `deploy/gateway/gateway.json`; add a model host there before approving a route that uses it, and rebuild nothing (restart `gateway`).

- **First deploy with the gateway (once, historical).** The `pin` network (now `data` and `edge`, see the network isolation change above) gained `enable_ip_masquerade: false`, which Docker applies only to a new network: take `./deploy/backup.sh`, then on the VPS `docker compose --env-file secrets/deploy.env -f deploy/compose.yml down` (volumes are kept), then `./deploy/deploy-private.sh`. Expect a few minutes of downtime.
- **Check.** `deploy-private.sh` ends with `sh deploy/egress-check.sh`: the app's networks must have no route out and must not reach `api.deepseek.com:443`, `1.1.1.1:443`, the docker0 address or the relay; the gateway's must reach the model hosts and the relay address; the live app must reach the gateway (full list under [Network layout](#network-layout-bridge)). Then run the IQ: IQ-GATEWAY must pass.
- **Upstream addresses (`reach`).** Each upstream in `gateway.json` declares where its name may resolve; the gateway resolves it on every connection, checks every address and connects only to addresses that passed, so a DNS answer that later points elsewhere is refused. `"reach": "public"` (the default when the key is absent): every address must be public, so no loopback, private (RFC 1918, 100.64.0.0/10, fc00::/7), link-local or cloud metadata (`169.254.169.254`, fe80::/10) or reserved address. `"reach": "private"` with `"allowedNetworks": ["<cidr>", ...]` (required then): every address must lie in a listed network; link-local, multicast and unspecified addresses are refused even when listed. The shipped file sets `api.deepseek.com` to `public` and the relay to `private` with `10.213.240.1/32`; nothing to do on the next deploy unless `PIN_RELAY_ADDRESS` differs from the default (then list that address, see [Network layout](#network-layout-bridge)). A company model server added later needs `private` and its address or subnet; a typo in a CIDR, a list without `private`, or host bits after the prefix (`10.0.0.1/8`) stop the gateway at start with a message. Helm: the same keys per entry under `gateway.upstreams` (`reach`, `allowedNetworks`).
- **Logs.** `docker logs pin-private-gateway-1`: one JSON line per request (`forwarded`, `refused` with the reason, `redirect-refused`, `upstream-address-refused` with the name and the refused address, `upstream-error`), with run, attempt, route and host only. `upstream-address-refused` means the upstream's name resolved outside its `reach`: for the relay usually a changed `PIN_RELAY_ADDRESS` not listed in `allowedNetworks`; for a public provider a DNS answer pointing at an internal address, which is worth investigating. A burst of `refused` lines with `bad-signature`, `unknown-key` or `replayed` is a security event: keep the logs and investigate the app container. `issued-before-start` within about six seconds of a gateway (re)start is expected (the gateway refuses every ticket that its previous process could have accepted, [admission tickets](../architecture/admission-tickets.md#5-expiry-clock-skew-and-replay)); the user simply sends again. Much later than that, someone presented a ticket older than the gateway process (tickets are minted milliseconds before dispatch): investigate it like `replayed`.
- **Key rotation.** Generate a new `admission-key` beside the old one, add its `.pub` to `ticketKeys` in `gateway.json`, restart `gateway`, switch the app's file and restart `app`, then remove the old public key after a minute.
- **DGX relay.** The gateway reaches it as `host.docker.internal:14000` (mapped to `PIN_RELAY_ADDRESS` on the gateway only); the app has no route to it. `deploy/host-firewall.sh` accepts the relay port only from the `pin-egress` bridge.
- **Other outbound traffic.** With the extraction worker, the witness and the gateway in place, the app has no internet route in compose: every one of its networks is internal or has outbound NAT disabled. SMTP, OIDC sign-in, the TSA, outbound webhooks and a KMS therefore fail until you give each an explicit, reviewed egress path (for example a relay or forward proxy on a network with egress that the app reaches by name, allow-listed in the matching `PIN_*_ALLOWED_HOSTS`). The witness's network is internal too, so witness timestamps need the same (see [Trail anchoring](#trail-anchoring)). This is the one place this is recorded; it is an open item in the decision record.

### Trail anchoring

Design and trust boundary: [trail anchoring](../architecture/trail-anchoring.md). The anchor key belongs to the **anchor witness** (`witness` service, `crates/pin-witness`): `deploy-private.sh` creates `/opt/pin-private/secrets/witness-key` on the VPS with `openssl genpkey -algorithm ed25519` when it is missing, owned by the witness user (uid 10001, mode 600). The key is never transferred or printed and is mounted only into the `witness` container, which shares an internal network with the app and nothing else. The app (`PIN_ANCHOR_WITNESS_URL=http://witness:3400`) appends the anchors the witness returns hourly to the `pin-private_anchors` volume (`anchors.jsonl`, plus `anchor-key-<keyId>.pub`) and copies them to `trail_anchors`; the witness keeps its own hash-chained log on `pin-private_witness` (`heads-<keyId>.jsonl`).

- After the first deploy with the witness, run `./deploy/backup.sh` and record the fingerprint of `var/backups/pin-anchor-key-<stamp>.pub` (`openssl pkey -pubin -in FILE -outform DER | shasum -a 256`) somewhere off the VPS. Use that pinned public key for independent checks, never one fetched from the server at check time.
- To anchor now: `POST /api/v1/admin/trail/anchors` with reason and password. To check from the server: `GET /api/v1/admin/trail/verify`.
- Independent check (trusts only the anchor file and the pinned key), for example against a restored database through an SSH tunnel: `PIN_VERIFY_DATABASE_URL=… node --import tsx scripts/verify-trail.ts --anchors var/backups/pin-anchors-<stamp>.jsonl --public-key <pinned.pub> --database`. A bundle check is `--bundle evidence.json`. Exit status 1 means the chain contradicts a signed anchor: treat it as an integrity incident, preserve all volumes and logs, and do not anchor again.
- Never delete the `anchors` or `witness` volumes. Replace the key only by the rotation below: a new key gets a new `keyId` and its own head log, continues from the heads the old key signed, and anchors made with the old key still verify only against the old public key.
- Optional RFC 3161: set `PIN_WITNESS_TSA_URL` (plain `http://`), `PIN_WITNESS_TSA_ALLOWED_HOSTS` and `PIN_WITNESS_TSA_CA_FILE` (the TSA's CA chain, mounted read-only) on the `witness` service, and attach it to a network with egress to that one host. This sends a hash of each anchor statement to that TSA (outward egress; the owner must approve the TSA first). The witness verifies each token against the CA file before keeping it.

#### Anchor witness

- **Run locally:** `cargo build --release --manifest-path crates/Cargo.toml -p pin-witness`, then `crates/target/release/pin-witness keygen --out <dir>/witness-key` (mode 600, refuses to overwrite; prints the key id and public key) and `PIN_WITNESS_KEY_FILE=<dir>/witness-key PIN_WITNESS_DATA_DIR=<dir>/data PIN_WITNESS_LISTEN=127.0.0.1:3400 crates/target/release/pin-witness serve`. Point the app at it with `PIN_ANCHOR_WITNESS_URL=http://127.0.0.1:3400`. `PIN_WITNESS_LISTEN=unix:/path` listens on a socket instead (`PIN_ANCHOR_WITNESS_URL=unix:/path`).
- **Health:** `docker compose -f deploy/compose.yml ps witness` (the image's health check runs `pin-witness health`); its log is JSON lines on stderr (`witness.started`, `anchor.signed`, `anchor.refused`).
- **Refusals:** `anchor.refused` with `level: alert` (`fork`, `not-extending`, `tenant-mismatch`) means the chain the app presented contradicts what the witness signed. Treat it as an integrity incident like an exit 1 from `verify-trail.ts`: preserve all volumes and logs, verify with the pinned key, and do not anchor again until it is explained. Since 16 November 2026 the app commits first and has the witness sign only committed heads, so a rolled-back IQ/OQ recording or evidence export no longer produces a `fork`. If signing fails after the commit, the report is kept with `attestationFailed`; retry with `POST /api/v1/admin/iq-oq/reports/:id/attest` (quality area, reason, password) once the witness answers again.
- **Independent checks:** `node --import tsx scripts/verify-trail.ts --anchors var/backups/pin-anchors-<stamp>.jsonl --public-key <pinned.pub> --witness-log <heads-<keyId>.jsonl from pin-witness-heads-<stamp>.tgz> --database`, and `pin-witness verify-log --log heads-<keyId>.jsonl --public-key <pinned.pub> [--tsa-ca tsa-chain.pem]` (no database, no network).
- **First switch from the app-held key** (once): deploy, then the app anchors through the witness under a new `keyId`; the first anchor of each workspace sends its whole chain from genesis. Keep the old key's pinned public key for the earlier anchors (they verify only against it), then retire the old private key: `ssh "$PIN_SSH_TARGET" 'cd /opt/pin-private/secrets && openssl pkey -in anchor-key -pubout > anchor-key-retired.pub && shred -u anchor-key'`. It was readable by the app container, so it must not sign again.
- **Rotation** (planned, or after a suspected compromise of the witness). Fork protection carries over: `pin-witness rotate` records the hand-over in `rotations.jsonl` on the witness volume, signed by the old and the new key and carrying the last head the old key signed for every workspace, and the witness with the new key refuses any head that does not extend those. A new key without a recorded hand-over does not start while another key's log is on the volume (the refusal names `pin-witness rotate`). On the VPS, in `/opt/pin-private`, with `dc='docker compose --env-file secrets/deploy.env -f deploy/compose.yml'`:
  1. `./deploy/backup.sh` from the Mac (captures the head logs and the rotation record).
  2. `$dc stop app witness`.
  3. Create the new key beside the old one: `umask 077; openssl genpkey -algorithm ed25519 -out secrets/witness-key-next && chown 10001:10001 secrets/witness-key-next`.
  4. Record the hand-over (the witness must be stopped; it refuses while the old log is in use):
     ```sh
     $dc run --rm --no-deps -v /opt/pin-private/secrets/witness-key-next:/run/secrets/witness_key_next:ro \
       witness rotate --old-key /run/secrets/witness_key --new-key /run/secrets/witness_key_next
     ```
     It prints `witness.rotated` with both key ids, the old log's entry count and the number of workspaces carried. Any error leaves nothing written; do not continue.
  5. Swap the files: `cd secrets && mv witness-key witness-key-retired && mv witness-key-next witness-key && cd ..`, then `$dc up -d witness app`. The witness's `witness.started` line shows the new `keyId`; the app reads it at start.
  6. `./deploy/backup.sh`, record the new public key's fingerprint off-host, and check the hand-over offline against the key you pinned before: `pin-witness verify-log --log heads-<newKeyId>.jsonl --public-key <new.pub> --rotations rotations.jsonl` (from `pin-witness-heads-<stamp>.tgz`) must be valid, and its `rotations[…].from` must be the old pinned key id. The old log stays on the volume and in backups and verifies with the old public key.
  7. Shred `secrets/witness-key-retired` once the new key's first anchors verify. After a compromise, rotate first and investigate the old log: the hand-over carries what the old key signed, including anything signed with a stolen copy of it.
  - If the witness refuses to start after this release because an older `heads-*.jsonl` from a rotation made before `rotate` existed is on the volume: verify that log with its pinned key, then move it into a `retired/` directory on the volume (`docker run --rm -v pin-private_witness:/data alpine:3.22 sh -c 'mkdir -p /data/retired && mv /data/heads-<oldKeyId>.jsonl /data/retired/'`). That is a deliberate, recorded reset of fork protection for the old key's workspaces; note it in the change record.

### Audit logging

pgaudit records privileged database activity by the owner role (`pin`): DDL, role changes, writes and attempts to turn logging off. It goes to the Postgres server log, separate from the application log. The `db` service in `deploy/compose.yml` always runs the pgaudit image (`deploy/Dockerfile.db`: digest-pinned `postgres:17.11-alpine3.24`, musl collation, with pgaudit 17.1 compiled in and checksum-verified), so no compose call can silently fall back to an unaudited database. Alpine's native `su-exec` replaces the base's `gosu` helper, whose embedded Go runtime had security advisories. `deploy-private.sh` builds it and applies `deploy/pgaudit.sql` (idempotent) after every deploy.

- First switch on an existing volume: same major version, so the volume is reused as is, with no dump or reindex. Check `SHOW server_version` prints 17.x first; if the major version ever differs, plan a `pg_dump`/`pg_restore` migration instead. Take `./deploy/backup.sh` before.
- Verify: `docker logs pin-private-db-1 2>&1 | grep -E 'pgaudit extension initialized|AUDIT:'` shows the initialisation line and the `ALTER ROLE` statements. App health stays green, since `pin_app` is not audited.
- For a database image rollback, use the retained previous pgaudit image and the existing volume; keep pgaudit enabled. Check the PostgreSQL major version and extension before restarting the app. Do not fall back to a stock image that drops auditing.

Ship the logs off-host, or a host root can erase them. Docker's `json-file` driver keeps them only on the VPS (50 MB × 10). Choose one option:
- set the `db` service's logging driver to `syslog` (`syslog-address: tcp+tls://<collector>:6514`) or `journald` with journald forwarding;
- run a log shipper (Vector, Fluent Bit) reading `/var/lib/docker/containers/<db-id>/*-json.log` and sending to an append-only store (an object-lock bucket or a separate log host).

Each collector is a new egress destination and needs owner approval first. Alert on gaps (no `pgaudit extension initialized` after a restart), on `statement: SET pgaudit` or `SET log_statement`, and on any `AUDIT:` line outside a planned migration window.

## Safe operating boundaries

- Keep both SSH model-relay tunnels alive while using the DGX route. If they disconnect, stop the demo and investigate; do not change to the hosted model silently.
- Use only synthetic fixtures for paid inference and browser/application fixtures.
- Do not retry an action whose result is uncertain until its retained command status/receipt has been reconciled.
- Do not treat backup checkpoints or signed anchors as proof of immutable storage, or exports as complete evidence without checking against the expected retained head. Anchors detect rewrites of anchored history by someone without the signing key; they do not stop root on the VPS.

Evidence verification compares the full event objects and manifest digest with a retained export and trusted server checkpoint. Manifest digests are SHA-256 over RFC 8785 canonical JSON (the manifest says so in `digestScheme: jcs-sha256`), so a copy that was reformatted or re-ordered without a change of content verifies; the response reports the scheme checked as `digestScheme`. Standalone hash checks establish consistency with the supplied manifest; the online retained-export check binds that manifest to this server. Original destination snapshots are included when available.

## Client sound feedback

View settings contains Subtle interface sounds and Preview sound in both clients. Sounds default to a quiet fixed level and the mute preference persists per client origin. Only foreground navigation, submissions, newly completed responses and explicit action errors cue; typing, hover, historical runs, repeated polling and cancelled runs stay silent. The library synthesizes audio locally without sound files or network audio. Sound feedback is optional and never signifies approval or model correctness.

## Private local development with the DGX model

The owner's DGX model is approved only on a private Mac-local Pin instance, not on the VPS demo. On 4 October 2026 the owner revoked `local` on the VPS: the model is not shared with the team yet.

1. Make the DGX gateway key available once: `secrets/spark-litellm` (mode 0600, ignored) holds the LiteLLM key that Pi reads from `SPARK_LITELLM_API_KEY`.
2. `sh deploy/local-dev-db.sh` creates `secrets/local.env` on first run (owner-only, never printed). New instances use digest-pinned Postgres 17.11 in colima on `127.0.0.1:55433`; an existing container is preserved. The script applies migrations. Existing local containers need a separately backed-up minor image upgrade.
3. Run `node --import tsx deploy/local-dev.ts` and open `http://localhost:3000`. Sign in as `admin`, `employee` or `reviewer` with `PIN_BOOTSTRAP_PASSWORD` from `secrets/local.env`.

The `local` route uses `http://dgx-spark:4000/v1` over Tailscale with model `spark/default`. Its key is referenced by name (`credentialRef: spark-litellm`) and is never stored in records. On first seed it is approved through the `bootstrap-env` path, which the Trail records as an owner configuration decision, not a second-person Registry decision. On 4 October 2026 the LiteLLM gateway mapped `spark/default` to `DeepSeek-v4.1-Flash-EXL3` on the DGX engine (`127.0.0.1:8888` on the DGX). The alias is mutable, and no weight digests are attested. A stale Pi label calls it Qwen3.6; re-check the gateway model info before relying on the identity. The data stays on the Mac database and the owner's DGX; no hosted provider receives it.
