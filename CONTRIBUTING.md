# Contributing to Pin

For suspected vulnerabilities use [private reporting](SECURITY.md). For an ordinary bug include the revision, operating system, exact command, expected result and observed result. Reproduce with invented data and remove secrets, personal details and private paths from logs.

## What to test

For a UI change include a small synthetic example and the affected web or desktop view. Test both a permitted action and the same action without authority. Check that the server enforces the decision and that the Trail records it without leaking content.

Use the [development runbook](docs/development/runbook.md) to understand the stack before running integration tests. Use only a disposable database and synthetic credentials. Remote operations require an explicit PIN_SSH_TARGET. The shell check below runs stub commands locally and needs no server, credentials or paid model.

## Local checks

GitHub Actions is disabled for this preview. Maintainers run reviewed revisions on private CI. Include your local test results with your pull request.

Use Node.js 26 (CI pins 26.13.1) and the committed lockfile. Run from the repository root.

```sh
set -e
npm ci --include=optional --ignore-scripts
npm run postinstall
npm run check && npm run traceability:check
sh scripts/check-deploy-target.sh
```

Open a focused pull request with the reason for the change, how to reproduce it and which checks passed, failed or were skipped. Include any new dependency and its licence. A passing example alone does not establish suitability for a regulated workflow.
