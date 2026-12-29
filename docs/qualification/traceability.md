# Traceability matrix and release test summary

**Status:** built 4 October 2026. The matrix is generated from the code on every CI run; this page explains how, and how to read it. It supports a customer's validation; it is not a compliance statement (see the [regulatory mapping](regulatory-mapping.md)).

## Parts

| Part | Where | What it holds |
|---|---|---|
| Requirements registry | [`requirements.json`](requirements.json) | Stable IDs, statement, regulation clauses (shorthand of the regulatory mapping, section 2), risk class and its rationale; optional Rust tests, manual verification and known gap |
| Test tags | a `// @req ID [ID ...]` comment directly above each `test(`; a `/// @req ID [ID ...]` doc comment above each `#[test]` in `crates/` | Which requirements a test provides evidence for |
| Generator | `scripts/traceability.ts` (`npm run traceability`) | Joins registry, tags and the node JUnit report, plus one `cargo test` output per Rust crate group |
| Outputs | CI artifact `traceability` | `traceability.html` (print-ready matrix), `traceability.json`, `test-summary.md` (per-release summary, also shown on the CI run page) |

The registry is JSON so no YAML parser is needed. IDs are never renumbered or reused; a retired requirement keeps its ID with a note.

## Requirement IDs

- `INV-01` to `INV-16`: the numbered invariants of `implementation-plan.md` §3.
- `M0-1` to `M5-6`: one per acceptance bullet of the milestones in §8, in table order.
- `FR-01` to `FR-37`: feature requirements added since the plan (identity lifecycle, Trail anchoring, audit review, signatures, watermarks, Annex 22 qualification, change control, retention, PII screening, budgets, schedules, KEK rotation, OCR, canonical digests, reproducible Rust releases, the anchor witness, the egress gateway, and the supporting features every test needs a home for). Later additions continue the series.

## Risk classes (GAMP 5 second edition, FDA CSA)

| Class | Meaning | Assurance |
|---|---|---|
| high | Direct impact on record integrity, authority (who may read, decide or act) or patient-relevant output | Scripted, repeatable automated tests with retained results. At least one test is mandatory. |
| medium | Supports a high-risk control, protects personal data or operations, or a failure is detectable before it affects a GxP record | Unscripted or limited scripted testing |
| low | No GxP or record impact (presentation, convenience) | Ad hoc testing |

The class is the supplier's proposal. The regulated user confirms or changes it in its own risk assessment for its intended use.

## The tag check

`npm run traceability:check` (and the test `tests/traceability.test.ts`, so the normal suite fails too) refuses:

- a test with no `@req` tag;
- a tag that is not in the registry;
- a high-risk requirement with no test. A Rust test in the desktop crate counts when the registry names it in `rust` and the function exists (`#[test] fn name`); the check reads the Rust sources to confirm;
- in the tag-checked Rust crates (`crates/`: pin-chain, pin-witness), a `#[test]` without a `/// @req` tag, with an unknown ID, or with a name used twice in the group (cargo results are joined by name). Tagged Rust tests count for high-risk coverage.

The Node scan reads `test` calls from TypeScript syntax in `tests/*.test.ts` and `packages/*/tests/*.test.ts`. The example package runs without contributing evidence. A placeholder without a callback, a skip, a todo or a conditional skip cannot by itself satisfy high-risk coverage. Runtime skips inside a callback are visible only in the execution report.

Rust crate groups live in `scripts/traceability/rust.ts`. The desktop crate uses the registry rule. The witness group covers pin-chain and pin-witness, and the gateway group covers pin-gateway. Both use the tag rule and skip `target/` and `fuzz/`.

Tag what a test actually demonstrates. Do not add a test only to satisfy the check; a requirement without real evidence keeps its `gap` note instead.

## Reading the matrix

Each requirement gets a verdict:

| Verdict | Meaning |
|---|---|
| pass | At least one linked test ran and none failed |
| fail | A linked test failed (a test file that failed to load fails all its tests) |
| not-run | Linked tests exist but none ran in this report (for example ignored real-service Rust tests) |
| manual | No automated test; verified by the manual procedure named in the registry |
| untested | Neither tests nor a manual procedure |

"Reported results without a tagged source test" lists results the generator could not map, for example a test added on a branch before it was tagged.

A test may carry several tags. A passing test shows the control behaved as tested on the synthetic fixtures; whether that is sufficient evidence for a clause is the customer's judgement.

## Coverage limits

- **M2-2 (high), unsupported or uncited claims flagged:** partial. Draft review identifies sentences missing a citation and references that do not match a retained source revision (`tests/citation-review.test.ts`). Use-case qualification scores missing required citations and OCR text carries a caution. A human must still determine whether the cited source supports the claim.
- **M3-1, M3-2, M3-3, M4-2:** verified (partly or wholly) by Rust tests in the desktop job; their results appear when the `cargo test` output is supplied (CI does this). The `real_service_*` Rust tests are ignored in CI and run by `scripts/acceptance-service.ts`.
- **FR-36:** verified by the tagged Rust tests of the `witness` job and by `tests/anchor-witness.test.ts`, which runs the real witness binary.
- **M0-5, M1-6, M3-4, M3-5, M5-6:** manual verification only, as named in the registry.

## Running it

In CI (`.github/workflows/ci.yml`): the `verify` job runs the tag check and the suite with JUnit and TAP reporters and records `environment.json` (commit, ref, run, Node, npm, Postgres image, lockfile digest, date); the `desktop` and `witness` jobs keep their `cargo test` output; the `traceability` job joins them and uploads the `traceability` artifact. The matrix has one Rust column and one Rust total per crate group, so desktop and witness results stay apart. It runs even when tests fail, so the matrix shows what failed.

Locally, with the test database of the runbook:

```sh
npm run traceability -- --run --out traceability          # runs the suite with the JUnit reporter, then generates
npm run traceability -- --junit test-report/junit.xml \
  --environment test-report/environment.json --cargo desktop=cargo-test.txt --cargo witness=cargo-witness.txt \
  --out traceability
```

Without `--environment` the generator records the local commit, whether the tree is dirty, Node, platform and the lockfile digest.

The Node TAP reporter omits the file of a passing test, so the generator reads JUnit. With `--run`, a failing suite still produces a report and the command exits unsuccessfully.

## Per-release summary

For a release, keep the `traceability` artifact of the tagged commit's CI run with the release record: `test-summary.md` gives commit, environment, totals, per-risk verdicts, failed or not-run tests and the known gaps; `traceability.html` prints as the matrix. The signed-release workflow (`.github/workflows/release.yml`) does not yet attach it automatically.
