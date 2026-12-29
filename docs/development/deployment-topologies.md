# Deployment topologies

Pin is five things at runtime: the API/web server (`deploy/Dockerfile`), an isolated browser fixture (`deploy/Dockerfile.browser`), an isolated extraction worker that parses uploaded PDF and DOCX (`deploy/Dockerfile.extract`), two small Rust services that hold the server's remaining keys (the anchor witness, `deploy/Dockerfile.witness`, and the egress gateway, `deploy/Dockerfile.gateway`, [decision record](../architecture/egress-gateway-decision.md)) and Postgres 17. Two supported shapes follow. Neither is a public-internet deployment on its own; customers supply the items in the last section.

## Single host: Docker Compose

`deploy/compose.yml` runs `db`, `browser`, `extract`, `witness`, `gateway`, `app`, `ingress` and the maintenance-only `migrate` and `demo` on one host. Docker Engine 28.0 or later is required (gateway mode `isolated`, below).

- Private bridge networks; the app is published to `127.0.0.1:3300` and the database to `127.0.0.1:55432` (maintenance tunnel, can be deleted), both through `ingress`, a plain TCP forwarder (`deploy/ingress-forward.mjs`, run from the app image, no secrets). Docker publishes no port of a container whose networks are all internal, so the forwarder is the only container on `edge`, a network without outbound NAT.
- The browser sits on an `internal` network with no egress, no secrets and no database access.
- The anchor witness (`witness`) holds the Trail anchor key and nothing else, on its own `internal` network shared only with the app; the app holds no anchor key ([trail anchoring](../architecture/trail-anchoring.md#anchor-witness)).
- The extraction worker sits on its own `internal` network shared with the app only: no egress, no secrets (only the SHA-256 of the app's token), no volume, no published port. The app holds the token as the `extract_token` secret. Without the worker, PDF and DOCX uploads are refused; the app never parses them itself (invariant 10).
- Model egress (FR-37): `gateway` is the only container with provider keys and model egress (networks `models`, internal, and `egress`). The app reaches it on `models` with an admission ticket per request and holds no provider key.
- The app, the database, the jobs, the browser, the extraction worker and the witness are on internal networks only (`data`, `browser`, `extract`, `witness`, `models`), all in gateway mode `isolated`: the bridge has no address on the host, so these containers have no default route and no route to any host address, including the docker0 address and the DGX relay. A plain `internal` network would still give them the bridge's host address and every host service listening on it. `deploy/egress-check.sh` proves the app side and the gateway side after every deploy and in CI. SMTP, OIDC, a TSA and webhooks need an explicit egress path ([runbook](runbook.md#egress-gateway-model-egress-fr-37), "Other outbound traffic").
- Every service has a memory and CPU limit and a restart policy; `app`, `db`, `extract` and `ingress` have health checks (the witness image has its own); `app`, `ingress`, `browser`, `extract`, `witness` and `gateway` drop all capabilities and use a read-only root.
- Host services (the DGX relay) are reached by the gateway alone, as `host.docker.internal`, which only the gateway maps to the `egress` bridge's host address (`PIN_RELAY_ADDRESS`, default `10.213.240.1`); the relay forwarder listens there. `deploy/host-firewall.sh` (installed as a systemd unit) accepts the relay port only from that bridge and stops the `edge` bridge from opening connections to the host: Docker filters only forwarded traffic, not traffic to the host's own addresses. See [the runbook](runbook.md#network-layout-bridge).
- Backups: systemd timers on the host (`deploy/install-timers.sh`), daily backup and weekly restore drill, 30-day rolling retention, off-host copy and alert hooks. Details and the VPS steps are in [the runbook](runbook.md).

Limits: one host is one failure domain and there is one app replica.

## Kubernetes: Helm

`deploy/helm/pin` deploys the app, the browser, the extraction worker, the anchor witness, the egress gateway and a migration Job (a `pre-install,pre-upgrade` hook). It expects:

- External Postgres 17. The chart never deploys a database. Secret `pin-migration` carries the owner `DATABASE_URL` and `PIN_APP_DB_PASSWORD`; secret `pin-database` carries the least-privilege `pin_app` `DATABASE_URL`.
- Pre-created Secrets (`pin-content-kek`, `pin-bootstrap`, `pin-extract-token` with key `token`, `pin-witness-key` with key `witness-key`, `pin-admission-key` with `admission-key` and `admission-key.pub`, `pin-provider-credentials` for the gateway, ConfigMap `pin-gateway-ca` with `ca.crt`), and `extract.tokenSha256` set to the SHA-256 of the extract token (the chart refuses to render without it; only the digest reaches the worker). Values are never templated. The content KEK is mounted as a file and must be escrowed offline.
- A PVC for artifacts (kept on uninstall). `ReadWriteOnce` supports one replica (strategy `Recreate`); more replicas need `ReadWriteMany`, and the chart refuses `replicaCount > 1` otherwise.
- NetworkPolicies: default deny, app ingress from configurable peers, app egress to DNS, the browser, the extraction worker, the witness, Postgres, the gateway and a configurable allowlist (empty by default: list IdP, SMTP, TSA, webhook and KMS destinations explicitly); the gateway accepts the app only and reaches `gateway.egressTo` (default HTTPS to non-private addresses); the browser and the extraction worker accept connections from the app only and have no egress (the worker not even DNS); the single-replica witness (own PVC and key secret) accepts the app only and has no egress unless `networkPolicy.witnessEgressExtra` allows a TSA.
- The gateway (`gateway.enabled`, default on) runs one replica from a `scratch` image as uid 65532, with the provider credentials and the ticket public key; the app gets only the private ticket key. With `gateway.enabled=false` the app holds the DeepSeek key as before (development only). A CNI that enforces NetworkPolicy is required, and a policy that is not enforced protects nothing.
- Pods run non-root with a read-only root filesystem, dropped capabilities and the runtime-default seccomp profile; probes use `/health`. The browser and extraction pods mount no service-account token; the extraction pod also gets no service links and no Secret.

Replicas: every background worker is safe with several replicas. Email-outbox and webhook deliveries are claimed under a lease (`FOR UPDATE SKIP LOCKED`, `claimedBy`, `leaseUntil`; email is at-most-once, webhooks at-least-once), schedules use a unique firing key under an advisory lock, the retention sweep a try-advisory lock, webhook enqueue a cursor under a lock, and rate limits and sessions live in Postgres. Agent runs are replica-safe too: each replica holds a lease in Postgres, recovery only interrupts runs (and marks commands, reservations and firings uncertain) of replicas whose lease ran out, and a cancel on any replica reaches the one executing the run. `replicaCount > 1` is supported with `ReadWriteMany` artifacts; the chart then adds a PodDisruptionBudget and anti-affinity. The default stays one replica. A run in flight on a lost replica is interrupted (within about 40 seconds), never moved or replayed; object-storage artifacts are not implemented. Details, recovery numbers and Postgres options: [high availability](../architecture/high-availability.md).

```sh
helm template pin deploy/helm/pin | kubeconform -strict -summary   # offline check
helm upgrade --install pin deploy/helm/pin -n pin -f my-values.yaml
```

The chart was linted and rendered, and the manifests schema-validated; it has not been installed on a real cluster.

## What the customer provides

- **TLS termination and ingress.** Pin serves plain HTTP on a private interface. Use a reverse proxy, ingress or gateway with a certificate and HSTS; set `PIN_PUBLIC_URL` to the https address.
- **Identity provider.** OIDC (Entra ID or Google) for SSO, with step-up; see [identity and SSO](../architecture/identity-sso.md).
- **SMTP.** An approved relay for notifications and approvals, with the host on `PIN_SMTP_ALLOWED_HOSTS`. Unencrypted SMTP is accepted only for a loopback relay.
- **Postgres operations** (Kubernetes): version 17, point-in-time recovery or equivalent, TLS in transit, and a `pin_app` role distinct from the owner.
- **Backups held off-host.** Same-host and same-cluster copies are not disaster recovery. Provide an encrypted off-host target, honour the 30-day retention in [retention and privacy](../architecture/retention-and-privacy.md), run restore drills, and escrow the content KEK separately from every backup.
- **Model egress.** Approved destinations for hosted models, or an in-network company-private endpoint, listed in the gateway's upstreams; the Model Registry validates endpoints, the gateway enforces tickets and the allow-list, and the network policy keeps the app away from providers.
