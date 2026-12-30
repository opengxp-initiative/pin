<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logos/pin-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/logos/pin-logo-light.svg">
    <img src="assets/brand/logos/pin-logo-light.svg" alt="Pin" width="236">
  </picture>

  <h1>The open-source AI harness for regulated environments</h1>
  <p>Company-managed AI for conversations, documents and controlled actions.<br>Pin the configuration. Review the action. Retain the evidence.</p>
  <p><strong>Web · Mac · Windows source (untested) · Self-hosted API · TypeScript SDK · MCP</strong></p>
  <p>
    <a href="#what-you-can-do">Explore Pin</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#development">Development</a> ·
    <a href="docs/api/README.md">API docs</a> ·
    <a href="https://www.opengxp.net/pin/">opengxp.net</a>
  </p>
</div>

---

**Pin is the first project of the OpenGxP Initiative**, open-source infrastructure for regulated (GxP) work, and puts Good AI Practice into software. Pin brings employee-facing AI tools and organisational controls into one shared system. Administrators select models, assistants and policies; users work through a familiar client; reviewers approve controlled actions against the exact retained content.

> **Developer preview for synthetic data.** Start with the [training record walkthrough](docs/demo/README.md) or [set up a development instance](#development). The private deployment has completed an IQ/OQ exercise and a backup and restore drill. The Mac app uses ad hoc signing. Notarization, Windows hardware testing, enterprise identity provider integration tests and an independent penetration test remain open. See the [acceptance record](docs/qualification/acceptance.md).

[![Review a training record in Pin. Open the video player.](docs/demo/preview.gif)](https://www.opengxp.net/pin/#demo)

**[Watch the Pin demo](https://www.opengxp.net/pin/#demo)** · [Transcript](docs/demo/README.md#transcript) · [Run it locally](docs/demo/README.md#reproduce-the-run) · [Developer preview](https://www.opengxp.net/developers/#pin)

## What you can do

Start in **Chat** with a question or choose an example to put an editable prompt in the message box. Open **Documents** to upload a file or paste text, then check completeness and inspect the draft prepared for review. The chat and document settings panels contain approved assistant and model choices. To resume earlier work on a narrow screen, open **History** in the current section.

| Workspace | Capabilities |
| --- | --- |
| **Chat** | Converse with approved models and assistant presets, with retained run configuration and policy checks. Private chats are sealed under their own key and erased afterwards; privacy screening warns about, masks or blocks listed patterns before a model call. |
| **Documents** | Retain and search TXT, Markdown, PDF and DOCX sources, with optional OCR for scanned PDFs and DOCX tracked changes; check completeness; prepare watermarked drafts and inspect changes. |
| **Agents** | Run approved agent presets on demand or on governed schedules; each agent version needs a second person's approval. |
| **Applications** | Exercise scoped API reads and reviewed writes through a synthetic connector and an isolated browser fixture. |
| **Administration & review** | Manage people, groups, SCIM tokens, model policy, budgets and use cases with Annex 22 qualification and change control in a separate Administration console; review assigned actions and the audit trail; export evidence and run IQ/OQ. |

The Mac client adds a menu-bar Quick Prompt, explicitly granted local folders and a Rust executor for staged, reviewed file writes. Selected document snapshots are transferred to the configured Pin service. Quiet, locally synthesised interface sounds are optional in both clients.

## Controls that follow the work

- **Pin Registry:** approved models, tools, agents, assistants and policies.
- **Pin Config:** a retained, resolved configuration and digest for each run.
- **Pin Run:** execution with ordered events, cancellation, budget admission and a signed admission ticket for every model call.
- **Pin Gate:** review bound to content, destination, actor, approval meaning and fresh authentication.
- **Pin Trail:** attributable records with protected writes, a hash chain per workspace and signed anchors kept outside the database.
- **Pin Evidence:** exportable artifacts, manifests and signed records checked against retained records.

The service checks authority on every operation. Ordinary conversations are participant-scoped; an administrator or reviewer role alone does not grant access to casual transcripts. Uncertain command outcomes require reconciliation before retry.

## Architecture

React and TypeScript power the shared web and desktop interface. Tauri 2 supplies the native shell and Rust file executor (Mac; Windows build in preview). A Node/Fastify service runs the Pi SDK and owns policy, identity, approvals, budgets and records. Three small services keep secrets and untrusted input out of that process: a secret-less worker parses uploaded documents, a Rust anchor witness holds the Trail anchor key, and a Rust egress gateway holds the provider keys and forwards only model requests that carry a valid admission ticket.

```mermaid
flowchart TB
    Web[Web client]
    Desktop[Desktop client · Tauri + React · Mac, Windows preview]
    Integrations[TypeScript SDK · API and MCP clients]
    IdP[Identity provider]

    subgraph Service[Self-hosted Pin service]
        API[Fastify API · identity + scopes]
        Policy[Registry · Config · policy + budget]
        Pi[Server-side Pi runtime]
        Gate[Gate · proposals · command receipts]
        API --> Policy --> Pi
        API --> Gate
    end

    Web --> API
    Desktop --> API
    Integrations --> API
    IdP -->|OIDC sign-in · SCIM| API
    Desktop --> Executor[Rust executor · OS keystore + folder grants]
    Executor -->|Outbound authorisation + receipts| API
    Executor <-->|Read · stage · reviewed write| Files[Granted local folders]
    API -->|Uploaded PDF · DOCX| Extract[Extraction worker · no secrets]
    Pi -->|Admission-ticketed requests| Gateway[Rust egress gateway · provider keys]
    Gateway --> Models[Company-hosted models · approved provider APIs]
    Pi --> Tools[Retained source search · fixture lookup]
    Tools --> Fixture[Synthetic application fixture]
    Gate --> Fixture
    API --> Records[PostgreSQL · protected Trail]
    Policy --> Records
    Gate --> Records
    API -->|Trail heads| Witness[Rust anchor witness · anchor key]
    API --> Artifacts[Private content-addressed artifacts]
```

Models run through explicitly configured routes. Company-hosted inference and an optional hosted DeepSeek route are supported; local inference describes where computation happens, while the Pin service retains run records and selected source snapshots. In the Compose deployment the app has no internet route of its own: model traffic leaves only through the gateway. The extraction worker, anchor witness and egress gateway are on `main` but not yet on the private deployment.

The native API lives at `/api/v1`. A bounded OpenAI-compatible gateway exposes `/v1/models` and `/v1/chat/completions`, including SSE responses. Pin is also a governed MCP server at `POST /mcp` with a fixed tool list, accepts SCIM 2.0 provisioning under `/scim/v2` and signs outgoing webhooks per Standard Webhooks. Pi receives explicit resources and read-only broker tools; governed writes follow Pin's separate proposal and approval path.

Read the [roadmap](ROADMAP.md), [product boundary](docs/architecture/product-boundary.md), [API contract](docs/api/README.md) and [runtime threat model](docs/architecture/runtime-threat-model.md) for details.

## Development

### Prepare the workspace

Use **Node.js 26** and npm. The containers and CI pin 26.13.1. Rust is pinned by `rust-toolchain.toml`; Mac builds also need the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
git clone https://github.com/opengxp-initiative/pin.git
cd pin
npm ci --include=optional --ignore-scripts
npm run postinstall
npm run typecheck
npm run build --workspace @pin/web
```

`npm run postinstall` applies the repository’s pinned Pi dependency fix. The web build needs no database or model.

### Configure and run

Pin needs PostgreSQL, private artifact storage and an explicitly approved model endpoint. For a fresh development deployment, generate restricted local configuration once:

```sh
node scripts/init-demo.mjs
```

This creates ignored files under `secrets/` (database passwords and the content key-encryption key) without printing or replacing credentials. Back up the content key separately from database dumps. Configure the model route and any provider secrets for your own environment before inference. Keep credentials and runtime data outside version control and use synthetic fixtures for development.

The [operations runbook](docs/development/runbook.md) documents the private Compose deployment, the Mac-local development setup, migrations, backups, key escrow and Trail anchoring. Its host aliases and model route are deployment-specific. [Deployment topologies](docs/development/deployment-topologies.md) cover Helm and high availability. The [Mac guide](apps/desktop/README.md) covers building the `.app` and DMG, service binding and native execution; the [Windows notes](docs/development/windows.md) list what is untested.

### Verify changes

```sh
npm run typecheck
npm run format:check
npm run traceability:check
npm test
cargo test --locked --manifest-path crates/Cargo.toml
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
```

`npm test` needs PostgreSQL: it reads credentials from `secrets/deploy.env` (or `PIN_TEST_ENV_FILE`) and connects to `127.0.0.1` on `PIN_TEST_DB_PORT` (default 55432); each test file creates its own disposable database. For the local database from `deploy/local-dev-db.sh`, set `PIN_TEST_ENV_FILE=secrets/local.env PIN_TEST_DB_PORT=55433`. The tests build the anchor witness on first use. The browser fixture requires Playwright Chromium; set `PIN_BROWSER_EXECUTABLE` to an installed testing Chromium when needed. Tests carry requirement IDs, and CI generates the [traceability matrix](docs/qualification/traceability.md). `npm run qualify` runs the customer IQ/OQ against a deployment. Live native acceptance is a separate, explicitly authorised check. See the [acceptance record](docs/qualification/acceptance.md) for coverage and remaining gaps.

### Check an installation and its integrations

- Configure [OIDC sign-in](docs/architecture/identity-sso.md) in Administration. Use a server-side secret reference. Only full administrators can change provider trust.
- Use [short-lived application access](docs/api/README.md#short-lived-application-access) for scoped jobs. A delegation can narrow the original authority. Pin rechecks the parent credentials before dispatch.
- Run `sh deploy/compose.smoke.sh` with Docker Compose to exercise extraction, gateway admission and offline Trail verification in a disposable network. See the [runbook](docs/development/runbook.md) for the expected output.
- Inspect [IQ/OQ reports](docs/qualification/iq-oq.md#inspect-a-report-and-retry-signing) under Governance. A witness retry keeps the original verdict. A separate [Ink decision](docs/qualification/ink.md#request-an-independent-signature) can cover a retained export.
- With a trusted Tap checkout, [test both engines](docs/api/README.md#check-a-tap-integration) against the synthetic reference node. On a company-private route, set the expected configured item to reject missing or mismatched identities before releasing text.

### Rehearse a large migration

Use a dedicated disposable PostgreSQL instance and the [synthetic scale rehearsal](docs/development/scale-rehearsal.md). Begin with `npm run test:scale -- 100` after setting the test environment. The default profile simulates 10,000 users, 100,000 conversations and one million runs. Reserve room for the database and its write-ahead log. Measure writer delays and cleanup on your own hardware before choosing a migration window.

Add `--stress` after the user count to rehearse interrupted index recovery, expiry across multiple batches and a long conversation. Run this only against an isolated test cluster.

### Check document citations

The review screen flags sentences without a matching citation and references that do not match a retained source ID and SHA-256 digest. It shows line numbers in the proposed content, including the Markdown watermark. Headings and copied text can also be flagged. Read the referenced passage and verify the actual claim before approving a draft. This check applies to document proposals only.

## Repository map

| Path | Responsibility |
| --- | --- |
| [`apps/web`](apps/web) | Shared React interface for employees, administrators and reviewers |
| [`apps/desktop`](apps/desktop) | Tauri desktop client (Mac; Windows preview) and controlled Rust executor |
| [`apps/server`](apps/server) | Fastify service, authorisation and governed operations |
| [`apps/extract`](apps/extract) | Secret-less extraction worker that parses uploaded PDF and DOCX outside the server ([why](docs/architecture/document-extraction.md#extraction-worker-invariant-10)) |
| [`crates`](crates) | Rust anchor witness, egress gateway and Trail chain verifier |
| [`packages/core`](packages/core) | Shared policy, configuration, run and evidence contracts |
| [`packages/privacy`](packages/privacy) | Privacy screening shared by client and server |
| [`packages/runtime-pi`](packages/runtime-pi) | Explicit server-side Pi SDK integration and admission tickets |
| [`packages/sdk`](packages/sdk) | API contracts and TypeScript client |
| [`deploy`](deploy) | Compose and Helm deployment, migrations, backups and operations scripts |
| [`scripts`](scripts) | Demo seeding, IQ/OQ, traceability, SDK generation and key rotation |
| [`tests`](tests) | Service, authorisation, property and integration tests |
| [`docs`](docs) | Architecture, API, data dictionary, development, qualification, security and legal drafts |
| [`assets/brand`](assets/brand) | OpenGxP, Pin and Jig logos, fonts and app icons (the family's brand source) |

## Part of OpenGxP

Pin governs AI use. Jig checks changes to software and exports Ink evidence. Tap evaluates local AI configurations. Pin can also [export signed Ink evidence](docs/qualification/ink.md) for runs, proposal reviews, IQ/OQ and periodic QA conclusions. Its existing JSON evidence remains available.

| Project | What it is | Stage | Whitepaper |
| --- | --- | --- | --- |
| **Pin** (this repository) | Open-source AI harness: a governed AI workspace with policy, approvals, a hash-chained audit Trail and an egress gateway | Developer preview with synthetic data | [Governing AI use in a GxP quality system](https://www.opengxp.net/whitepapers/governing-ai-use-in-gxp/), v0.8 |
| [Jig](https://github.com/opengxp-initiative/jig) | Validating software factory for developing GxP software with coding agents | Local factory rehearsal and signed registry | [Developing GxP software with built-in validation](https://www.opengxp.net/whitepapers/developing-gxp-software-with-built-in-validation/), v0.6 |
| [Ink](https://github.com/opengxp-initiative/ink) | Open evidence record format, offline verifier and electronic signature service | Offline verifier, viewer and isolated signing rehearsal | [Signing and verifying GxP evidence](https://www.opengxp.net/whitepapers/signing-and-verifying-gxp-evidence/), v0.3 |
| [Tap](https://github.com/opengxp-initiative/tap) | Configured-item identity and bilingual evaluation of local AI | Synthetic node and 96 English and German evaluation cases | [Running and qualifying AI models on your own hardware](https://www.opengxp.net/whitepapers/running-and-qualifying-ai-models/), v0.3 |

The whitepaper summaries are on [opengxp.net](https://www.opengxp.net/whitepapers/), where the full drafts can be requested.

## Security and contact

See [Contributing](CONTRIBUTING.md) for local checks and how to propose a change.

Report suspected vulnerabilities privately, as described in [SECURITY.md](SECURITY.md); do not open a public issue for them. Ordinary bugs belong in the issue tracker. For everything else, write to hello@opengxp.net.

## Licence and support

Pin's core is licensed under [Apache-2.0](LICENSE). Bundled dependencies, fonts and other assets retain their own licences and notices; see the [brand notices](assets/brand/NOTICE.md) and [Foley notice](apps/web/public/licenses/foley-MIT.txt).

The OpenGxP Initiative is a project of Normivo GmbH, sponsored by [Normivo](https://www.normivo.com) and [how.fm](https://how.fm).

Pin supports controlled and auditable AI use. Suitability and qualification depend on the intended use, deployment and operating procedures, and remain the responsibility of the regulated company; the preview does not establish regulatory compliance, model correctness or immutable storage.
