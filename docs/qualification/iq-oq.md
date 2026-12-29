# Installation and operational qualification (IQ/OQ)

**Status:** built 4 October 2026. `scripts/qualify-installation.ts` is a runner the customer executes against its own installed Pin. It checks the installation (IQ), exercises the controls through the public API with synthetic data (OQ), and records the result through the Trail as a signed report. It supports the customer's qualification; it does not replace it.

Related: [traceability matrix](traceability.md), [regulatory mapping](regulatory-mapping.md), [Trail anchoring](../architecture/trail-anchoring.md), [runbook](../development/runbook.md).

## Before you run it

- An administrator account that may sign in with a password (with SSO-only sign-in, use the break-glass administrator).
- Trail anchoring configured through the anchor witness (`PIN_ANCHOR_WITNESS_URL`, `PIN_ANCHOR_DIR`); without it the IQ fails and the report carries no signed anchor. An app that signs in process (`PIN_ANCHOR_KEY_FILE`, tests and development only) fails IQ-WITNESS.
- The labelled test route enabled during the OQ (`PIN_ENABLE_TEST_PROVIDER=1`; it performs no inference and contacts nothing). Without it the chat, documents, gate, evidence and webhook checks are reported as not run and the verdict is `incomplete`.
- Optional: `PIN_BUILD_COMMIT` and `PIN_IMAGE_DIGEST` set by the deployment, so the IQ can record them; a copy of the anchor public key (`anchor-key-<id>.pub` from the anchor directory) kept off the host, to pass as `--anchor-public-key`.

## Running it

The runner is in the server image. On the Docker host, against the loopback listener:

```sh
docker compose -f deploy/compose.yml exec app \
  node dist/scripts/qualify-installation.js --url http://127.0.0.1:3300 --user admin --out /tmp/pin-qualification
```

Copy the files out with `docker compose cp app:/tmp/pin-qualification .`. From a checkout (for example a workstation with an SSH tunnel), `npm run qualify -- --url http://127.0.0.1:3300 --user admin`.

| Option | Meaning |
|---|---|
| `--url` | The Pin origin, without `/api/v1` |
| `--user` | Administrator username |
| `--password-file FILE` | Read the password from the first line of a file (warns when other users can read it). Without it the runner prompts at the terminal, without echo. The password is never accepted on the command line. |
| `--out DIR` | Where to write the report (default `pin-qualification/`) |
| `--iq-only` | Installation checks only; no workspace is created |
| `--anchor-public-key FILE` | Expected anchor public key; the IQ fails if the server signs with another key |
| `--backup-timer UNIT` | systemd unit of the backup schedule (default `pin-backup.timer`) |

Exit code 0 means recorded, verdict `pass` and the bundle verified; 1 means a failed or not-run check, or a recording or verification problem; 2 is a usage error.

Each run writes `pin-iq-oq-<UTC time>-<id>.json` (the signed bundle), `.html` and `.pdf` (the report), and `.verification.json` (the runner's own check of the bundle). Re-running is safe: every run uses a new workspace and records a new, dated report; earlier reports stay unchanged.

Verify a bundle later, on any machine, trusting only the public key and optionally the anchor export (the app's `anchors.jsonl`, or the witness's own `heads-<keyId>.jsonl`, which has the same line format). `--verify` recomputes both digests and checks that the attestation's event hashes, is signed by that key and names this report's id and digests:

```sh
node dist/scripts/qualify-installation.js --verify pin-iq-oq-….json --public-key anchor-key-<id>.pub [--anchors anchors.jsonl]
```

## What the checks prove

Each check names the requirement IDs of the [registry](requirements.json), so the report lines up with the traceability matrix of the release.

### IQ (read-only)

| Check | Proves | Requirements |
|---|---|---|
| IQ-HEALTH | Service and database answer the health check | M5-6 |
| IQ-FACTS | The administrator can read installation facts | FR-28 |
| IQ-VERSIONS | Pin version, Node, runtime engine; build commit and image digest when the deployment provides them | INV-02, FR-25 |
| IQ-MIGRATIONS | Every migration shipped in the image is applied with an identical checksum; records a digest of the whole ledger | FR-23, M5-5 |
| IQ-DB-ROLE | The runtime database role is not a superuser and does not own the Trail table | INV-07, M0-2 |
| IQ-SECRETS | Content KEK, anchor key and bootstrap password are present; lists model credentials that are not, or that the egress gateway holds instead (values are never read or returned; KEK and anchor key show public fingerprints) | INV-08, FR-14, FR-04 |
| IQ-ANCHOR | Anchoring is configured, with the expected key when given; schedule and TSA | FR-04, INV-07 |
| IQ-WITNESS | The anchor key is held by the anchor witness and the app cannot read it: anchors are not signed in the app process, and no file the app can read under its secret mounts (`PIN_ANCHOR_KEY_PROBE_DIRS`, default `/run/secrets`, plus the anchor directory) holds the witness private key. Records the witness URL and key fingerprint (`keyId`); never reads or reports key material | FR-36, FR-04, INV-07 |
| IQ-TRAIL | The administrator's workspace chain verifies against its signed anchors | INV-07, FR-04, M0-3 |
| IQ-EGRESS | Allowlists (SMTP, TSA, KMS) have no wildcards; hosted model routes use https; lists every configured destination | INV-12, M4-6 |
| IQ-GATEWAY | With `PIN_EGRESS_GATEWAY_URL`: the ticket key comes from a file, the gateway answers `/healthz` and trusts that key id, no provider credential file is readable in the app, and the app cannot open a TCP connection to any approved model host (a connection attempt only, nothing is sent). Without the gateway: informational | FR-37, INV-08, INV-12 |
| IQ-EXTRACT | The extraction worker that parses PDF and DOCX answers with the shared token and reports itself non-root, on a read-only root, without secret files or credential variables, and unable to connect to `1.1.1.1:443`; the runner evaluates the report, not the worker. Informational when no worker is configured (PDF and DOCX are then refused). The report is the worker's own and corroborates the deployment definitions | INV-10, FR-16 |
| IQ-TLS | Over https the HSTS header is present; plain HTTP is accepted only on loopback (informational) | FR-03, INV-12 |
| IQ-BACKUP | The backup timer is enabled (`systemctl`), or informational when not detectable from where the runner runs (inside a container) | M5-5 |

### OQ (synthetic, in a dedicated workspace)

The OQ never touches the customer's working workspaces. It provisions a dated workspace `iqoq-<UTC time>-<hex>` with three synthetic people (administrator, requester, reviewer) whose random passwords exist only in the runner's memory, and closes it at the end. The workspace and its Trail chain are kept as evidence; its accounts are deactivated.

**Least privilege for the qualification administrator** (since 16 November 2026). Whoever provisions the workspace (the `quality` area is enough) sets the synthetic administrator's password, so that account is never a full administrator. It is an `employee` holding only what the runner provably uses there: the `quality` area (reports, Trail verification and on-demand anchoring), `models` (the policy change), `budgets` (a user cap), `integrations` (a webhook and its deliveries) and the `privacy` duty (screening rules). Each is granted only when the creator holds it in the parent workspace (a full administrator holds all of them); the rest is listed as `withheld` in the response, and the OQ checks that need it fail with 403. Set-up (the workspace record, users, defaults, the use case) runs as the system actor `bootstrap`. The grant is recorded in the qualification workspace's Trail as `user.admin-areas-changed` (areas, duty, withheld, creator, basis, reason) and in the parent's `iq-oq.workspace-created`. A full administrator of the parent workspace, and nobody else, can make the synthetic administrator a full administrator afterwards: `POST /api/v1/admin/iq-oq/workspaces/<id>/full-admin` (reason and password; `user.role-changed` there, `iq-oq.full-admin-granted` in the parent). The synthetic reviewer's password is also set by the creator, so the qualification workspace's four-eyes checks prove that the controls work, not that two real people took part.

| Check | Proves | Requirements |
|---|---|---|
| OQ-PROVISION | The workspace is created only with a reason and fresh authentication | FR-28, M5-1 |
| OQ-LOGIN | Password sign-in works and refuses a wrong password | INV-01, FR-03 |
| OQ-CHANGE-CONTROL | A policy change without re-authentication and one by an employee are refused; with reason and password it is recorded (`policy.updated`); screening rules and a webhook are set up the same way | M5-1, INV-04 |
| OQ-CHAT | A chat run on the test route completes with a configuration digest and Trail events; the workspace administrator cannot read it | INV-02, INV-07, M1-2 |
| OQ-AUTHORITY | Anonymous 401, employee 403 on administration, reports scoped per workspace, a run unreadable from another workspace | INV-01, M0-1 |
| OQ-DOCUMENTS | A retained synthetic SOP is cited by source id and digest; the completeness report carries citations | M2-1, FR-16 |
| OQ-GATE | Self-approval 403, approval without re-authentication refused, a stale digest 409, the reviewer approves; the signed record shows printed name, meaning and reason | INV-04, M2-3, M2-4, M2-5, FR-06 |
| OQ-EVIDENCE | The evidence bundle verifies on the server, and its manifest is authenticated offline by the signed `evidence.exported` event (attestation) against the anchor key; a tampered copy is rejected | M2-6, FR-04 |
| OQ-TRAIL | The workspace chain verifies; an on-demand anchor verifies offline with the public key | INV-07, M0-3, FR-04 |
| OQ-PII | A glossary term set to block is refused (422) for a hosted route before anything is stored; the Trail keeps counts, not the text | INV-14, FR-11, M1-7 |
| OQ-BUDGET | Budget caps are administrator changes; the requester sees the cap and USD 0 spent, which also shows the OQ made no paid request | INV-11, FR-12, M5-1 |
| OQ-WEBHOOK | A Standard Webhooks delivery reached the receiver, which verified the signature | FR-20, M4-5 |
| OQ-CLOSE | Closing revokes the synthetic accounts: an existing session and a new sign-in are refused | M3-3, FR-02 |

**No paid route is ever called.** Runs use the test route. The screening check uses a hosted route only for a documents run, which never dispatches at creation, so even a broken screen could not reach the provider. Admission refusal of a paid attempt needs a paid route and is therefore left to the automated tests (INV-11 in the matrix).

## How the result is recorded

The runner submits its report to `POST /api/v1/admin/iq-oq/reports` with a reason and the administrator's password. The server:

1. checks the report's shape and computes its result digest (SHA-256 of the RFC 8785 canonical JSON);
2. reads corroborating facts from the qualification workspace's own Trail (events by type, head, verification against the anchors);
3. in one transaction, appends `iq-oq.recorded` (report id, result and corroboration digests, verdict, counts, reason) to the administrator's workspace Trail and stores an immutable `iq-oq-report` record (migration 0019 blocks any update; deletion is denied by default), then commits;
4. only then has the anchor witness sign exactly that committed head (written to the anchor export first) and returns it as the bundle's `attestation`.

If the signature fails after the commit (witness unreachable, for example), the report stays recorded, the response carries `attestation: null` and `attestationFailed`, and `--verify` fails until it is signed. Sign it later with `POST /api/v1/admin/iq-oq/reports/<id>/attest` (reason and password): this appends `iq-oq.attested` naming the report and its manifest digest and has that event signed. See [Attestations](../architecture/trail-anchoring.md#attestations-evidence-and-iqoq-bundles-format-v2).

The bundle is the record plus a manifest digest and the attestation: the manifest carries `version` (2; reports recorded before 16 November 2026 are version 1 and carry `anchor` inside the record), `kind: pin.iq-oq` and `digestScheme: jcs-sha256`, and `manifestDigest` is SHA-256 over the RFC 8785 canonical JSON of the manifest (members sorted by UTF-16 code units, no whitespace, ECMAScript number and string serialisation). The result digest is computed the same way over the report. Because the digest does not depend on key order or formatting, a bundle that was pretty-printed or re-serialised by another tool still verifies; `--verify` reports the scheme it checked as `digestScheme` and refuses a manifest with an unknown or missing scheme. It also refuses a bundle whose manifest `version` is neither 1 nor 2 (`Unknown IQ/OQ bundle format`); before 24 November 2026 any version other than 1 was checked as version 2. The HTML and PDF renderings (`GET /api/v1/admin/iq-oq/reports/:id?format=html|pdf`) show pass or fail per check with requirement IDs, the recording signature (printed name, time, meaning, reason, authentication method), the server corroboration and the integrity values. The PDF is not PDF/A and carries no digital signature; see [audit review and signatures](../architecture/audit-review-and-signatures.md) for archiving.

**Trust boundary.** The server cannot re-run the runner's checks. The report records what the published runner observed, signed by the administrator who ran it; the corroboration section shows what the server itself saw in the qualification workspace. From the moment of recording, the Trail, the anchor and the immutable record protect it.

## Inspect a report and retry signing

Open **Administration → Governance → IQ/OQ reports** with full administration or the quality area. Choose **Inspect** to read the witness status and open HTML, PDF or an Ink export. Ink requires its own [issuer configuration](ink.md). Verify signatures offline with an independently obtained key.

If a current report was recorded without a witness signature, restore witness availability, choose **Retry signing**, enter a reason and authenticate again. The retry adds a Trail event and signs its head without repeating the checks or changing their verdict. A failed check remains failed. Verify legacy reports using the original anchor.

Dedicated IQ/OQ workspaces use the in-process test route for inference. The runner adds it to the policy during the change-control check when the test provider is enabled. A second fixture, `oq-screening`, uses a reserved `.invalid` hostname and no credentials. It exercises hosted-route screening before storage. Pin blocks all non-test inference in dedicated IQ/OQ workspaces, including existing ones and after a policy or Registry change. Ordinary workspaces remain available for separate model qualification.

## What stays with the customer

- **PQ:** performance qualification for each intended use, including the Annex 22 use-case qualification (`docs/qualification/annex-22.md`) with the customer's own test data and acceptance criteria.
- **Procedures and plans:** validation plan, user requirements, risk assessment (confirming or changing the supplier's risk classes), test plan approval, deviation handling, change control and periodic review SOPs.
- **People:** training records, signature accountability (21 CFR 11.10(j), 11.100), role assignments and access reviews.
- **Infrastructure:** network segmentation and firewalls, TLS termination, backups and their restore drills, off-host copies of the anchor public key and export, KEK escrow, host hardening and monitoring.
- **Release decision:** reviewing this report and the release's traceability matrix, and deciding that the system is fit for its intended use.
