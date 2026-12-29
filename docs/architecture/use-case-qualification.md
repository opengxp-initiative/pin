# Use-case qualification and model change control

Status: implemented (October 2026). Scope: the Annex 22 record on use cases, the frozen test-set runner,
second-person result review, change control for model revisions, and the use-case qualification pack.

## 1. Regulatory basis and its limits

EudraLex Volume 4 **Annex 22 (Artificial Intelligence)** is a **draft** (released for stakeholder consultation in
July 2025; its final status was not re-verified for this work). The draft covers static, deterministic AI/ML models
in critical GMP applications. It says generative AI and LLMs "should not be used in critical GMP applications" and,
where used in non-critical applications, need a human in the loop who is responsible for the output. Pin's
generative routes are therefore only qualifiable for **non-critical** use; approval refuses `gmpCriticality: critical`.

Pin borrows the draft's structure (intended use, acceptance criteria, independent test data, test execution,
explainability, confidence, operation/monitoring) as a sound template for controlled LLM use. A complete record is
not a claim of Annex 22 compliance: qualification still depends on the customer's procedures, risk assessment and
evidence (implementation plan, section 9).

## 2. The Annex 22 record on a use-case version

Each immutable `usecase-revision` may carry `annex22`, versioned with the existing propose / independent-approval
flow. A proposal may omit sections; a revision replaces each section it names and inherits the rest.

| Section | Content |
|---|---|
| `intendedUse` | task, permitted output, excluded decisions |
| `risk` | impact on patient safety, product quality and data integrity (`none`–`high`) with rationale |
| `gmpCriticality` | `non-critical` required at approval (generative model) |
| `testData` | frozen test-set ids of this use case and a provenance note on their independence from tuning and prompt development |
| `acceptanceCriteria` | per-metric thresholds: `case-pass-rate`, `required-phrase-rate`, `citation-rate`, `schema-valid-rate`, `match-rate` (≥ threshold) and `forbidden-phrase-violations` (≤ threshold) |
| `confidence`, `explainability` | notes; LLM routes give no calibrated confidence |
| `humanReview` | who reviews and what they check |
| `monitoring` | metrics, frequency, owner |
| `reassessment` | triggers (`model-change`, `config-change`, `drift-signal`, `near-zero-edit-rate`, `periodic`) and the periodic interval; `model-change`, `config-change` and `periodic` are mandatory |
| `configuration` | the **qualified configuration**: model routes, mode and preset |

**Approval of a controlled version refuses** (409) while any section is missing, criticality is `critical`,
mandatory triggers are absent, a referenced test set does not belong to the use case, a bound route has no approved
revision, or a bound route lacks reviewed passing results (section 4). Ordinary use cases are not gated.

**Binding of test sets and thresholds.** A test set is frozen against a use case (a test set must exist before a
version can reference it). The *version* binds the exact test sets (by id; test sets are immutable, so the id fixes the
digest) and the pass thresholds (acceptance criteria). Results bind the test-set digest and the criteria digest, so a
version that changes its criteria needs new results while one that only renames itself does not.

**Legacy versions.** Versions approved before this feature (the bootstrap `synthetic-documents` use case in every
workspace, and any earlier approvals) have no qualified configuration. They stay in force and are shown as "not
qualified"; change control does not gate them. To qualify one, propose a revision with the Annex 22 record.

## 3. Frozen test-set runner

`POST /api/v1/usecases/{id}/qualification/runs` runs every test set the chosen use-case version references against
one **exact model revision**, which may still be *proposed* (that is the point of re-running before approval) or the
current approved one. It needs a human session with `policy:write` or `gates:decide`, a reason and fresh
authentication (`qualification.run:{usecaseId}:{revisionId}`).

Each case goes through the same controls as a run: workspace policy (route listed, local-only, test-provider switch),
server-side privacy screening (profile `controlled`, entry `qualification`; a blocked case fails, it is never sent),
budget admission per attempt (`purpose: qualification`, all layers, the demo key's one-at-a-time rule), current
membership and credential before every model call, and Trail events (`qualification.started`, `model.attempt`,
`model.settled`, `qualification.result`, `qualification.completed|failed|interrupted`). Tools are the same broker tools
the qualified mode gets. When the instance running it stops or loses its lease, a running qualification is marked `interrupted`; it is never resumed.

**Config digest.** A result is bound to `configDigest` = SHA-256 over sorted-key JSON of the resolved Registry revision,
mode, preset, system-prompt digest, runtime parameters, tool names, engine and software version
(`qualification-config.ts`; the run manifest uses the same constants). Policy and the use-case version are excluded:
they do not change what the model receives, and criteria are bound by their own digest.

**Scoring.** Deterministic checks are frozen with each case: `exact`, `regex` (nested quantifiers refused),
`requiredPhrases`, `forbiddenPhrases`, `requiredCitations` (case- and whitespace-insensitive) and `jsonRequiredKeys`. A
case without checks is unscored and never counts as passed. Metrics are compared with the version's acceptance
criteria; an unmeasurable criterion fails. The result is an immutable `evaluation` record
(`evaluationType: qualification`, protected by the existing record trigger) with outputs, digests and per-criterion
verdicts. Results are excluded from the human-review aggregate.

**Runner choice.** Recorded per the owner's guidance (plan feedback, section 7):

| Option | Licence | Fit |
|---|---|---|
| In-repo TypeScript runner (chosen) | Apache-2.0 (Pin) | Calls models only through Pin's admission path, Registry revision, budget ledger and Trail; no new dependency; about 300 lines a reviewer can read |
| Inspect AI (UK AI Security Institute) | MIT | Python framework; would call providers directly or need a Pin provider shim, adding a Python runtime to qualify and a second path to the model |
| promptfoo | MIT | Node CLI with a large dependency tree; same bypass problem unless pointed at Pin's API, and its result store duplicates the Trail |

Neither tool is embedded. `GET /api/v1/usecases/{id}/qualification-export` exports each test set as an **Inspect AI
JSONL dataset** (`id`, `input`, `target`, `metadata`) and as **promptfoo tests** (`vars.input` with `equals`, `regex`,
`icontains`, `not-icontains`, `is-json` assertions), plus results as JSONL, so QA can re-score externally. The export is
recorded in the Trail. Phrase matching in Pin also normalises whitespace, so external scores can differ marginally.

## 4. Second-person review and change control

`POST /api/v1/qualification-results/{id}/review` records meaning "results reviewed", a reason and the fresh-auth method
(`qualification.review:{resultId}`). The reviewer needs decision authority and must differ from the person who ran the
tests and from the proposer of the tested model revision. Only a passing result with such a review counts.

A use-case version or route revision is **qualified** when every referenced test set has a reviewed passing result for
the same use case, test-set digest, criteria digest and config digest (which includes the revision). Enforced at:

1. **Use-case approval**: each bound route's current approved revision must be qualified.
2. **Model revision approval** (`POST /models/{route}/decision`, approve): every *approved* controlled use case bound
   to the route must be qualified on the candidate revision; the review must also come from someone other than the
   revision's proposer. Refusal: "Model revision test v2 is awaiting test results for: Name v2 › Set (second-person
   review)…".
3. **Controlled dispatch**: run creation, `POST /runs/{id}/infer` and the engine dispatch re-check route, mode, preset
   and qualification of the run's frozen revision, so a record that bypassed creation, or a software change of prompts or
   parameters, cannot dispatch.

`GET /api/v1/models/change-control` lists, per proposed or current revision, the bound use cases and what is awaited;
the Registry screen shows "Awaiting test results for: …".

**Waiver.** `POST /api/v1/usecases/{id}/qualification/waivers` (`qualification-waiver.ts`). A person holding the **QA
duty** (`qa`, assigned by an administrator, never to an administrator) may record that one test set does not need a
reviewed passing result for one exact use-case version, model revision and configuration. Body: use-case version, model
revision id, test-set id, a reason of at least 10 characters and fresh authentication
(`qualification.waive:{usecaseId}:{revisionId}:{testsetId}`). Refused (403) when the person ran any qualification of that
test set and configuration, proposed the model revision or proposed the use-case version; refused (409) when a waiver for
the same test-set digest, criteria digest and configuration exists. The result is a protected `evaluation` record
(`evaluationType: qualification-waiver`, with the results that existed at the time) and the Trail event
`qualification.waived`. Change control (`awaiting`) treats a matching waiver like a reviewed passing result at all three
enforcement points, except that the proposer of a proposed revision is excluded here too. A waiver is not a test result:
the Qualification view names the cell "waived by", shows a warning-coloured list of waivers first, and the pack lists
them before the Annex 22 record in both the HTML and the PDF. It binds the test-set digest, criteria digest and
configuration digest, so a changed test set, threshold or configuration needs a new one. There is no revoke: a waiver is
superseded by a reviewed passing result; the independence checks are made when it is recorded, not re-run later.

## 5. Reassessment triggers

The qualification view reports, for the approved version: `periodic` (due date from approval plus interval; open when
past), `model-change` (a proposed revision of a bound route, with whether reviewed results exist), `config-change` (the
current revision lacks qualification for today's configuration digest, so controlled runs are blocked), and
`drift-signal` / `near-zero-edit-rate` as **manual**: Pin does not detect them automatically yet.

## 6. Use-case qualification pack

`GET /api/v1/usecases/{id}/qualification-pack` (scope `evidence:read`) returns `{ manifest, manifestDigest, html,
pdfBase64 }`. The manifest holds version history with decisions, Annex 22 records, every revision of the bound routes
with provenance, frozen test sets, results, reviews, runs, reassessment triggers, Trail references (seq, type, actor,
time, hash) and the checkpoint. Following the run-evidence approach, the export holds the append lock, the manifest
digest (SHA-256 over the RFC 8785 canonical JSON of the manifest, which declares `digestScheme: jcs-sha256`) is
recorded in the Trail (`qualification.pack-exported`), and `POST /api/v1/qualification-packs/verify`
recomputes the digest, re-renders the HTML and PDF, recomputes the Trail references up to the checkpoint against the
retained Trail, and checks for the retained export. Verification is workspace-scoped.

The HTML (`qualification-pack-html.ts`) and PDF (`qualification-pack-pdf.ts`) are rendered deterministically from the
manifest. The PDF is drawn with pdfkit (MIT, pure JavaScript, no browser), like the other PDF records. Creation and modification
dates and the file ID come from the manifest, so the same manifest gives the same bytes and verification can re-render
it. Built-in PDF fonts encode WinAnsi only, so other characters print as "?". Neither page is a signed record; signature
manifestation for evidence is a separate module.

## 7. Limits and deferred work

- Reviewer-scored rubrics inside the runner are not built; cases need deterministic checks. Human per-run evaluation
  (`POST /evaluations`) remains.
- Agent-preset runs cannot use a qualified use case (the qualified configuration names a fixed preset).
- Cancelling a qualification run is not supported; it ends or is interrupted by a restart.
- Drift and edit-rate signals are not computed; the monitoring plan covers them manually.
- Qualification results bind the software version string, so an upgrade that changes prompts or parameters requires
  re-qualification before controlled runs continue. That is deliberate.
