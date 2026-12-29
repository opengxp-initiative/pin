> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Data protection impact assessment (DPIA) draft: Pin

Art. 35 GDPR ([text](https://eur-lex.europa.eu/eli/reg/2016/679/oj)). Controller: **[Company]**. Version **[Version]**, draft of 2026-10-04. Prepared from the Pin design documents; every statement about the controller's facts must be confirmed by the controller. "Designed" and "planned" features are marked; see `toms.md` for implemented vs planned. Whether a DPIA is mandatory is for the DPO to decide; this draft assumes yes because Pin processes employee data with monitoring potential and may use hosted AI providers (Art. 35(3), national "must-do" list of **[Aufsichtsbehörde]** to be checked).

## 1. Systematic description (Art. 35(7)(a))

### 1.1 The system

Pin is a company-managed AI client for pharma employees: chat, document work, apps, and scheduled agents. Self-hosted server (API and worker, PostgreSQL, private artifact store) at **[Hosting provider, location]**; web client and Mac desktop client. Inference runs on Registry-approved model routes: **private** (company/DGX-hosted, no third-party model provider) or **hosted** (**[Model provider]**). Two profiles: ordinary, and controlled (approved GxP use cases with review and evidence).

### 1.2 Processing operations and purposes

| Operation | Purpose | Profile |
|---|---|---|
| Chat prompts and answers stored | Work support; continuity | Ordinary |
| Document upload, extraction, search, drafting | Document work, cited answers, completeness checks | Both |
| Controlled run: sources, drafts, review decisions, evidence | GxP evidence; legal obligation | Controlled |
| Trail (hash-chained event log) | Integrity, attribution, incident analysis | Both |
| Agents and schedules (designed) | Recurring drafts/proposals under revocable delegation | Both |
| Budget ledger | Cost control and admission before paid calls | Both |
| Local PII and confidential-term screening (designed) | Prevent leakage to hosted routes | Both |
| Notifications (in-app, webhook, email without content) (email designed) | Inform owners | Both |

Excluded purposes: performance or conduct evaluation, staff rankings, productivity scoring, disciplinary use.

### 1.3 Data subjects and data

Employees (users, reviewers, admins); third parties named in documents or prompts (colleagues, study personnel, possibly patients or trial subjects if users enter them; Pin is not intended for patient data, to be confirmed by the controller). Categories: account data (opaque user id, name, work email, roles); prompts, answers, uploaded text, documents; review decisions and reasons; Trail metadata; budget usage; screening metadata (counts, never raw values); operational logs without content. Special categories (Art. 9) may appear incidentally; controller to decide how this is restricted.

### 1.4 Data flows

1. Client (web/Mac) to Pin server over TLS (**[to confirm for the deployment]**; the current private demo reaches the server via an SSH tunnel to a loopback listener).
2. Server stores in PostgreSQL and artifact store at **[Hosting provider]**.
3. Private route: server to company-hosted inference endpoint (no external provider).
4. Hosted route: server to **[Model provider]** (prompt, selected files, tool results; third-country transfer if provider or sub-processors are outside the EEA). Designed: local screening precedes this hop, with warn/mask/block enforced at the server.
5. Mac client: only explicitly granted folders; file writes follow reviewed approval; device credentials in Keychain.
6. Egress is limited to configured model, connector, identity, webhook and update destinations (invariant 12); no product telemetry by design.

### 1.5 Retention (owner decisions; to be confirmed by the controller)

| Class | Retention | Note |
|---|---|---|
| Ordinary chats | 90 days default; users may shorten; admin bounds | Hard delete plus content-free tombstone |
| Controlled records | Quality owner's GxP schedule **[Retention GxP]** | No default shipped; reviewed disposition by two persons |
| Trail | At least as long as the longest record it covers | Content in ordinary events erased by key destruction (designed) |
| Legal hold | Until release | Overrides all |
| Telemetry/search logs | 30 days, no content | |
| Backups | 30 days | Deletion ledger replayed after restore (designed) |

Status: expiry, deletion, per-conversation encryption and legal hold are **not built** as of the 2026-10-02 acceptance record.

### 1.6 Roles and recipients

Controller: **[Company]**. Processors: **[Hosting provider]**, **[Model provider]** (if hosted routes used), Normivo if it operates the service (to be determined; see `avv-checklist.md`). Internal access: users (own content); admin (configuration, no transcript browsing); privacy and legal roles (separate, designed); reviewers (assigned controlled runs only); quality (schedules, disposition).

## 2. Necessity and proportionality (Art. 35(7)(b))

- **Legal basis (to be confirmed by counsel):** Art. 6(1)(f) or (b) for ordinary employee use; Art. 6(1)(c) for controlled GxP records; Art. 88 GDPR and § 26 BDSG for employment context. Per CJEU C-34/21 (30 March 2023) § 26(1) BDSG cannot be relied on alone if it only repeats necessity; a works agreement may serve as a collective agreement under Art. 88 only with Art. 88(2) safeguards. Flagged for counsel.
- **Purpose limitation (Art. 5(1)(b)):** purposes fixed in the works agreement; monitoring purposes excluded; technical safeguards (no admin transcript browser, aggregate cohort thresholds, no rankings).
- **Data minimisation (Art. 5(1)(c)):** no admin transcript access; screening before hosted routes; email notifications carry no content; screening metadata excludes raw values; opaque ids in the Trail.
- **Storage limitation (Art. 5(1)(e)):** 90 days default for ordinary chats, user can only shorten; controlled records bound to the quality schedule rather than "forever". Counsel to assess whether 90 days is justified for the stated purpose.
- **Alternatives considered:** not deploying; local-only inference (no transfer); metadata-only logging; shorter retention. Controller to record why the chosen scope is necessary.
- **Data subject rights (Art. 12 to 22):** self-service for ordinary chats; privacy role workflow for the rest; erasure may be denied for controlled/held data under Art. 17(3)(b),(e); correction by annotation, not editing controlled records.
- **Processors and transfers:** Art. 28 agreements; Chapter V assessment for hosted routes (`avv-checklist.md`).
- **Automated decisions (Art. 22):** none with legal effect on employees; schedules produce drafts/proposals only; humans approve.

## 3. Risk assessment (Art. 35(7)(c))

Scale: likelihood and severity each Low / Medium / High, for the **data subjects**. "Before" = without Pin's measures, "after" = with measures **as designed**; planned measures only count after they are implemented and tested.

| # | Risk | Before (L / S) | Key measures (see section 4) | After (L / S) |
|---|---|---|---|---|
| R1 | **Employee monitoring** and performance/conduct control from prompts, logs, usage | High / High | M1 to M4 | Medium / Medium |
| R2 | **Confidential leakage** (trade secrets, personal data) to hosted models | Medium / High | M5 to M7 | Medium / Medium |
| R3 | **Inaccurate outputs** used in GxP contexts (wrong draft, uncited claims) | Medium / High | M8 to M10 | Low / High |
| R4 | **Unauthorised access** (insider, credential theft, cross-workspace) | Medium / High | M11 to M14 | Low / High |
| R5 | **Function creep** (reuse for evaluation, new purposes, wider access) | Medium / High | M15, M16 | Medium / Medium |
| R6 | **Re-identification after masking** (quasi-identifiers, NER misses) | Medium / Medium | M6, M17 | Medium / Medium |
| R7 | **Cross-border transfer** to hosted providers (third-country access, sub-processors) | Medium / High | M18, M19 | Low / High until TIA done |
| R8 | **Over-retention / failed erasure** (backups, provider logs, Trail) | High / Medium | M20, M21 | Medium / Medium |
| R9 | **Unattended agents** acting beyond intent | Medium / Medium | M22 | Low / Medium |

The "after" ratings are the maintainers' proposals for discussion, not conclusions; the DPO and controller set the final ratings.

## 4. Measures mapped to Pin features, and residual risk (Art. 35(7)(d))

| ID | Measure | Pin feature | Status (2026-10-02 acceptance) |
|---|---|---|---|
| M1 | No transcript browser for admins; admin/reviewer role alone gives no casual transcript access | Invariant 9; tested in service integration | Implemented |
| M2 | Aggregate-only review metrics with cohort threshold; no staff rankings or productivity scoring | Plan section 6; aggregate review view | Aggregate view planned (M5); policy stance implemented as design rule |
| M3 | Works agreement purpose clause and verwertungsverbot | Works agreement draft | Draft |
| M4 | Budgets not used for evaluation; hierarchy workspace/team/individual | Budget ledger (admin-only view) | Ledger implemented; team caps planned |
| M5 | Local PII and confidential-term screening, client warning, server masks/blocks | Pre-flight scanner | Planned |
| M6 | Masking is risk reduction; recall report on synthetic DE/EN set; "not guaranteed complete" label | Scanner reporting | Planned |
| M7 | Registry-approved routes only; no silent fallback; UI shows private vs hosted | Registry, config digest | Implemented (Registry); UI disclosure to verify |
| M8 | Controlled runs bind use case, model, prompt, retrieval snapshot; citations resolve to retained sources; uncited claims flagged | Pin Config, completeness analysis | Implemented for synthetic fixtures |
| M9 | Human gate: exact artifact digest approved; requester cannot approve; fresh credential re-auth and reason | Pin Gate | Implemented (tested) |
| M10 | Critical decisions (release, eligibility, treatment) excluded from controlled scope | Plan section 1 | Scope rule |
| M11 | Server-side authority on every operation; workspace isolation tested in both directions | Invariant 1, `workspaces.test.ts` | Implemented |
| M12 | Least-privilege DB roles; runtime role cannot update/delete the Trail | Migrations 0002+, tests | Implemented (private deployment role grants to verify) |
| M13 | Hash-chained Trail with verify | Pin Trail | Implemented |
| M14 | Secrets never model- or renderer-visible; Keychain on Mac | Invariant 8 | Implemented |
| M15 | Separate privacy and legal roles; purpose-bound, second-person approved content access, logged | Roles | Planned |
| M16 | Egress allowlist, no unplanned telemetry | Invariant 12 | Design; "configuration alone is not a firewall" |
| M17 | Per-conversation reversible tokens only; irreversible redaction at retention thresholds | Scanner | Planned |
| M18 | Private route preferred; hosted only with Art. 28 contract and TIA | Registry approval | Process |
| M19 | Hosted provider retention and training terms recorded | AVV checklist | Process |
| M20 | Retention policy layering, expiry sweep with tombstones, legal hold | Retention concept | Planned (not built) |
| M21 | Per-conversation keys, crypto-shredding; backup 30 days with deletion ledger | Retention concept | Planned |
| M22 | Schedules: revocable delegation, pinned agent version, four-eyes approval, drafts only, pauses on revoked tool or owner leaving | Agent schedules design | Planned; on-demand agents implemented |

### Residual risk

- R1/R5: residual risk rests on organisational compliance and on admins with database-level access, which Pin cannot prevent (hostile administrator/kernel threat model is out of the tested scope, acceptance record).
- R2/R6/R7: screening cannot guarantee detection; hosted provider logs are outside Pin's deletion reach. For high-sensitivity content use the private route or block.
- R3: Pin does not guarantee model truth; human review remains the control.
- R8: backups and provider logs persist for their own periods.
- Overall residual risk and whether prior consultation under Art. 36 is needed: **[DPO to decide]**. If the DPO concludes high residual risk remains, consult **[Supervisory authority]** before processing.

## 5. Consultation

| Party | Basis | Status |
|---|---|---|
| DPO **[DPO]** | Art. 35(2): advice must be sought and documented | **[ ] pending** |
| Works council **[Works council]** | Art. 35(9) (views of data subjects or their representatives, where appropriate); § 87(1) Nr. 6 BetrVG co-determination | **[ ] pending** |
| Processors (hosting, model provider) | Art. 28(3)(f): assistance with the DPIA | **[ ] pending** |
| Supervisory authority | Art. 36 if high residual risk | **[ ] decision** |
| IT security, quality owner | Facts and schedules | **[ ] pending** |

DPO opinion (summary): **[ ]**. Works council position: **[ ]**.

## 6. Review

Review at pilot start, after 6 months, annually, and at any change of purpose, route, provider, retention or feature (new agents, new data categories). Next review: **[date]**.

## 7. Sign-off

| Role | Name | Date | Decision / signature |
|---|---|---|---|
| Controller representative | **[ ]** | **[ ]** | **[ ]** |
| DPO | **[ ]** | **[ ]** | **[ ]** |
| Works council chair | **[ ]** | **[ ]** | **[ ]** |
| IT security | **[ ]** | **[ ]** | **[ ]** |
| Quality owner | **[ ]** | **[ ]** | **[ ]** |
| Pin product owner (facts) | **[ ]** | **[ ]** | **[ ]** |

Sources: [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj); [CJEU C-34/21](https://curia.europa.eu/juris/liste.jsf?num=C-34/21); [EDPB Guidelines 01/2025 on pseudonymisation](https://www.edpb.europa.eu/our-work-tools/our-documents/guidelines/guidelines-012025-pseudonymisation_en) (consultation draft when the concept was written; final status to be verified).
