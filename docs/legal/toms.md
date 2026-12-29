> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Technical and organisational measures (Art. 32 GDPR): Pin

Art. 32 ([text](https://eur-lex.europa.eu/eli/reg/2016/679/oj)). Status basis: `docs/qualification/acceptance.md` (private demo checked 2026-10-02 to 2026-10-04, synthetic data only) and `docs/architecture/retention-and-privacy.md`. Evidence is from a local synthetic environment and one private deployment; it is not a qualification, certification or compliance claim.

Status values: **Implemented** (built and covered by the named evidence), **Partial** (built in part; gap stated), **Planned** (designed, not built), **Operator** (depends on deployment, to be confirmed by the controller or host).

| # | Art. 32 aspect | Control | Status | Evidence / gap |
|---|---|---|---|---|
| 1 | Encryption at rest, per conversation | Per-conversation data key, wrapped by workspace key outside the DB; erasure by key destruction | **Planned** | Concept only (retention phase 2). Today content is stored in PostgreSQL and the artifact store without per-conversation encryption; volume/disk encryption at the host is **Operator** (to confirm with **[Hosting provider]**). |
| 2 | Encryption in transit | TLS between client and server and to model endpoints | **Operator** | Private demo listener is loopback-only (port 3300) reached by SSH tunnel; TLS termination for a production deployment must be configured and verified. Not claimed as implemented by the product. |
| 3 | Confidentiality: access control | Server derives identity from validated credentials; every operation checks workspace, membership, capability; client actor ids and model text are not authority | **Implemented** | Service integration tests (authority and scope checks); invariant 1. |
| 4 | Confidentiality: tenant isolation | Records keyed by workspace and id; explicit workspace on every read and write | **Implemented** | `tests/workspaces.test.ts` with a real second workspace, both directions, error bodies checked (4 Oct 2026). Limits: one workspace per user; demo provisioning path. |
| 5 | Confidentiality: no admin transcript browsing | Admin or reviewer role alone grants no casual transcript access | **Implemented** | Acceptance record, web workflow row. Purpose-bound, second-person-approved access for privacy role: **Planned**. |
| 6 | Least-privilege DB roles | Separate migration/administration and runtime roles; runtime role denied direct writes to the Trail | **Implemented** (tested) | Tests: runtime role denied direct Trail writes. The concept notes that no DELETE guard on `records` and `events` and no REVOKE were found in migrations 0001 to 0006; verify deployed grants. DELETE guard and `pin_dispose` are **Planned** (migration 0008). |
| 7 | Integrity: append-only Trail with hash chain | SHA-256 chain per tenant, serialized appends, server UTC time; `verify` | **Implemented** | Chain verified on the private deployment (481 events, 4 Oct 2026); restore drill verified per workspace. Limit: not immutable storage; a hostile database administrator is outside the tested threat model. |
| 8 | Integrity of approvals | Approval binds actor, authority, policy version, exact artifact digest, destination; requester cannot approve; reason and fresh credential reauthentication | **Implemented** (controlled flows, synthetic) | Gate tests; reconcile requires fresh password. Enterprise SSO/OIDC and qualified e-signatures: **Not implemented**. |
| 9 | Segregation of duties | Agents and use cases: proposer differs from approver (tested for agents: self-approval 403) | **Implemented** | `tests/agents.test.ts`. Schedules four-eyes: **Planned**. |
| 10 | Separate privacy and legal roles | `privacy` (DSR) and `legal` (holds) distinct from admin | **Planned** | Concept decision 7. |
| 11 | Sandboxed Mac app | Tauri app; explicit folder grants; native code enforces user/device/workspace/run/action/path/expiry; rejects traversal and symlink escape; no unrestricted shell; Keychain for credentials | **Partial** | Rust tests (48) and real-service tests cover path/grant safety. The `.app` has a strict ad hoc signature, **no Developer ID signature, not notarized**. Whether the macOS App Sandbox entitlement is enabled in the shipped build is **to be verified** (a Mac App Store readiness commit exists; no acceptance entry). |
| 12 | Local PII and confidential-term screening | Local scanner (Presidio, DE/EN), client warning, server-side mask/block before hosted inference | **Planned** | Not built; retention phase 3. Masking is risk reduction, not anonymisation. |
| 13 | Egress control | Only configured model, connector, identity, webhook and update destinations; no unplanned telemetry | **Partial** | Design invariant 12; "configuration alone is not a firewall". Network-level egress controls are **Operator**. |
| 14 | Secrets handling | Provider keys never model-, renderer-, log- or image-visible; Keychain for user/device credentials | **Implemented** | Invariant 8; Rust test per-user Keychain lookup (in-memory vault double). |
| 15 | Budget and cost admission | Persistent reservation before each paid call; uncertain outcomes counted; one paid request at a time | **Implemented** (global ceiling) | Hierarchical workspace/team/individual budgets: **Planned**. Budgets are not for performance evaluation. |
| 16 | Availability and resilience: backups | Owner-only backups with restore-check; backup before each deploy | **Implemented** (manual) | Backup `20261004T103037Z` restored into disposable targets; Trail verified; artifact digests matched. Scheduled backup cadence and cutover to restored target: **untested**. Backup retention (30 days) and deletion ledger replay: **Planned**. |
| 17 | Restore drills | Disposable-target restore with Trail checkpoint comparison | **Implemented** (one drill) | Repeat on a schedule: **Operator**. |
| 18 | Access logging | Trail records authority-relevant events; scoped content access itself recorded | **Partial** | Trail covers governed actions; purpose-recorded content-access events for audit/DSR: **Planned**. Read-access logging of all queries is not claimed. |
| 19 | Retention, deletion, legal hold | Layered policy, expiry sweep with tombstones, legal hold, reviewed disposition | **Planned** | "Persistent scheduling and retention expiry/deletion are not implemented" (acceptance). |
| 20 | Data subject requests | Self-service export/delete; privacy-role workflow on metadata | **Planned** | Concept section 3.6. |
| 21 | Recoverability after interruption | Restart converts held reservations to `uncertain`; uncertain commands reconciled, no silent replay | **Implemented** | `tests/reconciliation.test.ts` (synthetic fixture only). |
| 22 | Schema/change control | Numbered, checksummed migrations; runtime refuses outdated schema; pinned dependencies; `npm audit` zero findings at last check | **Implemented** | Migration tests; acceptance record. |
| 23 | Resilience against untrusted content | Document/model content never executes in a privileged context; fixed tool schemas | **Implemented** (design and tests for fixtures) | Invariant 10. |
| 24 | Authentication | Demo login and scoped app credentials; device credentials expire after 12 hours | **Partial** | Enterprise identity (OIDC/SSO), MFA: **Not implemented**. |
| 25 | Regular testing of effectiveness (Art. 32(1)(d)) | Automated tests (139 passed, 1 skipped; 48 Rust; real-service suite) and drill records | **Partial** | No penetration test or independent review on record: **Planned / Operator**. |
| 26 | Organisational: training, policies, incident handling, vendor management | Works agreement, DPIA, AVV, AI literacy | **Operator** | Controller to supply **[policies]**. |
| 27 | Pseudonymisation | Opaque user ids in Trail; per-conversation tokens for hosted calls | **Partial / Planned** | Opaque ids as a design rule; tokens planned. Pseudonymised data remains personal data (Recital 26). |

## Limits to state to reviewers

- Evidence is synthetic and from one private deployment; production-scale concurrency, hostile-administrator and kernel threat models, immutable storage and regulator acceptance are not demonstrated.
- Deletion does not reach backups beyond their window, provider logs or hosted model providers unless contractually regulated.
- Several measures cited in the works agreement and DPIA are **Planned**; they must not be represented as in place until this table is updated.
