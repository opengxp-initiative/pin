# Dependency and CI review — 23 October 2026

Scope: the private Pin repository and deployment on the private test host, using synthetic fixtures. GitHub `main` was fast-forwarded from `9563350` to `9cf6468` before changes. No remote Git push or public release was performed.

## Findings and fixes

| Component | Before → after | Reason |
| --- | --- | --- |
| Node containers | 24.21.0 deployed → 24.22.1 | Pulled upstream commit `9cf6468`, which pins the patched release and its digest in both Node images. The [21 October Node security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases) addresses DNS/TLS validation, Brotli memory corruption and other issues. |
| Fastify | 5.12.5 → 5.12.7 | [Header-name schema validation bypass](https://github.com/advisories/GHSA-389g-gv7q-r4x8), patched in 5.12.6. |
| Vite | 7.3.6 → 7.3.7 | Five audit advisories covering editor command injection, Windows path handling, cross-origin middleware and file access. Includes [GHSA-587h-7wmj-h5pm](https://github.com/advisories/GHSA-587h-7wmj-h5pm). Build/development dependency; production serves compiled assets. |
| ip-address | 10.7.3 → 10.7.4 | [Quadratic IPv6 zone parsing](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5), shared by Fastify rate limiting and MCP dependencies. |
| qs | 6.15.1/6.16.0 → 6.16.1 | Three denial-of-service advisories: [comma array serialization](https://github.com/advisories/GHSA-q8mj-m7cp-5q26), [array-limit bypass](https://github.com/advisories/GHSA-x5fp-wj9c-mxmx), [attacker-controlled isBuffer](https://github.com/advisories/GHSA-4mjr-xmp4-gh2g). Compatible audit repair selects typed-rest-client 2.3.0 instead of 2.3.1, whose exact qs 6.15.1 dependency prevents the fix. |
| rustls | 0.23.45 → 0.23.46 | RUSTSEC-2026-0346 through 0349: session debug secrets, rejected ECH buffered data, Brotli allocation and cached key-exchange downgrade. |
| rustls-webpki | 0.103.15 → 0.103.16 | [RUSTSEC-2026-0382](https://rustsec.org/advisories/RUSTSEC-2026-0382.html): reject distrusted emSign intermediates. |
| webpki-roots | 1.0.9 → 1.0.10 | [RUSTSEC-2026-0381](https://rustsec.org/advisories/RUSTSEC-2026-0381.html): remove the affected root. |
| PostgreSQL | 17.6 → digest-pinned 17.11-alpine3.24 | Catch up within major 17 to [published security fixes](https://www.postgresql.org/support/security/). Retain the volume, musl locale and compiled pgaudit 17.1 extension. |
| Database privilege helper | bundled gosu → Alpine su-exec | Trivy found 26 HIGH/CRITICAL Go-runtime advisories in gosu. The pinned entrypoint uses only its user-switch operation, now handled by Alpine's native helper. Fresh initialization and the full database suite exercise the replacement. |
| Browser container | remove npm/corepack after build | Their bundled dependency copies produced scanner findings. The browser server needs only Node and playwright-core at runtime. |

The Pi SDK remains exactly 1.0.0 with its existing reviewed brace-expansion 5.0.12 shrinkwrap patch. No model, tool authority or provider configuration changed.

## GitHub CI

The [23 October CI run](https://github.com/opengxp-initiative/pin/actions/runs/39934756394) has no executed steps. The dependency-scan, verify, desktop and other check annotations say:

> The job was not started because recent account payments have failed or your spending limit needs to be increased.

The [23 October mutation run](https://github.com/opengxp-initiative/pin/actions/runs/39918177075) and [19 October Scorecard run](https://github.com/opengxp-initiative/pin/actions/runs/39233383459) have the same annotation. These are account-side failures; retrying unchanged jobs cannot fix them. The account owner must resolve GitHub Billing & plans. No billing settings were changed.

Dependabot's API reports that alerts are disabled for this repository. Fresh npm and RustSec audits provide the dependency results here; disabled alerts do not establish a clean tree.

CI now audits the entire npm tree, including build dependencies, and pins patched Node releases (24.22.1 for main/mutation; 22.23.4 for the existing Windows Node 22 line). CI and mutation use the same PostgreSQL base digest as deployment.

## Verification

- Clean `npm ci` followed by `npm audit`: zero vulnerabilities. Audit after postinstall, which applies the reviewed Pi shrinkwrap patch.
- `cargo audit`: zero vulnerability findings; five upstream warnings remain below.
- Root/web typechecks, formatting, requirement tags, generated SDK and data dictionary checks, web production build and server bundle passed under Node 24.22.1.
- Full service/runtime/SDK/privacy suite: 626 passed, one skipped, zero failed on both the existing PostgreSQL 17.6 database and a disposable instance of the final PostgreSQL 17.11/pgaudit image.
- The first 17.11 run exposed an existing nondeterministic test probe: a notifier tick was counted as an evidence endpoint's workspace event read. The test fixture now stops the notifier before measuring evidence reads; its assertions remain unchanged.
- Desktop `cargo test --locked`: 117 passed, 12 ignored. App Sandbox checks: 14 passed.
- Mac `.app` and DMG rebuilt; `codesign --verify --deep --strict` passed. Ad-hoc signed only, no notarization. Release build required `CARGO_PROFILE_RELEASE_STRIP=none` to avoid a procedural-macro loading failure with the installed compiler.
- Spectral: zero errors, 398 existing warnings (mostly descriptions/tags); the OpenAPI contract was unchanged.
- Trivy 0.76.1, refreshed vulnerability database, actual private-host server/browser/database images: zero fixable HIGH/CRITICAL findings in each. This is the configured CI severity gate, not a claim that every severity or browser-engine vulnerability is absent.
- Deployment shell syntax, workflow/Compose YAML parsing and `git diff --check` passed. Deployment now stops at failed remote steps and waits for healthy containers.

## Deployment result

The private deployment was rebuilt and restarted successfully in `/opt/pin-private` on the private test host. App, browser and database containers are healthy. App and browser report Node 24.22.1; PostgreSQL reports 17.11, with `shared_preload_libraries=pgaudit`, extension 17.1 and all 21 migrations present. No migrations were pending. Existing database, artifact and anchor volumes and server-side keys were preserved.

The documented backup and independent Trail checkpoint were retained under `var/backups` with stamp `20261023T095852Z` before the upgrade. Prior app/browser images and the old database image remain on the private host for rollback.

The web/API is available at `http://localhost:3300` through `ssh -N -L 3300:127.0.0.1:3300 "$PIN_SSH_TARGET"`; VPS bindings remain loopback-only. The health endpoint returns `status: ok`. Runtime sign-in, `/me`, model Registry and budget reads passed; an unauthenticated Registry read returned 401. Signed Trail verification returned `valid: true`. The sign-in screen rendered in the Codex in-app browser. No model inference was used. After deployment the ledger still had zero reservations and zero settled spend.

Deployed image IDs, scanned before activation:

| Image | ID |
| --- | --- |
| app | `sha256:741309c7454606f8055c85b758f4433888dd692ade4d0eb07ae23d20c3316249` |
| browser | `sha256:e82a2d992f13c57078a3086831f9c2389432f220bba8e9bd251a8e6ca4f0c997` |
| database | `sha256:7268580a7de900586ed61909f93b16c3334d8d003c582a397dd4f38aa8535abc` |

The deployed source lockfile matches the local lockfile: SHA-256 `e9e09c91aa3b52bf9e86b8f4bdeb16dfdc6d6b4c8d34ece616a5f1bde3d1c2b3`. Raw scanner reports are retained locally under ignored `var/security/2026-10-23/`; they are not part of the source release.

## Remaining limits

RustSec still warns about unmaintained proc-macro-error, zbus_names, zvariant and zvariant_derive, and glib 0.18.5 iterator unsoundness. These are upstream transitive dependencies; the GTK/D-Bus warnings concern the Linux dependency graph, while this update builds and tests macOS. No advisory ignore was added. A framework dependency migration needs separate compatibility work.

The owner's subsequent follow-up authorized the Git push and enabled Dependabot alerts. The [Rust warning assessment and enforced target controls](rust-upstream-warnings.md) now establish that all five are absent from shipped macOS/Windows graphs, gate that property in CI, and block the unfinished Linux desktop build. The upstream lockfile warnings remain visible.

Hosted GitHub checks cannot be certified green while billing blocks execution. Windows was not rebuilt or tested on a Windows machine. The Mac bundle was built and signature-verified; a full interactive native workflow was not repeated.

No paid inference was requested. The deployment budget ledger before restart had zero reservations and zero settled spend; the global USD 5 allowance and admission controls remain unchanged. Credentials and keys stayed in existing restricted runtime storage.
