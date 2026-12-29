> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# Record of processing activities: entry template for Pin (Art. 30 GDPR)

Art. 30(1) record of the controller ([text](https://eur-lex.europa.eu/eli/reg/2016/679/oj)). Fill all bracketed fields. If **[Company]** acts as processor for another controller, a separate Art. 30(2) record is needed (not covered).

| Field (Art. 30(1)) | Entry |
|---|---|
| Processing activity name | Pin: company-managed AI client (chat, documents, apps, agents) |
| Version / date | **[Version]**, **[Date]** |
| (a) Controller | **[Company]**, **[address]**; representative **[ ]**; DPO **[DPO, contact]**; joint controllers: none (to confirm) |
| (b) Purposes | Work support (drafting, document work, search, Q&A); preparation of drafts and proposals for human-approved controlled (GxP) processes; evidence of controlled processes (Trail, approvals); system security and operation; cost control (budgets). Excluded: performance or conduct evaluation, staff ranking. |
| Legal basis | **[To be confirmed by counsel]**: Art. 6(1)(f) or (b) (ordinary use); Art. 6(1)(c) (GxP records); Art. 88 GDPR / § 26 BDSG with works agreement **[Betriebsvereinbarung date]**; note CJEU C-34/21. Art. 9 data: not intended; **[condition if any]**. |
| (c) Data subjects | Employees (users, reviewers, admins); third parties named in content **[patients/trial subjects only if a use case is approved for them]** |
| (c) Data categories | Account data (opaque user id, name, work email, roles); prompts, answers, uploaded documents and extracts; review decisions and reasons; Trail metadata (ids, timestamps, hashes); budget usage; screening metadata (counts, no raw values); operational logs without content |
| (d) Recipients | Internal: users (own data), admin (configuration only), privacy and legal roles, assigned reviewers, quality, IT security. External processors: **[Hosting provider]**; **[Model provider(s)]** for hosted routes; email provider **[ ]** if enabled (titles and links only); Normivo **[if it operates service]** |
| (e) Third-country transfers | None for the private route. Hosted route: **[provider, country, sub-processors]**; mechanism **[adequacy decision / SCCs / DPF certification]**; TIA **[ref]** (Art. 44 to 49) |
| (f) Retention | Ordinary chats 90 days default (users may shorten; admin bounds **[min/max]**); controlled records per quality schedule **[Retention GxP]**; Trail at least as long as longest covered record, ordinary-event metadata **[2 years]**; agent outputs 90 days (ordinary) or as controlled; telemetry/search logs 30 days; backups 30 days; legal hold overrides |
| (g) Security measures | See `toms.md` (Art. 32). Summary: server-side authorisation, workspace isolation, append-only hash-chained Trail, separated DB privileges, reauth for approvals, Keychain on Mac; planned: per-conversation encryption, local PII screening, privacy/legal roles. Status per measure in `toms.md`. |
| DPIA | Required: **[yes]**, reference **[dpia-draft.md, version]** |
| Works agreement | **[Betriebsvereinbarung, date]** |
| Systems | Pin server **[version, host]**, PostgreSQL, artifact store, Mac and web clients |
| Automated decision-making | None with legal or similarly significant effect (Art. 22); schedules produce drafts and proposals only |
| Responsible internal owner | **[Department/person]** |
| Last review / next review | **[ ]** / **[ ]** |

Notes for the DPO: (1) keep this entry consistent with the DPIA and the works agreement; (2) update on any new model route, provider, data category, retention change or agent capability; (3) the Art. 30 record is to be provided to the supervisory authority on request.
