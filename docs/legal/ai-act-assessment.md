> **DRAFT — not legal advice — for review by counsel, DPO and works council**

# EU AI Act self-assessment template: Pin

[Regulation (EU) 2024/1689](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (AI Act). The Digital Omnibus package amended application dates in 2026. The concept document records secondary sources only; **all dates below are to be verified against the Official Journal (consolidated text) before use**. This is a template for the deployer to complete, with the maintainers' preliminary view.

## 1. Roles (Art. 3)

| Question | Preliminary view | To confirm |
|---|---|---|
| Is Pin an "AI system"? | Pin is a client and governance layer that invokes general-purpose models; it is part of an AI system when used with a model route | **[counsel]** |
| Pin maintainers (Normivo, open-source core) | **Provider** of the Pin system if it places it on the market under its own name; open-source exemptions (Art. 2(12)) have limits and do not apply to high-risk or Art. 50 cases | **[counsel]** |
| Model provider (hosted route, or the owner of the private model) | Provider of a GPAI model (Chapter V) | **[Model provider]** |
| **[Company]** | **Deployer** (Art. 3(4)). Becomes a **provider** if it puts its name on, substantially modifies, or changes the intended purpose of a system so that it becomes high-risk (Art. 25) | **[ ]** |
| Normivo operating hosting | Possibly provider and processor; clarify in contract | **[ ]** |

## 2. Prohibited practices (Art. 5)

Pin has no emotion recognition at work, no social scoring and no biometric categorisation. Check for each use case: **[ ] none applies** (note Art. 5(1)(f) bans emotion inference in the workplace).

## 3. High-risk screening (Art. 6, Annex III)

| Annex III area | Pin relevance | Pin control |
|---|---|---|
| Point 4: employment, workers management (recruitment, decisions on terms, task allocation based on behaviour, **monitoring and evaluating performance and behaviour**) | Would apply to any feature that scores or ranks staff or allocates tasks by personal traits | Pin **prohibits** employee scoring, staff rankings and productivity scoring (plan section 6, invariant 9); works agreement forbids evaluation; budgets not used for evaluation; aggregate cohort-only metrics |
| Point 1/2/3/5 (biometrics, infrastructure, education, essential services) | Not intended | Intended-use statement |
| Product safety law (Art. 6(1), Annex I), e.g. medical devices | Only if a Pin output is a safety component of a regulated product; classification is the customer's | Controlled use cases exclude critical quality, eligibility, treatment and batch-release decisions |
| Controlled GxP use cases (completeness, cited Q&A, draft preparation) | Not automatically high-risk | Human gate; documented intended use |

Preliminary conclusion (to be confirmed by counsel and re-run for each use case): general chat, drafting and document work is **probably not high-risk**; the position changes if any use case enters Annex III or Annex I. Record each use case: **[use case, Annex III check, conclusion, date]**. If high-risk is concluded, Art. 26 deployer duties apply (human oversight, logs kept at least six months where under the deployer's control, informing workers' representatives and affected workers before use at the workplace, Art. 26(7)).

## 4. Transparency (Art. 50)

| Provision | Applies when | Pin notes |
|---|---|---|
| Art. 50(1) | Provider of systems interacting directly with natural persons | Users know they are using an AI assistant: label in UI **[verify wording]** |
| Art. 50(2) | Providers of systems generating synthetic text, audio, image, video must mark outputs in machine-readable form | Maintainers and model provider to determine; relevance for text drafts **[counsel]** |
| Art. 50(4) | Deployers publishing AI-generated text to inform the public on matters of public interest | Not expected; check external publication workflows |
| Art. 50(3) | Emotion recognition or biometric categorisation | Not applicable |

Application date of Art. 50: 2 Aug 2026, with a grace period to 2 Dec 2026 for Art. 50(2) output marking by systems already on the market (checked 4 Oct 2026; see the [regulatory mapping](../qualification/regulatory-mapping.md)). Pin marks generated DOCX and Markdown drafts with run, model and configuration identity. Pin's disclosure that outputs are model-generated and not guaranteed true supports transparency but is not a statement of compliance.

## 5. AI literacy (Art. 4)

Providers and deployers must take measures to ensure a sufficient level of AI literacy of staff and others operating AI systems on their behalf, taking into account knowledge, context and persons affected. Deployer actions: training plan for users, reviewers and admins covering model limits, hallucination, confidentiality and screening, the routes (private vs hosted), GxP review duties; record attendance **[Training record]**. Date and exact wording after the Omnibus changes: **[verify against Official Journal]**; the original Art. 4 applied from 2 Feb 2025.

## 6. Other items

- GPAI model obligations (Chapter V) rest with the model provider; ask for their documentation.
- Art. 26(11) and Art. 86 only if high-risk.
- Works council involvement: notification and agreement (works agreement draft); Art. 26(7) if high-risk.
- GDPR remains fully applicable; see `dpia-draft.md`.

## 7. Timeline caveats (all to be verified against the Official Journal)

| Item | Date reported in project sources | Verification |
|---|---|---|
| Prohibitions and AI literacy | 2 Feb 2025 | **[verify]** |
| GPAI obligations | 2 Aug 2025 | **[verify]** |
| Art. 50 transparency | 2 Aug 2026; Art. 50(2) output marking by providers of systems already on the market before 2 Aug 2026: 2 Dec 2026 (new Art. 111(4)) | Checked 4 Oct 2026 against Regulation (EU) 2026/1744; see [regulatory mapping](../qualification/regulatory-mapping.md). Recheck the consolidated text before quoting to a customer |
| Annex III stand-alone high-risk | 2 Dec 2027 (Digital Omnibus, Regulation (EU) 2026/1744, adopted 8 Jul 2026, OJ 24 Jul 2026, in force 27 Jul 2026). Art. 4 reworded to "take measures to support the development of AI literacy"; still a provider and deployer duty | Checked 4 Oct 2026; see regulatory mapping |
| Annex I product-embedded high-risk | 2 Aug 2028 (Regulation (EU) 2026/1744) | Checked 4 Oct 2026; see regulatory mapping |

## 8. Sign-off

| Role | Name | Date |
|---|---|---|
| Deployer representative | **[ ]** | **[ ]** |
| DPO | **[ ]** | **[ ]** |
| Legal counsel | **[ ]** | **[ ]** |
| Works council (information) | **[ ]** | **[ ]** |
