# Supply chain: CI, SBOMs, scanning, signing, reproducible Rust builds

Pin is a public source preview. Maintainers run checks on reviewed revisions in private CI. GitHub Actions is disabled. The workflows in [`.github/workflows/`](../../.github/workflows/) describe the jobs available if enabled. A workflow definition alone provides no evidence of a passing run or a signed release.

Every action is pinned by commit SHA with the tag in a trailing comment;
Renovate (`renovate.json`) proposes SHA bumps.

## CI stages (`ci.yml`)

| Job               | What it does                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify`          | `npm ci`, root and web typecheck, Prettier check, SDK `--check`, web build, server bundle, full test suite against a digest-pinned `postgres:17.11-alpine3.24` service container (same base as compose) |
| `desktop`         | `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test --locked` for the Tauri crate on `macos-15`                                                      |
| `rust-<crate>`    | `rust-crate.yml` for each member of the `crates/` workspace (`pin-chain`, `pin-witness`, `pin-gateway`): fmt, clippy, tests, `cargo deny check`; for a binary also the release build on two runners, digest comparison and SBOM ([Rust](#rust)) |
| `rust-licences`   | Licence canary (banned licences must be rejected) and the desktop crate's `cargo deny` licence, ban and source check                                           |
| `dependency-scan` | `npm audit --audit-level=high` (runtime and build dependencies), `npm run audit:desktop` (full RustSec audit plus shipped-target exposure gate), CycloneDX SBOMs for npm and cargo |
| `image`           | `docker build -f deploy/Dockerfile`, `deploy/Dockerfile.witness` and `deploy/Dockerfile.gateway`, Trivy scan of the server image (fails on fixable HIGH/CRITICAL), CycloneDX image SBOM |
| `gateway-network` | `deploy/egress-check.sh`: the app's networks cannot reach model hosts, the gateway's can (FR-37) |
| `api-contract`    | Spectral lint of `docs/api/openapi.json` (errors fail), oasdiff breaking-change check against the merge base (`fail-on: ERR`)                                    |

`scorecard.yml` runs OpenSSF Scorecard weekly and keeps the SARIF as an artifact; it publishes nothing.
`desktop-reproducibility.yml` (manual) builds the desktop executable on two macOS runners and compares digests.

Tool set chosen: CycloneDX npm and cargo tools plus Trivy rather than Syft/Grype. CycloneDX is the format suppliers
ask for, the npm and cargo generators read the lockfiles (exact, no image guessing), and Trivy produces both the vulnerability report and a CycloneDX image SBOM from one tool, so there are
three SBOMs in one format and one scanner to learn.

The test database password in CI is a fixed throwaway value for a service container that exists for one run; the app and bootstrap passwords are generated per run. No real secret is
used. The harness reads them from `PIN_TEST_ENV_FILE` (`$RUNNER_TEMP/test.env`).

### Artifacts

- `test-report`: `junit.xml`, `results.tap`, `environment.json` (commit, ref, run id, Node/npm versions, Postgres image, lockfile hash). The traceability matrix is built on `junit.xml` plus `environment.json`.
- `sbom`: `pin-npm.cdx.json` (production npm dependencies), `pin-desktop-cargo.cdx.json`, and one `<crate>-cargo.cdx.json` per member of the `crates/` workspace.
- `sbom/pin-desktop-audit.json`: complete RustSec results, including warnings for non-shipped platforms. The target gate fails on any warning reachable in the shipped macOS/Windows graphs; [Linux desktop is blocked pending upstream fixes](../security/rust-upstream-warnings.md).
- `sbom-image`: `pin-server-image.cdx.json` (everything in the server image, OS packages included).
- `cargo-test-<crate>`: `<crate>.cargo-test.txt`, the libtest output of each Rust crate; the `traceability` job passes each as `--cargo <crate>=<file>`, and the matrix shows one column per crate group.
- `rust-release-<crate>`: the verified release binaries per target with `.sha256`, both builders' `.build.json` records and a CycloneDX SBOM (`.cdx.json`).

## Rust boundary crates (`crates/`)

`crates/` is one Cargo workspace (`crates/Cargo.toml`, one `crates/Cargo.lock`), separate from the desktop crate: `pin-chain` (Trail chain, anchor and RFC 3161 verification, no I/O), `pin-witness` (the anchor witness daemon, [trail anchoring](../architecture/trail-anchoring.md#anchor-witness)) and `pin-gateway` (the egress gateway, [decision record](../architecture/egress-gateway-decision.md)). The general Rust rules are in [Rust](#rust); in addition:

- **Toolchain and profile:** the root `rust-toolchain.toml` (1.96.1) applies; the workspace carries the server-side release profile, since Cargo reads profiles only at the workspace root. Bump the toolchain together with the builder image digests in `deploy/Dockerfile.witness` and `deploy/Dockerfile.gateway`.
- **Code:** `#![forbid(unsafe_code)]` in every crate (also a workspace lint). The witness crates pin direct dependencies exactly (`=x.y.z`); the gateway uses caret requirements; the one `Cargo.lock` fixes both, and every build uses `--locked`.
- **Dependencies:** the current RustCrypto generation (`der` 0.8, `x509-cert` 0.3, `rsa` 0.10, `p256`/`p384` 0.14, `sha2` 0.11, `ed25519-dalek` 3.0), chosen because the previous one carries RUSTSEC-2023-0071 (`rsa` 0.9) and RUSTSEC-2026-0387 (`crypto-bigint` 0.5). CMS is parsed with a small DER walker over `der` because `cms` 0.3 is still a release candidate. HTTP is `tiny_http` (no async runtime); the TSA client is plain HTTP, so the witness binary links no TLS stack, OpenSSL or `ring`. The gateway brings hyper, tokio and rustls with the `ring` provider. 133 crates in the workspace lockfile, all permissive.
- **cargo-deny:** the root `deny.toml` (see [Licence gate](#licence-gate-cargo-deny)) also bans OpenSSL, native TLS and aws-lc. Run from the repository root with the pinned cargo-deny 0.20.2: `cargo deny --locked --manifest-path crates/pin-witness/Cargo.toml --config "$PWD/deny.toml" check`. The Linux release build that CI pins takes `--config` before `check`; the macOS release build of the same version accepts it only after `check` (`scripts/rust/licence-canary.sh` handles both). Keep the path absolute. RustSec advisories are part of that check, so the workspace needs no separate `cargo audit`.
- **Image:** `deploy/Dockerfile.witness` builds a static musl binary on the digest-pinned `rust:1.96.1-alpine3.22` with `--locked`, `SOURCE_DATE_EPOCH=0` and `--remap-path-prefix`, and copies it onto `scratch` (about 2 MB, uid 10001, no shell). The released binary itself goes through `rust-crate.yml` (double build, digest comparison, SBOM) and `release.yml` (cosign); a double build of the container image is not wired yet (job J10).
- **Fuzzing:** `crates/pin-chain/fuzz` holds `cargo-fuzz` targets for the segment JSON, the anchor file/head log and TSA responses and tokens (`cargo +nightly fuzz run segment`). They need nightly and were not run in this change; on the pinned stable toolchain `tests/properties.rs` feeds arbitrary and mutated bytes to the same parsers.
- **Mutation testing:** `cargo mutants -j 3` (cargo-mutants 27.1.0, run from `crates/`). Recorded 9 November 2026: 614 mutants, 475 caught, 91 missed, 48 unviable, **score 83.9 %** (caught / (caught + missed)); the first run, before the extra challenge tests, scored 75.2 %. The control logic is nearly fully covered: `chain.rs` 51/52, `witness.rs` 28/31, `log.rs` 16/17, `tsa/path.rs` 11/12, `tsa/token.rs` 41/46. Survivors are mostly error texts, calendar arithmetic outside the dates tested, signature-scheme branches without a fixture (RSA-SHA384/512, P-256 with SHA-384, Ed25519 certificates), configuration parsing in `config.rs`, and three real gaps kept as open items: a mismatching ESS `signingCertificateV2`, a non-critical timestamping EKU, and the HTTP body-limit boundary. Floor for CI (not yet enforced): 80 %. Rerun after changing `crates/` and update this line.

### Egress gateway (`crates/pin-gateway`)

A member of the `crates/` workspace since 10 November 2026 (it started as a standalone workspace with its own toolchain file, lockfile and `deny.toml`; its locked versions were carried over unchanged). Rules follow assessment section 4.4.

- **Code rules:** `#![forbid(unsafe_code)]` in the library and binary. TLS is rustls with the `ring` provider; the root `deny.toml` bans OpenSSL, native-tls and aws-lc.
- **Licences:** the workspace gate applies (Unicode-3.0 only via `unicode-ident`, a build-time dependency). The runtime image is `scratch` with one static musl binary (MIT libc) and no CA bundle; trust anchors are mounted from the host.
- **C code:** `ring` compiles C and assembly, so the musl release build needs a C compiler for each target. `rust-crate.yml` provides clang on the runners (see its build job); `deploy/Dockerfile.gateway` uses the digest-pinned `rust:1.96.1-alpine3.24` image, whose gcc is part of that pinned input.
- **Image:** `deploy/Dockerfile.gateway` (build context: the repository root) builds with `--locked`, a fixed `SOURCE_DATE_EPOCH`, `--remap-path-prefix` and no linker build id. Measured 9 November 2026, before the workspace move: two local `--no-cache` builds gave `28cafd38fcfcfb8ef4b93017642d86e52d12637a41a49d919f10428dfd968b4b` (aarch64) both times. The image double build that compared those digests in CI is replaced by the binary double build of `rust-crate.yml`.
- **Requirement tags:** each Rust test carries `/// @req ID …` in its doc comment; the matrix shows the gateway in its own column (FR-37).

## Production server image (`deploy/Dockerfile`)

- Multi-stage. Build stage runs `npm ci` and builds the web app and the server bundle; the final stage runs
  `npm ci --omit=dev --ignore-scripts`, runs `scripts/check-pi-dependencies.mjs`, and copies only `dist/`, `apps/web/dist`, `deploy/migrations` and `deploy/demo-fixtures`.
- No TypeScript source, no tsx, no Chromium, no Playwright (the browser fixture runs in `deploy/Dockerfile.browser`), and no document parser: the server image does not install the `@pin/extract` workspace, so `pdf-parse`, `pdfjs-dist` and `mammoth` are absent (CI checks this; they run in `deploy/Dockerfile.extract`, whose final stage installs only `npm ci --omit=dev --workspace @pin/extract`).
- Runs as the non-root `node` user, `NODE_ENV=production`, with a `HEALTHCHECK` on `/health`.
- **Why an esbuild bundle (`scripts/build-server.mjs`) rather than `tsc` emit:** workspace packages export `.ts` sources (`"exports": "./src/index.ts"`), which `tsc` would not rewrite, and
  imports use `.ts` extensions. esbuild inlines `@pin/*` and leaves every npm dependency external, so the Pi SDK checks and the production `node_modules` apply unchanged and no package manifests change.
  A small plugin pins `import.meta.url` of each source module to its repo-relative path under the working directory, so `new URL('../../../deploy/migrations/', import.meta.url)` and the demo fixtures still resolve. The image therefore runs with `WORKDIR /app`, a repository-shaped layout.
- Entry points in one image: `node dist/apps/server/src/index.js` (server), `node dist/deploy/migrate.js` (migrations), `node dist/scripts/demo-seed.js --target env` (demo seed).
  Compose and the Helm migrate Job must call these instead of `node --import tsx ...` (tsx is not in the image).

### Bumping the base image

The server and browser bases are pinned by exact version and multi-platform digest in their `NODE_IMAGE` build args.
The images run Node 26.13.1, the 26.x LTS release of 10 November 2026 and the current security release; production, CI and development use the same major version (moved from 24.22.1 on 24 November 2026).
Updating Debian packages does not replace the Node binary installed in `/usr/local`; the Node base must also be updated.
To bump:

1. Choose a patched 26.x LTS version, then inspect its exact tag, for example `docker buildx imagetools inspect node:26.13.1-bookworm-slim`. Use the multi-platform index digest; Docker's [official image metadata](https://github.com/docker-library/repo-info/blob/master/repos/node/remote/26.13.1-bookworm-slim.md) also records it.
2. Replace both the version tag and `sha256:` value in `deploy/Dockerfile`, `deploy/Dockerfile.browser` and `deploy/Dockerfile.extract`.
3. Build the images with `--pull`, run the CI server image job (Trivy), verify `node --version` in each image, start the containers and check their health. Existing containers retain their old runtimes until rebuilt and recreated.
4. Renovate also proposes this bump as a grouped "container base images" PR.

## Signing and attestation (`release.yml`)

Runs on `v*` tags only, and only when the repository variable `PIN_REGISTRY` is set. No registry exists yet; the variable is the marked placeholder and the job is skipped while it is empty.
Registry credentials come from the secrets `PIN_REGISTRY_USER` and `PIN_REGISTRY_TOKEN`.

Before anything is built or signed, the `gate` job checks that the tag points at the commit the run was started for, that this commit is an ancestor of `origin/main`, and that `ci.yml` has a successful `push` run on `main` for exactly that commit (GitHub API, `actions: read`). A tag on a branch commit, on an unreviewed commit or on a commit whose CI failed or is still running stops the release; every build and signing job `needs: gate`. Tag the main commit after its CI run is green, or re-run the release once it is. Each job has its own least-privilege `permissions:` (the workflow default is `contents: read`), the workflow's own checkouts do not keep the token (`persist-credentials: false`), and every action is pinned by commit SHA. The signing identity in the commands below is therefore only ever a tag on a CI-verified main commit.

The job pushes `${PIN_REGISTRY}/pin-server:<tag>`, then uses keyless cosign (GitHub OIDC, Sigstore Fulcio and Rekor) to sign the image digest and attest the CycloneDX SBOM
as an in-toto attestation. There are no long-lived signing keys.
The Rust release binaries follow the same keyless model as blobs (`rust-sign`, draft release assets); see [Rust](#rust).

### Verifying

```sh
IMAGE=registry.example.com/normivo/pin-server@sha256:<digest>
cosign verify "$IMAGE" \
  --certificate-identity-regexp '^https://github.com/opengxp-initiative/pin/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign verify-attestation "$IMAGE" --type cyclonedx \
  --certificate-identity-regexp '^https://github.com/opengxp-initiative/pin/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Deploy by digest, never by tag.

## Rust

The rules every Rust component follows: the desktop crate today, then the anchor witness and the egress gateway. Requirement FR-35.

### Toolchain and lockfiles

- `rust-toolchain.toml` (repository root) pins the exact compiler, `1.96.1`, with `clippy` and `rustfmt`. rustup applies it to every crate below the root. The composite action `.github/actions/rust-toolchain` reads the channel from that file, so CI, `windows.yml` and `release.yml` have one source for it. Homebrew's `rust` ignores the file; use rustup for release-relevant work.
- The `crates/` workspace commits one `Cargo.lock` for all server-side crates; the desktop crate commits its own. Every `cargo` call in CI and release uses `--locked`.
- Bump the toolchain in its own PR. The double build re-establishes the digests; record the new ones in the PR.

### Reproducible builds

`scripts/rust/reproducible-build.sh <crate-dir> <binary> <target> <out-dir> [cargo args]` builds one release binary and writes it with a `.sha256` and a `.build.json` record (commit, toolchain, host, lockfile digest, builder). It removes what differs between builders:

- `--remap-path-prefix` maps the checkout to `/pin` and `CARGO_HOME` to `/cargo` (passed as `CARGO_ENCODED_RUSTFLAGS`, so paths with spaces survive). The target directory stays inside the checkout, so build-script output is covered by the same mapping. rustup's standard library is already mapped to `/rustc/<commit>`.
- `SOURCE_DATE_EPOCH` is the commit time; `TZ=UTC`, `LC_ALL=C`, `CARGO_INCREMENTAL=0`; no `RUSTC_WRAPPER`. rustc and cargo embed no timestamps. Nothing in Pin's crates reads the clock at build time, and none may (no `vergen`-style build dates).
- musl targets link with the toolchain's own `rust-lld` and musl start files, never the host's `cc` and `ld`. That makes the output independent of the runner image.
- On macOS, `-Wl,-S` keeps the debug map out of the link. ld64 hashes the debug map, which holds rustc's random temporary paths, into `LC_UUID`.

Release profile for server-side crates (`crates/Cargo.toml`, the workspace root): `codegen-units = 1`, `lto = "fat"`, `panic = "abort"`, `strip = "symbols"`, `debug = false`, `incremental = false`. The desktop crate uses the same profile but keeps `panic = "unwind"`: Tauri and tokio contain a panicking command or task, and with abort it would kill the reviewer's app.

**Double build.** `rust-crate.yml` builds every musl target from scratch with two independent builders: two separate `ubuntu-24.04` (x86_64) runner machines, each with its own checkout path (one containing a space) and its own `CARGO_HOME`, without caches. `scripts/rust/compare-digests.sh` then recomputes each digest from the binary and fails on any difference or on a missing binary.

**Why both builders share the host architecture (10 November 2026).** The first CI run compared an x86_64 runner with an `ubuntu-24.04-arm` runner, and every binary differed (pin-witness and pin-gateway, both targets), although toolchain, lockfile, flags and clang were identical. The instructions were the same; the layout was not: string merging and symbol order in `.rodata` and `.text` differed (for example `P-256P-384` against `P-384P-256`), which points at the host triple entering the build, most likely through the `-C metadata` hashes Cargo derives from `rustc -vV` (it includes `host:`). The host, not the machine, decides: a local `rust:1.96.1-slim-trixie` container on an arm64 Mac reproduced the arm64 runner's pin-witness binaries byte for byte (x86_64 `254f61a9…`, aarch64 `3d729088…`). Until builds from different host architectures agree, CI compares two x86_64 builders, and the released binaries are the x86_64-hosted ones. A builder on another architecture, and the second independent builder that Ink §10.5 asks for before 1.0, are later goals.

| Target | Status | Evidence |
|---|---|---|
| `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl` (server-side crates) | **Reproducible for one host architecture** | Across hosts of different architecture the binaries differ (see above). Locally on 9 Nov 2026, in `rust:1.96.1-slim-trixie` containers: an arm64 host, a second arm64 host with a different checkout path (containing a space) and a different `CARGO_HOME`, and an x86_64 host. All three produced identical static binaries for that small crate. x86_64 `eed5e2d9707699d1fb61b7a23446f3a25e711db25036c4956c9ea463707d6952`, aarch64 `b1f678b40af80e4d119f12f9a7287d2482178a6ce436c001e58003b924c27442` (the `pin-repro-probe` canary crate at that commit, since retired in favour of the real crates). Checked on every CI run by `rust-crate.yml` for each server-side binary, between two x86_64 builders. |
| `aarch64-apple-darwin` desktop executable (raw Mach-O, before bundling and signing) | **Identical on one machine; cross-runner not yet shown** | Two release builds on one Mac, from two checkout paths with the same Homebrew 1.96.1 and Xcode SDK, gave identical output (`7d0a37f6…`), but only with `-Wl,-S`. Without it, 48 bytes differed (`LC_UUID` and the ad hoc signature hashes over it). Across runners the Xcode, SDK and Node/Vite build of the embedded web bundle are not pinned by the repository; `desktop-reproducibility.yml` (manual) measures it and records those inputs. |
| macOS `.app`, DMG, Developer ID signature, notarization | Not reproducible by design | Bundles carry file times; the Developer ID signature carries a secure timestamp; the notarization ticket is issued by Apple. Verify the executable digest before signing instead. |
| `x86_64-pc-windows-msvc` | Not attempted | Known sources of difference: PE `TimeDateStamp` (rustc does not pass `/Brepro`), the resource compiler output for icons and the manifest, the MSVC toolset version on the runner image, and NSIS/MSI timestamps. Start with `-Clink-arg=/Brepro` and a pinned Visual Studio build tools version. |
| Linux desktop | Blocked | See [Rust upstream warnings](../security/rust-upstream-warnings.md). |

Remapping made no difference for the small canary crate (stripped, no dependency panic locations survive). It is there for larger crates such as tokio and hyper, whose panic messages keep source paths. SBOMs are not reproducible (serial number, timestamp) and are signed rather than compared.

Pin's binaries are rebuilt by its own two CI builders only. The second independent builder that Ink §10.5 asks for before 1.0 is still open.

### Licence gate (cargo-deny)

**Owner decision, 10 November 2026.** Server-side Rust crates (the `crates/` workspace and anything that runs in a deployment) are strictly permissive: the root `deny.toml` allow-list below, with no per-crate exceptions. MPL-2.0 is accepted only as the documented exception for the desktop app (`apps/desktop/src-tauri/deny.toml`, the crates listed below), never for server-side code. Unicode-3.0 (the Unicode data tables, for example in `unicode-ident`) is accepted everywhere. Any further exception needs the same explicit owner decision, recorded here.

- `deny.toml` (root) is the policy for server-side crates. It allows Apache-2.0 (also with the LLVM exception), MIT, BSD-2-Clause, BSD-3-Clause, ISC, Zlib, Unicode-3.0 and Unicode-DFS-2016, and nothing else. MPL, GPL, LGPL, AGPL, SSPL, BUSL and RPL are therefore rejected. Dual licences pass when one branch is allowed (`MIT OR Apache-2.0`, `Apache-2.0 OR BSL-1.0`). `rust-crate.yml` also runs `bans` (no wildcard versions), `sources` (crates.io only) and `advisories` (RustSec, including unmaintained, unsound and yanked).
- `apps/desktop/src-tauri/deny.toml` has the same allow-list plus recorded per-crate exceptions:
  - MPL-2.0 for `cssparser`, `cssparser-macros`, `dtoa-short` and `selectors`. These are used only at build time, inside Tauri's HTML codegen proc macro, and are not linked.
  - MPL-2.0 for `option-ext`, linked through `tauri → dirs → dirs-sys`. It is used unmodified; MPL is file-level copyleft, and crates.io keeps the source available.
  - Until 16 November 2026 there was a CDLA-Permissive-2.0 exception for `webpki-roots`, the bundled CA list. The Mac app now trusts the operating system's certificate store (`rustls-native-certs`, Apache-2.0 / ISC / MIT), so that a server certificate from a company's internal CA is accepted; the exception and the crate are gone.

  Against the strict root policy, the desktop fails with 7 rejections: these six crates, plus `tiny-keccak` (CC0-1.0), which is reachable only in the Linux graph that the root policy also covers. RustSec for the desktop stays with `npm run audit:desktop`.
- **Proof on every CI run.** `scripts/rust/licence-canary.sh deny.toml` builds a throwaway crate whose path dependencies are licensed GPL-2.0-only, GPL-3.0-or-later, LGPL-2.1-or-later, AGPL-3.0-only, MPL-2.0, SSPL-1.0, BUSL-1.1 and RPL-1.5. It requires cargo-deny to reject every one of them, and requires an MIT-only control crate to pass. The check is offline.
- **Manual proof with a real crates.io crate** (9 Nov 2026, cargo-deny 0.20.2): adding `nix-compat = "=0.0.0-pre"` (GPL-3.0-only) to a copy of the canary crate gave `error[rejected]: failed to satisfy license requirements … license = "GPL-3.0-only" … rejected: license is not explicitly allowed`, `licenses FAILED`, non-zero exit.
- cargo-deny (MIT OR Apache-2.0) is installed from its release binary with a pinned SHA-256 (`.github/actions/cargo-deny`). That takes seconds; there is no compile step.
- `cargo-vet` (MIT OR Apache-2.0) is not adopted yet. It needs a curated `supply-chain/` directory: imported audits from Mozilla, Google and the Bytecode Alliance, and an exemption for every crate nobody has audited. That is about 300 crates for the desktop and a few dozen for a gateway, plus review time on every bump. It is worth it for the witness and the gateway once their graphs settle.

### SBOM, signing and attestations

- CI: the `compare` job of `rust-crate.yml` writes a CycloneDX 1.5 SBOM per release target with `cargo-cyclonedx` 0.5.9 (Apache-2.0), using `--describe binaries --target <triple>`. The desktop crate's SBOM stays in `dependency-scan`.
- Release: `release.yml` runs `rust-crate.yml` again for the tag (no release without identical digests), then `rust-sign` signs with keyless cosign, the same OIDC identity model as the image. For every binary it produces:
  - `<bin>.sigstore.json`: the signature bundle (`cosign sign-blob`);
  - `<bin>.cdx.sigstore.json`: the SBOM attestation (`cosign attest-blob --type cyclonedx`);
  - `<bin>.build.sigstore.json`: the build-record attestation (`--type https://opengxp.org/pin/attestations/rust-build/v1`; the predicate is the `.build.json`).

  All of these, with `SHA256SUMS`, become assets of a **draft** GitHub release. The job runs only when the repository variable `PIN_RUST_RELEASE` is `true`; no release is authorised yet.
- The commands were checked locally with cosign v3.1.4 and a throwaway key on the canary crate: sign, both attestations, verification, and refusal of a binary changed by one byte. Keyless signing needs the workflow's OIDC token, so it first runs on a real tag.

Verify a release binary:

```sh
BIN=pin-witness-x86_64-unknown-linux-musl
ID='^https://github.com/opengxp-initiative/pin/\.github/workflows/release\.yml@refs/tags/v'
ISSUER=https://token.actions.githubusercontent.com
sha256sum -c --ignore-missing SHA256SUMS
cosign verify-blob "$BIN" --bundle "$BIN.sigstore.json" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
cosign verify-blob-attestation "$BIN" --bundle "$BIN.cdx.sigstore.json" --type cyclonedx \
  --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
```

Anyone can also rebuild the tag with `scripts/rust/reproducible-build.sh` and the pinned toolchain, then compare the digest. Once the witness and the gateway ship, their deployment verifies the digest and bundle before start, and IQ-VERSIONS records each Rust binary's version and digest. There is no IQ check yet because no Rust binary is part of the server installation.

### Test output for the traceability matrix

Each crate's CI job tees the default libtest output (never `-q` and never `--format json`) to `cargo-report/<crate>.cargo-test.txt`, as artifact `cargo-test-<crate>`. The `traceability` job passes each as `--cargo <crate>=<file>`; `scripts/traceability/results.ts` reads it line by line (`test <path> ... ok|FAILED|ignored`) and `scripts/traceability/rust.ts` maps the crate to its matrix column. Registry `rust` entries name desktop tests; every test in the `crates/` workspace carries `/// @req ID` doc-comment tags instead, checked like the node suite's.

### Adding a crate

1. Add the crate under `crates/` and to `members` in `crates/Cargo.toml`, inheriting `[workspace.package]` and `[lints] workspace = true` (`unsafe_code = "forbid"`). Profiles, toolchain, lockfile and `deny.toml` are the workspace's; the crate has none of its own.
2. Add a `rust-<name>` job calling `rust-crate.yml` to `ci.yml` (also list it under `traceability.needs`) and, for a binary, to `release.yml` (also list it under `rust-sign.needs`). Add the crate to a group in `scripts/traceability/rust.ts` and tag every test with `/// @req`.
3. Pure-Rust dependencies need nothing else. A dependency with C code (`ring`, `aws-lc-rs`) needs a C cross-compiler for musl. Pin that compiler, for example with a digest-pinned build image, because the C compiler then becomes part of the build inputs. Prefer `rustls` with the `ring` provider and recheck that both runners still agree.
4. If a dependency needs a licence outside the allow-list, add a per-crate exception to `deny.toml` in a reviewed PR with the reason. Never add the licence to the allow-list.

## Dependency update policy

- Runtime dependencies are exact-pinned in `package.json` and locked; CI uses `npm ci` only.
- Renovate (`renovate.json`, committed but not enabled anywhere) opens weekly grouped PRs (npm dev, React, cargo, actions, base images, Pi SDK) and a monthly lockfile maintenance PR.
  Security advisories open PRs immediately. Majors and the Pi SDK are never automerged; a Pi bump needs a review of `scripts/check-pi-dependencies.mjs`.
- A High or Critical advisory in a production dependency fails `dependency-scan`; fix or document an exception with an expiry in the PR.
- The npm gate also covers build dependencies, including Vite and its development-server/editor integration. Production-only auditing misses those advisories.
- Build-only packages (Vite, React and the other web bundle inputs, esbuild, TypeScript, tsx, Playwright) are `devDependencies`, so they never reach the production image.
- `@sinclair/typebox` was unused (Pi uses its own `typebox` 1.x) and has been removed.

## Security maintenance, 23 October 2026

See [the dated security check](../security/dependency-review-2026-10-23.md) for patched versions, validation and remaining upstream warnings.
GitHub CI, nightly mutation and weekly Scorecard jobs failed before starting: GitHub's annotations reported failed account payments or an exhausted spending limit.
The account owner must resolve Billing & plans before hosted checks can run again. Dependabot alerts were enabled and verified on 23 October after the owner's follow-up; a clean local scan remains necessary while GitHub initializes analysis.

### Desktop target selection

The full RustSec JSON stays in the build report, including unmaintained and withdrawn packages. Any vulnerability in the lockfile fails the audit. For warnings the audit uses the exact versions in `cargo tree --locked` for each shipped target, including build and development dependencies. It checks these against the complete Cargo metadata graph so that host build dependencies remain visible. Missing graphs, unknown packages and malformed output fail the check. Optional dependencies that Cargo resolves but never builds remain visible in the report. The desktop expiry parser now uses `time`, avoiding direct use of the unmaintained `chrono` package.
