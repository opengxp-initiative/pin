# Supplier assessment answer sheet (GAMP 5 Second Edition style)

**Status:** draft prepared 4 October 2026 from the repository at commit `485c9af` and later. It answers the questions a regulated customer typically asks in a supplier assessment or postal audit (GAMP 5 Second Edition, supplier activities and good practice for suppliers; EU GMP Annex 11 §3 suppliers and service providers). It is the supplier's self-declaration. It is not an audit result, a certification or a compliance claim.

**How to read the answers:** each answer is checked against the repository. Where the answer depends on the company that supplies Pin (Normivo) rather than on the software, it is marked **TODO (owner)**. The owner fills those answers in and signs; nothing in this sheet may be sent to a customer while a TODO remains. Items that other work streams are building on 4 October 2026 are marked **in progress**; they are not yet available.

Related documents: [regulatory mapping](regulatory-mapping.md), [Annex 22 positioning](annex-22.md), [acceptance record and known gaps](acceptance.md), [legal templates](../legal/README.md).

## 1. Company and product

| Question | Answer |
|---|---|
| Legal entity, address, registration | **TODO (owner):** Normivo legal entity details. |
| Product, version | Pin (the open-source AI harness for regulated environments, an OpenGxP project), version `0.1.0` in every `package.json`. There are no release tags yet; a deployed build is identified by its Git commit (recorded in the acceptance record for each private deployment). |
| Product category (GAMP software category) | The customer classifies. Supplier view: Pin is configurable software (category 4) for its configuration surfaces (policy, Registry, use cases, agents, schedules); customer-built connectors or extensions are category 5. The model behind a route is a separate supplied component (see section 9). |
| Licence | Apache-2.0 (`LICENSE`). Future pharma-specific modules are planned as separate private repositories; none is required for the core (`docs/architecture/product-boundary.md`). |
| Maturity | The codebase was written between 2 and 4 October 2026 (first commit `20d7ecf`, 2 Oct 2026; 89 commits by 4 Oct, one author). It is an MVP running as a private demo on synthetic data. It has no production customer. Customers should weigh this directly. |
| Staff, roles, training records | **TODO (owner):** number of developers and support staff, their qualifications, GxP and security training records. |
| Insurance (product and professional liability) | **TODO (owner).** |
| References, regulated customers | **TODO (owner).** None as of 4 October 2026. |

## 2. Quality management system

| Question | Answer |
|---|---|
| Documented QMS (ISO 9001, ISO 13485, ISO/IEC 27001 or equivalent) | **TODO (owner):** Normivo QMS scope and certification status. The repository holds engineering rules (`AGENTS.md`), an implementation plan with numbered invariants (`implementation-plan.md` §3) and an acceptance record, but these are not a QMS. |
| Document control | Repository documents are versioned in Git; each change is attributable to a commit. There is no controlled-document approval workflow (author, reviewer, approver signatures) for the documentation. **TODO (owner):** document control procedure. |
| Internal audits, CAPA, management review | **TODO (owner).** |
| Claims policy | Pin does not claim blanket compliance, determinism, model truth, immutable storage or qualified electronic signatures (`implementation-plan.md` §9). Customer suitability depends on intended use, deployed controls, procedures and evidence. |

## 3. Software development life cycle

| Question | Answer |
|---|---|
| Defined SDLC | Requirements are the numbered invariants (plan §3), the data model (§4), the API contract (§5) and milestone acceptance targets (§8). Design decisions are recorded in `docs/architecture/`. Work is delivered in bounded slices on isolated Git worktrees and reviewed and merged by a coordinating developer. **TODO (owner):** a written SDLC procedure that the customer can audit. |
| Requirements traceability | A traceability matrix generated from tests is **in progress** (tests tagged with the invariant they cover, with a per-release report). Today the mapping from invariants to tests exists only in prose (acceptance record, [regulatory mapping](regulatory-mapping.md)). |
| Coding standards | `AGENTS.md` (focused functions, deep modules cut by concept with one owner per rule, explicit boundaries, server checks authority on every operation); package entry points enforced by `npm run lint:boundaries` ([packages/README.md](../../packages/README.md)); Prettier formatting is enforced by `npm run format:check`; TypeScript strict type checks (`npx tsc --noEmit`). |
| Code review | A coordinating session reviews each delegated change before merge. There is no second independent human reviewer and no recorded code-review sign-off. **TODO (owner):** review procedure. |
| Use of AI in development | Much of the code was written with AI coding assistants under human direction. **TODO (owner):** state the policy and controls for AI-assisted development. |
| Independent review, penetration test | None on record. Planned before a production customer (plan §8, later items). |

## 4. Testing

| Question | Answer |
|---|---|
| Automated tests | Node test suite over `tests/*.test.ts`, `packages/runtime-pi/tests/*.test.ts`, `packages/sdk/tests/*.test.ts` and `packages/privacy/tests/*.test.ts` against a disposable Postgres; Rust tests in `apps/desktop/src-tauri`. The last recorded full run (acceptance record, 4 Oct 2026): 276 pass, 1 skipped (no Chromium); Rust 90 pass; native real-service acceptance 11 of 11. |
| What the tests cover | Authority and workspace isolation in both directions (`tests/workspaces.test.ts`), append-only Trail and role privileges (`tests/migrations.test.ts`, `tests/retention.test.ts`), evidence tampering and omission (`tests/server.test.ts`), fresh authentication (`tests/fresh-auth.test.ts`), budgets (`tests/budget-layers.test.ts`), reconciliation of uncertain outcomes (`tests/reconciliation.test.ts`), native path, symlink, drift and grant safety (Rust `tests.rs`, `service_tests.rs`, ignored `real_service_*` tests run by `scripts/acceptance-service.ts`). See [regulatory mapping](regulatory-mapping.md) for test names per control. |
| Known test gaps | No test of gate self-approval by a reviewer who owns the run (the check exists, `apps/server/src/proposals.ts`); no test that an expired session is refused; no server-level test injecting a failed Trail append before command dispatch (the engine-level test exists); no test of the `context.config-changed` continuation path. |
| Test environment, records | Tests run against a local disposable database. Results are console output; no signed test report is produced. A per-release test report (commit, environment, pass/fail) is **in progress**. |
| Customer-runnable IQ/OQ | **In progress:** an installation and operational check runner that writes its results through the Trail. Today `scripts/acceptance-service.ts` runs the native acceptance against a disposable service; it is a developer tool, not a qualification protocol. |
| Continuous integration | For the public preview, maintainers run checks on reviewed commits in private CI. GitHub Actions is disabled. See the [workflow definitions](../development/supply-chain.md) and request the test record for the exact revision under review. |

## 5. Change control and release

| Question | Answer |
|---|---|
| Source control | Git. Commits are attributable; there are no signed commits and no release tags. |
| Change requests, impact assessment | **TODO (owner):** procedure. Today changes are planned in `implementation-plan.md` and recorded in commit messages and the acceptance record. |
| Database schema changes | Numbered, checksummed SQL migrations (`deploy/migrations/`, runner `apps/server/src/migrations.ts`); applied migrations are never edited; the runtime refuses to start on an outdated schema. Tested in `tests/migrations.test.ts` (fresh and legacy upgrade, idempotent re-run, changed-checksum refusal). |
| Release notes, versioning | No CHANGELOG and no release process yet. The API is versioned (`/api/v1`, additive changes within v1, plan §5). |
| Customer notification of changes | **TODO (owner).** |
| Configuration changes inside Pin | Model routes, use cases, agents and schedules use propose and independent approval with fresh authentication and immutable revisions (see [regulatory mapping](regulatory-mapping.md)). Workspace policy changes require a reason and an admin session and are recorded in the Trail, but do not yet require fresh authentication or a second person. |

## 6. Configuration management and build

| Question | Answer |
|---|---|
| Dependency control | Exact-pinned npm versions with `package-lock.json`; `Cargo.lock` for the Mac app; a read-only version check for the Pi SDK (`scripts/check-pi-dependencies.mjs`). The last recorded `npm audit` showed zero findings (acceptance record). There is no automated dependency scanning. |
| SBOM | None yet. |
| Build reproducibility | The server image builds from `deploy/Dockerfile` on `node:24-bookworm-slim`, pinned by tag, not digest; Chromium from apt is unpinned; the runtime image includes development dependencies and runs TypeScript through `tsx`. Images are not signed. |
| Mac app | Tauri 2 build; sandboxed and ad hoc signed; no Developer ID signature and not notarized (acceptance record). |
| Deployment | Compose stack; `deploy/deploy-private.sh` copies an explicit source allowlist, transfers secrets separately, migrates, health-checks. Customer installations are not yet packaged for self-service. |

## 7. Security

| Question | Answer |
|---|---|
| Access control in the product | Identity from validated credentials; every read and write scoped to tenant and workspace; capability scopes; human-only scopes never granted to API keys (`apps/server/src/auth.ts`). Tested in `tests/workspaces.test.ts`. |
| Authentication | Local passwords (scrypt) and OIDC single sign-on (Microsoft Entra ID, Google, generic OIDC) with step-up re-authentication. MFA can be required for step-up confirmations through the provider's `amr` claim; not at sign-in. Not built: SAML; SCIM deprovisioning, back-channel logout and an idle timeout are **in progress**; no account lockout or login rate limit. |
| Secrets | Provider, SMTP and identity-provider secrets are referenced by name and read from server files (`apps/server/src/credentials.ts`); tested that they reach no record, event or response. Content encryption key (KEK) is file-based, escrowed separately from backups; no KMS integration or key rotation. |
| Data protection | Per-conversation encryption of ordinary chat content with crypto-shredding; controlled records are stored in plaintext by design (retained evidence). PII and confidential-term screening before inference (risk reduction, not anonymisation). |
| Vulnerability management | **TODO (owner):** intake (security contact, SECURITY.md), triage, patch timelines. None of these exists in the repository. |
| Operational logging | The server's request logger is disabled; the Trail is the only audit record. Structured operational logging is a known gap. |
| Hosting security | **TODO (owner)** for Normivo-hosted offerings (provider, location, certifications, physical security, backup encryption). The private demo is loopback-only, reached by SSH tunnel. |

## 8. Incident handling, support, continuity

| Question | Answer |
|---|---|
| Incident and problem management | **TODO (owner):** procedure, severity levels, customer notification times, data-breach notification support (GDPR Art. 33 support for the controller). |
| In-product support for incidents | Uncertain outcomes are explicit (`outcome_uncertain` commands, `uncertain` budget reservations) and reconciled by an authorised person with a reason (commands: `apps/server/src/command-gate.ts`; reservations: `apps/server/src/budget.ts` `reconcile`). Evidence bundles are exportable and verifiable. |
| Support model, SLAs | **TODO (owner).** |
| Backup and restore | `deploy/backup.sh` (database dump, artifacts, Trail checkpoint) and `deploy/restore-check.sh` (restore into disposable targets, verify each workspace's chain and the checkpoint, check artifact digests). One owner-approved drill passed on 4 October 2026. No scheduled backup cadence is tested. |
| Business continuity, end-of-support | **TODO (owner).** The open-source licence lets a customer keep running and maintaining the version it qualified. |

## 9. Third-party components and models

| Question | Answer |
|---|---|
| Key components | Pi SDK (`@earendil-works/pi-coding-agent` 1.0.0) as the agent engine with its built-in shell and file tools disabled and an explicit deny list (`packages/runtime-pi/lib/engine.ts`); Fastify; PostgreSQL 17; `openid-client` 6.8.8; Tauri 2. Supplier risk for the Pi SDK (a coding-agent SDK) should be assessed by the customer; Pin uses only OpenAI-compatible completions and its own broker tools through it. |
| AI models | Not supplied by Pin. Each route is approved in the Registry with provenance (`owned-artifact`, `provider-snapshot` or `mutable-alias`), location, trust and data location. A mutable alias cannot be independently pinned; the customer assesses the model provider separately. |
| Open-source licence review | Dependencies are pinned; third-party notices preserved. **TODO (owner):** a recorded licence scan. |

## 10. Source code escrow and open source

| Question | Answer |
|---|---|
| Source availability | The [Pin core](https://github.com/opengxp-initiative/pin) is public under Apache-2.0. Retain the source, dependencies and build records for the exact deployed revision. |
| Escrow for private modules | **TODO (owner):** only relevant if a customer licenses a future private module. |
| Ability to audit the source | Yes, under the licence. A customer or its auditor can build and test from source (`npm ci`, test commands in `docs/development/runbook.md`). |

## Signature

| Role | Name | Date | Signature |
|---|---|---|---|
| Supplier quality representative | **TODO (owner)** | | |
| Supplier technical lead | **TODO (owner)** | | |
