# Retention, deletion and PII masking: concept for owner decision

Status: proposal, not built. No code changed. Date: 2026-10-04. This is an engineering concept with legal research, not legal advice; the works-council and DPIA items need review by the customer's DPO and counsel (plan Section 9).

Scope: what Pin keeps, for how long, who can change that, what happens at expiry, and how Pin finds and masks personal data. It must respect plan invariants 7 (Trail) and 9 (privacy), the Section 4 rule "conversation cleanup cannot erase retained controlled evidence", and the Section 6 privacy defaults.

## 1. Summary of the recommendation

1. Retention is a **per data class policy** with layers: legal hold > controlled schedule (admin and QA only) > workspace bounds (admin) > user choice (shorter only, ordinary chats only).
2. **Ordinary chat** content is hard-deleted at expiry; a content-free tombstone stays in the Trail. Optional "mask after N days, delete after M days".
3. **Controlled records** follow a retention schedule and legal holds. Users cannot delete or shorten them. At the end of the schedule, a **reviewed disposition** (two persons) deletes or archives.
4. **Trail vs erasure: crypto-shredding with per-subject payload blobs.** The chain keeps metadata and the SHA-256 of the ciphertext blob. Destroying the blob key erases content while `verify` still passes. Controlled-profile Trail events keep their content (Art. 17(3)(b) and (e), GxP).
5. **PII scanning runs locally** (Presidio plus German/English recognizers). It is used as (a) an optional pre-flight before hosted inference (warn, mask or block), and (b) the masking step at retention thresholds. Masking is risk reduction, never anonymisation.
6. Phase 1 is retention plus deletion plus legal hold plus tombstones. Masking and crypto-shredding follow.

## 2. Legal and regulatory research

Status key: **In force**, **Draft** (consultation, not final), **Pending** (adopted but not yet applicable).

### 2.1 GDPR (in force)

| Provision | What it means for Pin |
|---|---|
| [Art. 5(1)(c), (e)](https://eur-lex.europa.eu/eli/reg/2016/679/oj) | Data minimisation and storage limitation: keep identifiable data no longer than necessary. A default of "keep forever" for chats is hard to justify; a default with a bounded maximum is defensible. |
| Art. 17(1), 17(3) | Erasure on request when no longer necessary, consent withdrawn or unlawful processing. Art. 17(3)(b) exempts processing needed for a legal obligation, (e) for establishment, exercise or defence of legal claims. GxP retention duties are the (b) case. The exemption covers only the data actually needed. |
| Art. 25 | Privacy by design and by default: short, bounded defaults; masking before hosted transfer; no admin transcript browsing. |
| Art. 30, 32 | Record of processing must state retention periods; Art. 32 names pseudonymisation and encryption as measures. Crypto-shredding and key separation fit here. |
| Recital 26 | Pseudonymised data is still personal data. Anonymous only if identification is not reasonably likely by any means. Regex/NER masking will not meet this bar for free text. |
| [EDPB Guidelines 01/2025 on pseudonymisation](https://www.edpb.europa.eu/our-work-tools/our-documents/guidelines/guidelines-012025-pseudonymisation_en) | Adopted 16 Jan 2025 for public consultation (reported by [Hunton](https://www.hunton.com/insights/publications/edpb-advises-on-pseudonymisation-for-gdpr-compliance)); **Draft** status: I could not confirm a final version, check before citing as final. Core points: pseudonymised data stays personal data; the "additional information" (key, mapping table) must be separated and protected, and the pseudonymisation domain defined. |
| [EDPB Opinion 28/2024 on AI models](https://iapp.org/news/a/edpb-weighs-in-on-key-questions-on-personal-data-in-ai-models) (Dec 2024, in force as an opinion) | Concerns model training and models, not deployer chat logs. Relevant to Pin only by analogy: anonymity needs a case-by-case likelihood assessment, never an assertion. I found no EDPB statement that specifically governs retention of prompts/outputs; treat prompts and outputs as ordinary personal data under the general rules. |

### 2.2 German employee data and works councils

- Art. 88 GDPR lets member states set specific employment rules. In [C-34/21 (30 Mar 2023)](https://curia.europa.eu/juris/liste.jsf?num=C-34/21) the CJEU held that a rule like the Hessian § 23 HDSIG, whose text mirrors § 26(1) sentence 1 BDSG, does not meet Art. 88(2) if it only repeats the "necessary" test. Consequence: do not rely on § 26 BDSG alone. Base employee processing on Art. 6(1)(b) and (f) (and a works agreement where it qualifies as a "collective agreement" under Art. 88), and document necessity. Note § 26(4) BDSG on collective agreements as an Art. 88 vehicle; the extent to which works agreements are a valid basis is still debated, so verify with counsel.
- [§ 87(1) no. 6 BetrVG](https://www.gesetze-im-internet.de/betrvg/__87.html): the works council co-determines introduction and use of technical devices designed to monitor behaviour or performance. The Federal Labour Court reads "designed" as "suitable", so a chat tool with logs is covered even if nobody intends surveillance. Retention is part of that: how long logs of employee prompts exist, who can read them, and whether they can feed performance review all define the monitoring potential. Short ordinary-chat retention with no admin transcript access is the strongest argument in a works-agreement negotiation.
- Pin already refuses staff rankings and productivity scoring (Section 6). Keep that out of any retention feature; masked analytics must stay cohort-aggregated.

### 2.3 GxP record retention

| Source | Status | Relevant rule |
|---|---|---|
| [EU GMP Chapter 4](https://health.ec.europa.eu/medicinal-products/eudralex/eudralex-volume-4_en) | In force (2011 text) | Records related to batches kept at least 1 year after batch expiry or 5 years after QP certification, whichever is longer. Records must be readable and available throughout the period. Other periods (e.g. clinical trial master file: 25 years under Reg. 536/2014 Art. 58) are specific. |
| [Chapter 4, Annex 11 and new Annex 22 drafts](https://health.ec.europa.eu/consultations/stakeholders-consultation-eudralex-volume-4-good-manufacturing-practice-guidelines-chapter-4-annex_en) | **Draft**: published 7 Jul 2025, consultation to 7 Oct 2025; final text targeted around Q4 2026 per [trade press](https://www.pharmtech.com/view/stakeholders-consultation-on-gmp-annex-11-chapter-4-and-new-annex-22) | Stronger data governance, ALCOA-style integrity, audit trail review, AI rules in Annex 22. Not binding yet; design to be compatible, cite as draft. |
| Annex 11 (2011) | In force | Clause 9 audit trails, clause 17 archiving: archived data must be checked for accessibility, readability and integrity. |
| [21 CFR 211.180](https://www.ecfr.gov/current/title-21/chapter-I/subchapter-C/part-211/subpart-J/section-211.180) | In force | Records kept at least 1 year after batch expiry (3 years after distribution for certain OTC items, 30 days after expiry for exempt radioactive products). |
| [21 CFR Part 11](https://www.ecfr.gov/current/title-21/chapter-I/subchapter-A/part-11) | In force | 11.10(c) protection of records to enable accurate and ready retrieval throughout the retention period; 11.10(e) audit trails kept at least as long as the subject records and available for agency review; record changes must not obscure earlier entries. |
| ALCOA+ (FDA and PIC/S data integrity guidance) | Guidance | Attributable, legible, contemporaneous, original, accurate, plus complete, consistent, enduring, available. "Enduring" and "original" are why user deletion of controlled records is incompatible. |

**Consequence.** Controlled records (GxP-relevant sources, drafts, approvals, commands and evidence) are owned by the quality system's retention schedule, not by the user. The retention period is set by the regulated product or process, not by Pin; Pin provides schedule, hold and disposition mechanics. Audit trails must outlive the records they describe and must not be altered, so an erasure request cannot remove them. For personal data inside them, Art. 17(3)(b) and (e) apply: Pin restricts further processing and access, documents the refusal and its legal ground, and erases when the schedule ends.

### 2.4 EU AI Act

- Art. 12 (automatic event logging by high-risk systems), Art. 19 (providers keep logs at least 6 months) and Art. 26(6) (deployers keep logs under their control at least 6 months, unless other law says otherwise) apply only to **high-risk** systems.
- Timeline: the Digital Omnibus delayed stand-alone Annex III high-risk obligations from 2 Aug 2026 to **2 Dec 2027**, and product-embedded ones to 2 Aug 2028 ([Sidley on the provisional agreement, Jun 2026](https://datamatters.sidley.com/2026/06/22/eu-lawmakers-reach-provisional-agreement-to-delay-key-eu-ai-act-obligations/); secondary sources report final Council approval on 29 Jun 2026, [Garrigues](https://www.garrigues.com/en_GB/garrigues-digital/ai-digital-omnibus-regulation-has-been-published-redefining-deadlines-and)). Treat as adopted but verify the Official Journal text before quoting dates to a customer. Art. 50 transparency applies from 2 Aug 2026 per the same sources.
- Is Pin high-risk? Honest assessment: **general chat, drafting and document work is probably not high-risk.** Risk arises from the use case: Annex III point 4 (employment, worker management, monitoring and evaluating performance) would capture any feature that scores staff, which Pin forbids. Some pharma uses may fall under product-safety legislation (medical devices) only if Pin output is a safety component; that is the customer's classification. Controlled-profile uses are not automatically high-risk either. Practical stance: Pin's Trail already exceeds the 6-month log minimum for controlled runs, so retention design does not conflict with Art. 26(6). Do not let ordinary-chat deletion shorten any log the customer classifies as an AI Act log; give the admin a "regulatory log" class (see 3.1).

### 2.5 PII detection and masking

- [Microsoft Presidio](https://microsoft.github.io/presidio/) (open source, MIT): analyzer (regex, checksum, context, NER via spaCy or transformers) and anonymizer (replace, redact, hash, mask, encrypt/decrypt operators). Runs locally in-process or as a small container; no third-party transfer. German support is through spaCy `de_core_news_*` or transformer models plus custom recognizers; stock Presidio recognizers are English-centric, so German IBAN, tax ID, phone formats and names need configuration and testing.
- Structured identifiers (email, IBAN with checksum, phone, patient/subject IDs by customer-defined regex, e.g. `SUBJ-\d{4}-\d{3}`) are detected reliably. Names, addresses and indirect identifiers in free text rely on NER: expect false negatives, especially for German, short context, pharma names that resemble people or drugs, and combinations of quasi-identifiers (age, site, rare condition).
- **Honest conclusion: masking reduces risk but does not anonymise.** Recital 26 and EDPB 01/2025 say residual re-identification must be assessed. Pin reports detector, version, language and counts, and says "not guaranteed complete".
- Reversible pseudonymisation (keyed tokens such as HMAC or format-preserving, mapping in a vault under separate key) keeps usefulness and allows re-identification by authorised staff, but remains personal data. Irreversible redaction (replace with `[PERSON]`) is the right default at retention thresholds.

### 2.6 How comparable enterprise AI tools do it

| Product | Admin org retention | User deletion | Legal hold | Source |
|---|---|---|---|---|
| ChatGPT Enterprise | Owner sets workspace retention, minimum 90 days (per FAQ); admins can view/export/delete workspace conversations (a stronger admin model than Pin invariant 9) | User delete removes from account, scheduled for permanent deletion within 30 days unless legal or security need | Compliance API / retention for legal needs; I did not verify a dedicated hold feature | [OpenAI data controls FAQ](https://help.openai.com/en/articles/8983778-chatgpt-data-controls-faq) |
| Microsoft 365 Copilot | Purview retention policies, with separate policy locations for Copilot and AI apps; interactions stored as compliance copies in Exchange | User deletion governed by policy; retained copies stay under retention | Purview holds and eDiscovery apply | [Microsoft Learn](https://learn.microsoft.com/purview/retention-policies-copilot) |
| Gemini for Workspace | Admin console history setting; Vault retention rules by OU or domain (added 2026) | User can delete if admin allows | Vault litigation holds; Vault rules and holds override user and Admin console settings | [Google Workspace Updates, Jun 2026](https://workspaceupdates.googleblog.com/2026/06/google-vault-now-supports-retention-rules-and-litigation-holds-for-Gemini-app.html) |
| Claude Enterprise | Custom retention, minimum 30 days; default indefinite; shortening deletes older data immediately on save | User deletion available | Not verified from the page I read | [Anthropic support](https://support.claude.com/en/articles/10440198-custom-data-retention-controls-for-claude-enterprise) |

Pattern to copy: admin-set organisation retention, legal hold overriding user deletion, deletion that is permanent after a short purge window. Pattern to avoid: **a shortening change that deletes immediately on save**; Pin should show an impact count and require confirmation and reason.

## 3. Concept

### 3.1 Data classes and defaults

"Expiry action": D = hard delete (with tombstone), M = mask then delete, A = archive then reviewed disposition.

| Class | Typical legal basis | Who configures | Min / max | Default | Expiry |
|---|---|---|---|---|---|
| Ordinary chats (messages, uploaded-in-chat text) | Art. 6(1)(f) or (b) for employer-provided tool; purpose: user's own work | Admin sets bounds and default; user may shorten | min 7 d / max 730 d, or "until user deletes" if admin allows | **90 days** after last activity (owner decision, 4 Oct 2026) | D; optional M at N then D at M |
| Controlled runs: sources, drafts, approvals, commands, evidence | Art. 6(1)(c) legal obligation (GxP, 21 CFR); 17(3)(b),(e) | Quality/admin by schedule per use case, with reason and second approver; never user | per schedule; floor from the regulatory rule set by the customer; no max below the floor | Schedule bound to the use-case classification; if none, 10 years placeholder that customer must confirm | A, then reviewed disposition (D or archive) |
| Trail / audit events | Art. 6(1)(c), 6(1)(f); GxP audit trail | Quality only, tied to longest controlled record it covers; users never | at least as long as covered records | Not less than the longest covered record; ordinary-chat metadata events: 2 years | Controlled: A. Metadata-only events: A or D by reviewed disposition. Content payloads: crypto-shred when owning class expires |
| Agent and schedule run outputs | Same as the run's profile | Ordinary-profile: admin bounds, owner may shorten. Controlled: as controlled runs | as chats / as controlled | Ordinary 90 days; controlled per schedule | D (ordinary), A (controlled) |
| Uploaded source artifacts | Follows the run or chat that cites them; sources cited in controlled runs are controlled | As owning class | as owning class | As owning class; chat-only uploads 90 days | D, blob and extracts together |
| Backups | Art. 32 availability, 6(1)(f) | Operator (admin and ops) | max 35 days | 30 days | Rolling D. Restore must re-apply the deletion ledger (see 3.4) |
| Telemetry / search logs | Art. 6(1)(f); security and operations | Admin | 7 to 90 d | 30 days, no content, no query text | D; aggregate only beyond |
| Regulatory log (optional, admin-flagged) | Art. 6(1)(c) if the customer classifies a use as AI Act high-risk or similar | Admin with reason | min 6 months (Art. 26(6) if applicable) | off | A |
| Legal hold | 6(1)(c)/(f), 17(3)(e) | Authorised role only | until released | none | Suspends all of the above for the matched scope |

Defaults are proposals; owner and customer counsel confirm. For controlled records Pin must not ship a "real" default period: it ships a required field that blocks use-case approval until set.

### 3.2 Policy layering

Resolution order for any record, evaluated server-side on every expiry run (invariant 1: authority is server-derived, never from the UI):

1. **Legal hold** on the record, conversation, user or workspace: no expiry action, no user deletion. Wins over everything.
2. **Controlled schedule** if the record is controlled: user setting ignored.
3. **User choice** (ordinary only): must be shorter than or equal to the workspace maximum. "Keep until I delete" appears only if the admin maximum allows it.
4. **Workspace default** (when the user chose nothing).

Rules:
- An admin lowering a maximum applies to existing items after an **impact preview** (count by class) and a confirmation with reason, then a grace period (default 7 days) before purge. Lengthening never resurrects deleted data.
- A user's "delete now" on an ordinary chat is allowed unless a hold applies; for a chat that spawned a controlled run, only the chat messages are deleted, the controlled run keeps its sources, drafts and evidence (Section 4 rule). The UI says so plainly.
- Casual chat is not made controlled by retention. Promotion of a chat into a controlled use case is a one-way operation that snapshots the needed content into the controlled record; downgrade is not possible (Section 1).

Settings UI:

- **Settings > Privacy (user):** dropdown "Delete my chats after": Keep until I delete / 30 / 60 / 90 / 180 / 365 days (options above the admin maximum are hidden, with a note "set by your organisation"); toggle "Mask personal data after N days" only when the admin enables it; "Delete all my chats now"; "Download my data"; a read-only box "Controlled records are kept by company policy" listing counts without content.
- **Settings > Retention (admin):** table per data class with default, min, max, expiry action; impact preview; change reason; history of policy revisions; Legal hold list (create, release, scope: user, workspace, run, date range); PII policy (hosted-inference rule: allow / warn / mask / block; masking thresholds); "Disposition queue" (items due for reviewed disposition); data-subject-request queue. No transcript viewer anywhere here.

### 3.3 Expiry actions: decision matrix

| Situation | Action | Why |
|---|---|---|
| Ordinary chat past retention, no hold | Hard delete message bodies, attachments and embeddings. Keep tombstone Trail event (ids, class, time, policy version, counts, no content). | Storage limitation; tombstone proves deletion happened |
| Ordinary chat past mask threshold N but before delete M | Irreversible redaction of detected PII in the stored text, keep rest; record detector version and counts | Keeps usefulness (search, learning) with less risk. Documented as risk reduction |
| Ordinary chat with keys destroyed (crypto-shred) | Content unreadable everywhere, including backups | Only way to reach already-written backups |
| Controlled record inside schedule | Retain; no mask; no delete; user cannot change | GxP, ALCOA "original", "enduring" |
| Controlled record schedule ended, no hold | Move to archive state; open a disposition item; two persons (quality owner and a different admin) approve; then delete or hand to the customer's archive; Trail records the disposition | Reviewed destruction is itself a GxP record |
| Controlled free text, view or export for non-reviewers | Mask in the view or the export only; export manifest declares redactions and is labelled not the complete original (Section 6) | Never alter signed or approved content |
| Legal hold present | Nothing expires; held items flagged | Art. 17(3)(e) |
| Erasure request and record is controlled or held | Restrict processing, deny erasure of that data with recorded ground, erase the rest, tell the subject | Art. 17(3), 12(4) |
| Backups | Time-box; keep a deletion ledger; after any restore, replay the ledger before service opens | Otherwise deleted data returns |

### 3.4 Trail versus erasure: decision

The Trail ([`pin_append_event`](../../deploy/migrations/0002_trail_protection.sql)) hashes `prior || "\n" || payload_text` and also stores the payload in `payload_text` and `data`. Therefore today any personal content in an event payload is in the chain forever. Options:

| Option | Integrity | Art. 17 / GxP | Cost | Verdict |
|---|---|---|---|---|
| A. Content in the event (today) | Perfect | Cannot erase; every ordinary chat message would be indefinite | None | Reject for ordinary content |
| B. Content in separate encrypted blob, event carries ciphertext digest and metadata, per-conversation (or per-subject) data key; erase by destroying key | Chain verifies after erasure: it commits to the ciphertext digest, which still exists or can be kept | Content is erased in effect (ciphertext without key; state this as "effectively erased", EDPB and DPAs generally accept key destruction when keys are truly gone and no backup keys remain). Controlled events encrypt too but their keys are retained until disposition | Key vault, encryption path, key backup discipline | **Choose** |
| C. Chain carries only content digests; content in a mutable store, deleted normally | Verifies | Digest of low-entropy text can be brute-forced; a digest of a short message is arguably still personal data | Simple | Reject alone; use salted/HMAC digests inside B |
| D. Rewrite or redact events | Breaks chain | Violates Part 11 and Annex 11 | n/a | Reject |

Design of B:
- A per-conversation data key (DEK) encrypts each message and event payload (AEAD, e.g. AES-256-GCM or XChaCha20-Poly1305). DEKs are wrapped by a workspace key (KEK) held outside the database (existing secret mechanism; invariant 8).
- Event row: `{type, ids, class, actor, blobRef, blobDigest = sha256(ciphertext), policy_version}`. Chain hash covers this canonical payload, so the chain contains no personal content, and the existing append function does not change.
- Erasure: delete blob rows and destroy the wrapped DEK. Write a `data.erased` event (scope, reason, legal ground, counts). The chain still verifies; `verify` reports the blob as `erased` instead of `missing`, which fixes the gap-versus-erasure ambiguity in evidence verification.
- Actor identifiers, timestamps and ids stay in the chain. They remain personal data (pseudonymous user id). Justification: Art. 6(1)(c)/(f) and 17(3)(b),(e) for audit integrity; mitigate by using opaque user ids (not email or name) in the chain and by erasing the user directory entry on offboarding, which unlinks the id.
- Controlled-class DEKs have the lifetime of the retention schedule; destruction only through reviewed disposition.
- Honest limit: ciphertext digests, sizes, times and ids remain. Backups containing keys must expire on the backup schedule.

### 3.5 PII scanning pipeline

```
input (chat, file, tool result)
  -> local scanner (Presidio analyzer, DE+EN, custom ID recognizers)
  -> policy for the destination (local-only model / hosted model)
       local model:  allow, flag
       hosted model: per workspace policy = allow | warn | mask | block
  -> mask action: pseudonymise (reversible, keyed vault) or redact (irreversible)
  -> admitted model attempt records: scanner version, entity counts, action, never the raw values
```

Decisions:
- **Pre-flight before hosted inference** is the headline privacy feature: default `warn` for ordinary profile, `mask` or `block` recommended for controlled profile and for any hosted route. It applies to prompts, selected files and tool results (invariant 2: auxiliary routes too). A user cannot override `block`.
- **Retention-time masking** reuses the same scanner, always irreversible redaction, because a reversible vault would keep the data personal and add a key to protect.
- **Reversible pseudonymisation** only inside one conversation for hosted calls (so the answer can be re-hydrated for the user): tokens like `<PERSON_1>`, mapping held in memory or in the conversation's encrypted blob, destroyed with the conversation. No cross-conversation vault in the MVP (fewer keys, smaller attack surface; consistent with EDPB 01/2025 separation of additional information).
- Scanner runs in the Pin server process or a sibling container with no outbound network (invariant 12). Model files ship with the image; no download at runtime.
- Residual-risk reporting: every masked item records "detector coverage not guaranteed"; the UI says "personal data was reduced, not guaranteed removed". Evaluate with a synthetic German/English test set including pharma terms and publish recall per entity type in the qualification pack (synthetic data only, AGENTS.md).
- Do not scan or mask inside signed or approved controlled artifacts; scan only at ingestion and at export views.

### 3.6 Data subject requests (DSRs)

| Request | Workflow |
|---|---|
| Access / portability (Art. 15, 20) | Self-service for the user's own ordinary chats ("Download my data"). For controlled records and Trail entries involving the person: a DSR officer (privacy role, not general admin) creates a request; Pin returns a scoped export of that person's items by id, produced by purpose-limited access (`purpose: data-subject-request`), recorded in the Trail. Content authored by other people is redacted. |
| Erasure (Art. 17) | User self-service for ordinary chats if no hold. Otherwise request to the privacy role: Pin lists matching items by class and shows for each: erase / deny with ground (controlled retention, hold, claims). The decision is recorded with reason and second approver; denied items are marked `restricted` (no further processing, hidden from search and model context) and scheduled for disposition at schedule end. The reply to the subject is within one month (Art. 12(3)). |
| Rectification (Art. 16) | Controlled records are not edited; a correcting annotation or new revision is added, per ALCOA. |
| Objection / restriction | Restriction flag as above. |

Invariant 9 handling: the privacy role works from **metadata and counts**, never from a transcript browser. To locate a person's data, the privacy role runs an identifier search that returns record ids, classes and dates, not text. Reading content is possible only (a) by the owner, or (b) via a purpose-recorded, second-person-approved access that logs a Trail event. Erasure itself needs no reading: it is key destruction by id.

### 3.7 Works council and DPIA

| Setting or feature | Works agreement (BetrVG § 87(1) no. 6) | DPIA (Art. 35) |
|---|---|---|
| Ordinary chat retention and the user's right to shorten | Yes: retention is part of monitoring potential | Include in the Pin DPIA |
| Admin access to content, QA sampling of casual chats | Yes, and recommend not enabling | Yes |
| Controlled-run audit access and review | Yes: reviewer access to employee-authored records | Yes |
| PII scanning on prompts | Yes: it inspects content automatically | Yes |
| Hosted inference with masking | Yes (data transfer to a processor) | Yes, including processor agreement and transfer analysis |
| Telemetry and aggregate review metrics | Yes: cohort minimum size, no named rankings | Yes |

Template bullets for the works agreement: purpose limitation (no performance or conduct evaluation from chat content); retention classes and maxima from Section 3.1; users may shorten, never lengthen; no admin transcript access; named roles for privacy and audit access with logging; escalation and consent for any exception; no use of masked or unmasked content for disciplinary measures unless the agreement permits; transparency notice in app; annual review. DPIA template bullets: description of processing and classes; necessity and proportionality (why the periods); risks (inference, re-identification after masking, key loss, admin misuse, hosted transfer); measures (local scanning, encryption, crypto-shredding, roles); residual risk; DPO opinion; review date. These are drafts for review, not clearance.

## 4. Implementation plan

Existing constraints verified in the repo: `records(id, kind, workspace, tenant, data jsonb)` and `events` are single tables; [`pin_protect_record`](../../deploy/migrations/0002_trail_protection.sql) blocks UPDATE of protected kinds but I found no DELETE trigger and no `REVOKE UPDATE, DELETE` on `events` or `records` in the migrations (plan invariant 7 intends this; verify the deployed role grants). `store.ts` has no delete operation. Migrations are numbered and checksummed, so everything below is **new files only** (`0007_...`), never edits to `0001`-`0006`.

### 4.1 Data model (new files)

- `0007_retention_policy.sql`: records kinds (no new table needed, JSON records fit the plan) `retention-policy` (head) and `retention-policy-revision` (immutable, add to protected kinds list via a new `pin_protect_record` replacement, as 0004/0006 did); `legal-hold`; `disposition`; `dsr`. Add a `retain_until timestamptz`, `retention_class text`, `hold_count int` columns to `records` and `events`-adjacent blob table via `ADD COLUMN IF NOT EXISTS`, with an index on `(retention_class, retain_until)`.
- `0008_delete_guard.sql`: BEFORE DELETE trigger on `records` and `events` that rejects deletion unless the session runs the SECURITY DEFINER function `pin_dispose(...)`, which checks the record is expired, unheld and not a protected class, writes the tombstone event in the same transaction and then deletes. Revoke direct DELETE from the runtime role. Protected controlled kinds can be deleted only via a `disposition` record with two approvals.
- `0009_payload_blobs.sql`: `payload_blobs(id, workspace, tenant, conversation, digest, ciphertext bytea, key_id)` and `data_keys(key_id, workspace, subject, wrapped_key, state active|destroyed, destroyed_at)`. Events gain `blob_ref` in the canonical payload only (no schema change to the chain function).
- Retention metadata is computed at write time from the policy version, and recomputed on policy change by the scheduler, not by UI.
- Legacy rows: existing events hold content in `payload_text`. Do not rewrite them. Options: treat pre-migration data as the demo epoch and reset, or declare a chain epoch boundary event and keep legacy content under the controlled class. Owner decision D6.

### 4.2 Scheduler job

- A single-flight tick (reuse the schedule-runner pattern in [agent-schedules.md](agent-schedules.md)): hourly `retention.sweep`.
- Selects expired, unheld ordinary items; for each, in one transaction: append `retention.expired` tombstone event (class, counts, policy version, no content) via `pin_append_event`, then call `pin_dispose`/destroy the DEK.
- Controlled items only create a `disposition` item and a Trail event; never delete themselves.
- Mask job: `retention.mask` runs scanner, writes redacted text, appends `retention.masked` with detector version and counts.
- Uncertain outcome (crash mid-sweep): the sweep is idempotent by item id; interrupted state is visible in the admin Retention pane; never reports success it did not observe (plan: uncertain outcomes visible).
- Backups: nightly ledger of deletions (`deletion_ledger`, ids and times only); restore procedure replays it.

### 4.3 API (under `/api/v1`, scopes server-checked)

| Endpoint | Scope | Purpose |
|---|---|---|
| `GET /retention/policy`, `PUT /retention/policy` (revision, reason, `expectedVersion`) | `policy:write` + reauth | Admin policy; returns impact preview with `?dryRun=1` |
| `GET/PUT /me/retention` | self | User shorter choice; validated against bounds |
| `DELETE /conversations/:id` | owner | Immediate delete unless hold |
| `POST/DELETE /holds`, `GET /holds` | `holds:write` (legal role) | Create/release; Trail event with reason |
| `GET /dispositions`, `POST /dispositions/:id/approve` | quality role, second person | Reviewed disposition |
| `POST /dsr`, `GET /dsr/:id`, `POST /dsr/:id/decide` | privacy role | Workflow in 3.6 |
| `POST /privacy/scan` | internal/self | Scan text, returns entity spans and counts, not stored |
| `GET /runs/:id/evidence` | existing | Extend verifier to understand `erased` blobs and declared redactions |

### 4.4 Phases

| Phase | Content | Size | Exit evidence |
|---|---|---|---|
| 1 (MVP) | Policy records and layering, user dropdown, admin pane, legal hold, ordinary-chat expiry sweep with tombstones, delete guard migration, impact preview, Trail events, runtime privilege review | about 2 to 3 weeks | tests below; policy history; no user path deletes controlled records |
| 2 | Per-conversation encryption, `payload_blobs`, crypto-shredding, verify understands `erased`, backup deletion ledger, DSR workflow, disposition queue | about 3 to 4 weeks | verify passes after key destruction; restore replays ledger |
| 3 | Local PII scanner (structured recognizers first, then DE/EN NER), pre-flight for hosted inference with warn/mask/block, retention-time masking, per-conversation reversible tokens, recall report | about 3 to 4 weeks | recall report on synthetic set; hosted route blocked when policy says so |
| 4 | Regulatory log class, export-view masking, archive/disposition handover, qualification mapping, works-council and DPIA drafts | about 2 weeks | documents reviewed by owner |

### 4.5 Tests

- Layering: user cannot exceed admin maximum; cannot shorten controlled; hold beats expiry; policy lowering shows preview and respects grace.
- Authority: forged `actorId`, UI flags, API clients without scope, admin role alone cannot read chats (invariant 9), cannot delete controlled records.
- Trail: after sweep and after key destruction, hash chain verifies; evidence verify marks `erased` not `missing`; tombstone has no content.
- DB: direct `DELETE`/`UPDATE` on protected kinds and events fails for the runtime role; `pin_dispose` refuses held/unexpired items.
- Idempotency and crash: kill sweep mid-transaction, rerun, no duplicate tombstones, no partial deletes.
- Backup: restore then ledger replay leaves no deleted content.
- PII: golden synthetic DE/EN set with recall/precision per entity; a hosted-route call with `block` never reaches the provider (egress test); masked output contains no original value; scanner has no network.
- DSR: scoped export contains only subject's data and records its purpose.

## 5. Claims guidance

Pin can honestly say:
- It supports configurable, layered retention with admin bounds, user shortening and legal holds.
- It supports data minimisation: local PII detection, optional masking or blocking before hosted inference, and deletion with a content-free audit tombstone.
- It keeps controlled records and the Trail under schedule and reviewed disposition, with integrity verification that remains valid after content erasure.
- It records privacy-relevant actions (holds, dispositions, DSR decisions, exports).

Pin must not say:
- That masking equals anonymisation, or that all personal data is detected.
- That deletion reaches backups, provider logs, or third-party hosted models. Hosted provider retention is governed by the provider contract; local deployment avoids that transfer.
- That Pin makes a company GDPR-, GxP-, Part 11- or AI-Act-compliant by itself. Compliance depends on the customer's purposes, schedules, agreements and procedures (plan Section 9 claims policy).
- That key destruction is "immutable erasure" in all cases; state "content irrecoverable once keys and backups of keys are gone".

## 6. Decisions for the owner

1. **Trail design: per-conversation encrypted payload blobs with crypto-shredding (Option B).** Recommendation: yes, phase 2; phase 1 ships without it but stops writing new ordinary-chat content into event payloads.
2. **Defaults (decided 4 Oct 2026):** ordinary chat **90 days**, max 730; agent outputs 90; telemetry 30; backups 30; controlled records have no default (the quality owner must set one). Admin-editable.
3. **Controlled schedule default:** ship none and block use-case approval until the quality owner sets a period. Recommendation: yes, never invent a GxP period.
4. **Hosted-inference PII policy default:** `warn` in the ordinary profile, `mask` in the controlled profile, admin may escalate to `block`. Recommendation: yes.
5. **Mask-then-delete feature:** ship as optional, off by default, redaction irreversible only. Recommendation: yes; skip reversible cross-conversation vault.
6. **Existing demo data and legacy events with inline content:** reset demo data at the epoch boundary, or keep as controlled. Recommendation: reset the demo workspace before first customer pilot; for real data declare an epoch event.
7. **New roles:** a separate `privacy` role (DSR) and `legal` role (holds), distinct from admin. Recommendation: yes; small teams may assign both to one named person, never the general admin by default.
8. **Legal review budget:** have a German data-protection lawyer review the works-agreement and DPIA templates, the C-34/21 basis choice, and the EDPB 01/2025 final status before any customer claim. Recommendation: yes, before pilot.

### Source caveats

- EDPB 01/2025 final status, the Digital Omnibus final text and dates, and the Annex 11/Chapter 4 final versions should be re-checked against official pages before citation to customers.
- Product retention behaviour for ChatGPT, Microsoft, Google and Anthropic is from vendor pages and trade summaries retrieved 2026-10-04 and can change. Legal hold detail for ChatGPT Enterprise and Claude Enterprise is not verified here.
- Retention periods quoted for Chapter 4 and 21 CFR 211.180 are summaries of the in-force text; confirm per product and per jurisdiction.

## 7. Phase 1 as built (retention, legal hold, delete guard)

- `0007_retention_metadata.sql`: `records.retention_class` and `records.retain_until`, the `pin_under_legal_hold` lookup, and an immutability trigger for `retention-policy-revision` records. `0008_delete_guard_expiry.sql`: DELETE and TRUNCATE are denied on `events` and `reservations` for every role, TRUNCATE on `records`, and a deny-by-default BEFORE DELETE trigger on `records` (held rows and protected kinds never; ordinary conversations and runs only inside `pin_expire_records`). The runtime role never had DELETE (`applyRuntimeGrants` already revoked it), but the revoke lived only in TypeScript and nothing guarded the owner role; the migration now repeats the revoke and adds the triggers.
- Classes and defaults: chats 90 days (admin maximum up to 730, users may only shorten), agent run outputs 90 days, search and telemetry logs 30 days (policy value only, no stored data yet), backups 30 days rolling (documented, run by operations). Controlled records have no default: a controlled use case needs `retentionDays` before it can be approved.
- Roles `privacy` and `legal` live in `user.roles`, assigned by an administrator, never to an administrator account, and grant no chat access (invariant 9).
- Expiry sweep: `RetentionSweep` runs every `PIN_RETENTION_INTERVAL_MS` (default 5 minutes) under an advisory lock, stamps `retain_until` from the current policy, deletes through `pin_expire_records`, and writes one content-free `retention.expired` event per record in the same transaction.
- Known limit: Trail events written before content encryption (for example `run.created` with the user's input) still hold message text. Deleting the chat records does not remove that copy; the encryption phase does.
- Expiry handler: `RetentionSweep`'s `onConversationExpired(scope, conversationId, tx)` (type `ConversationExpired` in `apps/server/src/retention-sweep.ts`). It runs once per expired conversation inside the sweep transaction, after the rows are deleted and before the tombstone commits, must be idempotent, and aborts the whole workspace sweep if it throws. The server's handler destroys the conversation's data key; tests pass a recorder.

## 8. Private chat (October 2026)

A private chat ([private chat](private-chat.md)) is ordinary chat with a much shorter life: its content is sealed under
its own conversation key and crypto-shredded when the person ends it, signs out or switches workspace, when the
workspace turns the feature off, or at the latest after its idle limit (policy `privateChat.maxIdleMinutes`, default 60,
range 5 to 240). Its content-free records are stamped to expire four hours after the last activity. It is never
searched, listed or exported, and its Trail events carry no title, text or content digest. A legal hold on the person or
the workspace refuses private chat instead of keeping or exempting it.
