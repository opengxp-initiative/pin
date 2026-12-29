# Review a training record

[Watch the Pin demo](https://www.opengxp.net/pin/#demo) · [Transcript](#transcript) · [Run it locally](#reproduce-the-run)

This walkthrough presents selected results from a synthetic run. Commands in the video are abbreviated. Generated identifiers and digests can vary.

## Reproduce the run

From the Pin root, use Node.js 26, the pinned Rust toolchain and a local development Docker daemon. On a fresh Mac checkout, the database helper creates or starts the dedicated development database and applies migrations. The demo uses a separate temporary database on that server.

```sh
npm ci
sh deploy/local-dev-db.sh
npm run demo
```

With a prepared test server, set `PIN_TEST_ENV_FILE` and `PIN_TEST_DB_PORT` as described in [development](../../README.md#verify-changes). The service uses a synthetic model route. The demo removes its temporary workspace and leaves the development database running.

## Transcript

### 00:00 · Open a disposable workspace

Follow one document through a controlled review in Pin.

- Workspace — Local PostgreSQL — READY
- Route — Synthetic test service — LOCAL
- Paid calls — 0 — OFFLINE

### 00:07 · Approve the use case

The test service can now check documents for this specific use.

- Use case — 4b991980-b… — CREATED
- Frozen test set — Required checks — PASSED
- Separate reviewer — Use case approval — APPROVED

### 00:14 · Spot the missing section

Pin stages a draft review. The original source stays intact.

- Source — SHA-256 81c3694966… — RETAINED
- Checklist — 4 of 5 sections present — INCOMPLETE
- Missing — References — REVIEW

### 00:21 · Approve only the reviewed bytes

A separate reviewer approves the exact draft shown for review.

- Submitter — Self-approval — REFUSED
- Changed draft — Mismatched digest — REFUSED
- Reviewer — SHA-256 4a9d7fc113… — APPROVED

### 00:28 · Check the Trail

The checkpoint connects the retained source, review and decision.

- Event 20 — source.retained — RECORDED
- Event 22 — document.completeness — RECORDED
- Event 23 — gate.approved — RECORDED

### 00:35 · Challenge the exported evidence

The verifier caught a change to the source after export.

- Original — 2 artifacts at checkpoint 23 — VERIFIED
- Edited copy — Changed source bytes — REJECTED
- Cleanup — Disposable workspace — REMOVED
