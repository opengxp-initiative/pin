> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Pin legal and compliance templates (drafts)

Status: drafts prepared 2026-10-04 from `docs/architecture/retention-and-privacy.md`, `docs/architecture/agent-schedules.md` (section 15), `implementation-plan.md` and `docs/qualification/acceptance.md`. They describe what Pin is designed to do and what is built today. They do not claim that any company using Pin is compliant with GDPR, BetrVG, GxP or the EU AI Act. Statements about law need confirmation by counsel.

## Files

| File | Language | Purpose |
|---|---|---|
| `betriebsvereinbarung-entwurf.md` | German | Draft works agreement (BetrVG § 87(1) Nr. 6) |
| `dpia-draft.md` | English | Data protection impact assessment (Art. 35 GDPR) |
| `ropa-entry.md` | English | Record of processing activities entry (Art. 30 GDPR) |
| `toms.md` | English | Technical and organisational measures (Art. 32 GDPR), implemented vs planned |
| `avv-checklist.md` | English | Processor agreement checklist (Art. 28 GDPR) and transfer notes |
| `ai-act-assessment.md` | English | EU AI Act self-assessment template |

GxP and AI regulatory mapping for customer qualification (Part 11, Annex 11, PI 041, GAMP 5, CSA, AI Act, draft Annex 22) is in [`../qualification/regulatory-mapping.md`](../qualification/regulatory-mapping.md), with [`annex-22.md`](../qualification/annex-22.md) and the [supplier assessment](../qualification/supplier-assessment.md). It also records verified AI Act dates after the Digital Omnibus (Regulation (EU) 2026/1744).

## Intended reviewers

- German data-protection lawyer (external): legal basis, Art. 88 GDPR / § 26 BDSG question, transfer analysis, wording.
- Data protection officer (DPO) of the deploying company: DPIA, RoPA, TOMs, AVV.
- Works council (Betriebsrat) and its expert if any: works agreement, technical safeguards.
- Quality owner / QA (GxP): retention schedules for controlled records.
- IT security / CISO: TOMs, hosting, key management.
- Pin maintainers (Normivo): accuracy of the "implemented" and "planned" statements.

## Recommended review order

1. Maintainers confirm the implemented/planned status in `toms.md` against the then-current build (acceptance record).
2. Quality owner sets controlled-record schedules (no default is shipped for them).
3. DPO and counsel review `ropa-entry.md` and `dpia-draft.md` (facts, purposes, basis, risks). Fix the facts first because every other document refers to them.
4. Counsel and DPO review `avv-checklist.md` for each hosted provider and the hosting provider; run the transfer impact assessment.
5. Works council negotiation on `betriebsvereinbarung-entwurf.md`, after the DPIA draft is available to them (information duty, § 80(2) BetrVG; counsel to confirm).
6. DPO consultation on the DPIA is documented (Art. 35(2)); consult the works council (Art. 35(9), where appropriate) and, if residual high risk remains, the supervisory authority (Art. 36).
7. `ai-act-assessment.md` completed by the deployer, dates verified against the Official Journal.
8. Sign-off, then pilot. No pilot with real employee data before steps 3 to 6 are done.

## Placeholders to fill in (used across the files)

| Placeholder | Meaning |
|---|---|
| `[Unternehmen]` / `[Company]` | Legal name, address, registration of the controller |
| `[Betriebsrat]` | Name of the works council (and Gesamt-/Konzernbetriebsrat if competent) |
| `[Standort/Betrieb]` | Establishments covered |
| `[DSB]` / `[DPO]` | Data protection officer and contact |
| `[Qualitätsverantwortliche/r]` | Quality owner who sets GxP schedules |
| `[Datenschutzrolle]`, `[Rechtsrolle]` | Named persons for the Pin `privacy` and `legal` roles |
| `[Hosting-Anbieter]` | Hosting provider and server location |
| `[Modellanbieter]` | Each hosted model provider, region, contract |
| `[Pilotgruppe]`, `[Pilotzeitraum]` | Pilot scope and period |
| `[Aufbewahrung GxP]` | Retention periods per controlled record class (from QA) |
| `[Version]`, `[Datum]` | Pin version and document dates |
| `[Aufsichtsbehörde]` | Competent supervisory authority |

## Cross-document facts to keep consistent

- Ordinary chats: 90 days retention by default (owner decision); users may shorten, never lengthen. Workspace bounds are admin-set. The concept document's earlier 180-day proposal is superseded.
- Controlled records: quality owner's GxP schedule; legal hold overrides everything.
- Retention expiry, per-conversation encryption, local PII screening, privacy/legal roles, scheduled agents and email notifications are **not built** as of the 2026-10-02 acceptance record (see `toms.md`). Documents describe them as designed targets. Superseded: phase 1 of these was built on 4 October 2026 (acceptance record); `toms.md` and the other drafts have not yet been updated to match. The regulatory mapping states the current status.
