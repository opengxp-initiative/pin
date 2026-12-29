# Pin and draft EU GMP Annex 22 (Artificial Intelligence)

**Status:** prepared 4 October 2026; sources accessed that day. Annex 22 is a **draft**. This note explains how Pin's use cases are positioned against the draft and which per-use-case records Pin is meant to hold. It is not legal advice and not a compliance claim. Whether a given use is critical, and whether Annex 22 applies, is the regulated user's decision, made with its quality unit.

Related: [regulatory mapping](regulatory-mapping.md), [supplier assessment](supplier-assessment.md), [AI Act template](../legal/ai-act-assessment.md).

## 1. Status of the draft

- Published for public consultation by the European Commission and PIC/S on 7 Jul 2025, together with the revised Chapter 4 and Annex 11; consultation closed 7 Oct 2025 ([EC consultation page](https://health.ec.europa.eu/consultations/stakeholders-consultation-eudralex-volume-4-good-manufacturing-practice-guidelines-chapter-4-annex_en); [draft text](https://picscheme.org/docview/9715)).
- No final text has been adopted as of 4 Oct 2026, and no effective date exists. EudraLex Volume 4 lists no Annex 22 ([EudraLex Volume 4](https://health.ec.europa.eu/medicinal-products/eudralex/eudralex-volume-4_en)).
- EMA held a multistakeholder expert workshop on Annex 22 on 30 Jun and 1 Jul 2026. Its report (EMA/156789/2026, published 2 Oct 2026) says the consultation comments supported allowing generative AI and LLMs, and that the drafting group is discussing a scope that would allow dynamic, adaptive, probabilistic and generative models when they comply and are backed by a fully documented, risk-based control strategy, with guardrails and human oversight still under discussion. It gives no publication date ([workshop page](https://www.ema.europa.eu/en/events/good-manufacturing-practice-multistakeholder-workshop-expert-contributions-artificial-intelligence-guidance-development-annex-22); [report](https://www.ema.europa.eu/en/documents/report/report-multistakeholder-workshop-expert-contributions-artificial-intelligence-guidance-development-annex-22_en.pdf)).
- **Consequence:** the exclusions in section 2 reflect the consultation draft. The final text may be broader. Revisit this note when the final Annex 22 is published.

## 2. What the consultation draft says about scope

Section 1 of the draft:

- It applies to AI models used in **critical** GMP applications, meaning those with a direct impact on patient safety, product quality or data integrity, such as models that predict or classify data. It is additional guidance to Annex 11.
- It covers **static** models (they do not change during use) with **deterministic** output.
- **Dynamic** (continuously learning) models, **probabilistic** models and **generative AI and LLMs** are outside its scope and "should not be used in critical GMP applications".
- In **non-critical** applications such models may be used when **qualified and trained personnel** are responsible for confirming that each output is suitable for its intended use (human in the loop). The annex's principles may be considered where applicable.

## 3. Pin's positioning

Every model route Pin supports today is a generative LLM (probabilistic, and for hosted or aliased routes not pinnable to fixed weights). Under the consultation draft, a Pin use case is therefore acceptable only as a **non-critical application with a qualified human in the loop**. Pin is built for that position:

- **Drafts and proposals, not decisions.** Controlled runs produce drafts and proposals. A different, eligible reviewer approves the exact content digest and destination with fresh authentication before anything is written or sent (`apps/server/src/proposals.ts`; [regulatory mapping](regulatory-mapping.md) row 4). Governed schedules may only produce drafts and proposals (`docs/architecture/agent-schedules.md`).
- **Retained basis.** Citations resolve to retained source revisions by digest. Evidence states that "citations resolve snapshots; they do not prove claims" (`apps/server/src/evidence.ts`).
- **Frozen configuration.** Each run retains its model route, prompts, tools, policy and use-case version under a configuration digest; continuation and dispatch refuse a changed configuration ([regulatory mapping](regulatory-mapping.md) rows 2 and 3).
- **A human button is not enough.** The plan states that a human approval button alone does not make a use case non-critical (`implementation-plan.md` §1). Criticality comes from what the output is used for, not from the review step.

### Use cases consistent with the draft (non-critical, human in the loop)

The customer still classifies each one. Examples:

| Use case | Why it can be non-critical | Condition |
|---|---|---|
| Document completeness check (the seeded synthetic use case) | The bundled check is a deterministic keyword presence check, not model output (`apps/server/src/documents.ts` `completeness`); it flags missing sections for an author. | Presence does not establish adequacy; a qualified person reviews the document itself. |
| Cited Q&A over approved SOPs and guidance | Supports a person who reads the cited source before acting. | The answer does not replace the controlled document; the reader checks the citation. |
| Draft preparation (SOP revisions, deviation narratives, training material, summaries) | The output is a draft that a qualified author edits and that goes through the customer's normal document approval. | The draft enters the controlled document system only through its own review and approval. |
| Application assistance (typed lookups, proposed fixture writes) | Each write is a proposal approved by a second person against the exact content. | No write affects GMP data without that approval. |

### Use cases excluded under the draft (critical)

Pin must not be configured for these while Annex 22 excludes generative models from critical applications:

- Batch certification or release, or any input the Qualified Person relies on without independent verification.
- Final classification or impact assessment of deviations, OOS or OOT results, complaints or CAPA effectiveness.
- Predicting or classifying product quality attributes, process parameters or test results.
- Patient eligibility, treatment or pharmacovigilance causality decisions.
- Generating or labelling test data used to qualify another AI model (draft 5.6 advises against generative AI for this).
- Any automated GMP data entry or change without an approved human decision on the exact content.

`implementation-plan.md` §1 already excludes critical quality, patient eligibility, treatment and batch-release decisions.

## 4. Per-use-case qualification record: Annex 22 expectations mapped to Pin

Today a use-case revision holds `name`, `classification` (`controlled-assistance` or `ordinary`), `rationale`, `reviewers` and `retentionDays`, with propose and independent approval, fresh authentication and immutable revisions (`apps/server/src/usecases.ts`). Test sets and evaluation records exist separately (`apps/server/src/governance.ts`). Parallel work is adding the Annex 22 fields to the use-case record. The **Target** column describes the intended record, not the implementation; check the merged code and the acceptance record before relying on it.

| Annex 22 draft expectation | Draft section | Pin today | Target on the use-case record |
|---|---|---|---|
| Intended use: detailed description, input sample space with common and rare variations, limitations, bias; approved by a subject-matter expert before acceptance testing | 3.1, 3.2 | `name` and free-text `rationale`; approval by a person other than the proposer | Structured intended use: purpose, users, input types and their variations, known limitations, explicit exclusions; criticality statement (`non-critical` required while a generative route is used); named subject-matter approver |
| Quality risk management | 2.3 | Not recorded | Risk assessment: hazards from wrong, missing or fabricated output, severity, detectability by the reviewer, mitigations, residual risk, reference to the customer's QRM document |
| Personnel and roles | 2.1 | Reviewers listed; eligibility checked at dispatch (active, same workspace, `gates:decide`, not the requester) | Roles for process owner, subject-matter expert, QA approver and reviewers, with required qualification or training reference |
| Human in the loop: operator responsibility defined and operator performance monitored | 3.3, 10.5 | Every controlled output reviewed by an assigned second person with reason and fresh authentication; evaluation outcomes recorded per case | HITL definition: what the reviewer must check, whether every output is reviewed (default yes for generative routes), how reviewer performance is monitored (aggregate only, never individual scoring; see `implementation-plan.md` §6) |
| Test metrics and acceptance criteria, approved before testing | 4.1, 4.2 | Test cases have `expected` and `rubric`; outcomes are pass, fail or needs-review; no threshold | Acceptance criteria: metric (for example pass rate on the rubric, citation correctness), threshold, optional per-subgroup thresholds, approved before the first evaluation |
| No decrease against the process being replaced | 4.3 | Not recorded | Baseline description of the current manual process and the comparison method |
| Test data: representative, sufficient, verified labels, documented pre-processing and exclusions | 5.1–5.6 | Frozen test set of 1–30 cases with digest and `testset.frozen` Trail event; synthetic data only in the demo | Link to approved test sets with coverage rationale (subgroups), label verification by a named person, statement that labels were not produced by generative AI |
| Test data independence, access control, audit trail of use | 6.1–6.5 | Test sets are workspace-scoped and immutable; creation recorded in the Trail; each evaluation records the test set digest | Independence statement (not used to build prompts or instructions); record of each test run against the set |
| Test execution, approved plan, deviations, retained documentation | 7.1–7.4 | Evaluation records bind run, configuration digest, test set digest and output digest; human reviewed with fresh authentication; no automated runner | Test plan reference; aggregate results per configuration digest and model revision; deviations recorded; results retained with the use-case version |
| Explainability (feature attribution) | 8.1–8.2 | Not applicable to LLMs in the draft's sense; citations to retained sources show the material the model was given, not why it produced the text | Explainability note: what the reviewer can verify (citations, source snapshot) and what cannot be explained |
| Confidence score and threshold, "undecided" flag | 9.1–9.2 | None; Pin does not compute calibrated confidence for LLM output | Confidence note: state that no calibrated confidence exists and that every output therefore goes to human review |
| Change control, configuration control | 10.1, 10.2 | Use-case, model-route, agent and schedule revisions are immutable and independently approved; runs carry the configuration digest | Reassessment rule: a new model revision, preset or prompt change, tool change or policy change cannot be used for this use case until the frozen test sets have been re-run against it and meet the acceptance criteria (tie Registry approval to the use case) |
| Performance monitoring, input drift | 10.3, 10.4 | Aggregate evaluation counts, suppressed below a cohort of three reviewers (`/api/v1/evaluations/aggregate`) | Monitoring plan: signals (evaluation pass rate, reviewer rejection rate, near-zero edit rates as a trigger for reassessment, not as a judgement on a person), frequency, owner, thresholds |
| Reassessment triggers | 10.1, 10.3 | Not recorded | Triggers: model or configuration change, monitoring threshold breached, change in input documents or process, periodic interval, incident |

## 5. What the customer still owns

Classification of each use case as critical or non-critical; the risk assessment and its approval; reviewer qualification and training; the test plan and acceptance criteria; periodic review; and the decision to stop using a use case. Pin records these decisions and binds runs to the approved version; it does not make them.
