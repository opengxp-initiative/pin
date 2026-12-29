# Security policy

Pin is the open-source core of a controlled AI workspace for regulated (GxP) work. Companies rely on it to keep
records intact and to keep people in control of what a model may do, so a weakness in Pin can be a data-integrity
problem as well as a security problem. We take reports seriously and would rather hear about a problem twice than
not at all.

## Reporting a vulnerability

Please report privately. Do **not** open a public issue, pull request or discussion for a suspected vulnerability.

1. **If available**, use GitHub's private reporting. On the repository page open **Security**, then **Report a
   vulnerability**. The report is visible only to the maintainers, and we can work on a fix with you in a private
   advisory.
2. **By e-mail:** `security@opengxp.net`. We do not publish a PGP key. If you need to send details you would not put
   in plain e-mail, send a first message without them and we will open a private advisory for the exchange.

Reports in English or German are welcome.

Include what you can of:

- the affected component (server, web app, Mac app, anchor witness, egress gateway, deployment files);
- the version or commit, and how Pin was deployed (Compose, Helm, local development);
- steps to reproduce, or a proof of concept that uses synthetic data only;
- the impact you observed, and whether you believe it is being exploited;
- how you would like to be credited, or that you prefer not to be named.

## What we treat as a vulnerability

Anything that breaks a control Pin exists to provide, for example:

- **Record integrity:** changing, deleting or reordering Trail events, anchors or evidence bundles without the
  verifier noticing; getting the witness to sign a fork; a verifier that reports a damaged bundle as intact.
- **Human oversight:** approving, signing or releasing something without the required person, role, fresh
  authentication or separation of duties; an agent or tool call that acts outside what was approved.
- **Model egress:** a model call, or any outbound connection from the app, that does not pass the egress gateway
  with a valid admission ticket; reuse or forgery of a ticket.
- **Isolation:** reading or changing another workspace's or another user's data; escaping the extraction worker,
  the browser container or an agent sandbox.
- **Secrets and content:** exposure of credentials, keys, sealed content or personal data in responses, logs,
  evidence or build artefacts; a bypass of privacy screening that the documentation says is enforced.
- **Authentication and administration:** login, session, SSO, SCIM, pairing or rate-limit bypasses; gaining an
  administrative area one was not granted.
- **Supply chain:** a way to get unreviewed code or dependencies into a build or release.

Ordinary bugs with no security or integrity impact belong in the issue tracker.

## What to expect

| Step                                                         | Target                                                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| Acknowledgement of your report                               | 3 working days                                                   |
| First assessment (accepted, need information, not a vulnerability) | 10 working days                                            |
| Fix or mitigation for a confirmed high or critical issue     | 30 days, or a coordinated date we agree with you                 |
| Public advisory                                              | after a fix is available, crediting you unless you ask otherwise |

We follow coordinated disclosure and ask for up to 90 days before publication. If we cannot meet a date we tell you
why and propose a new one. Confirmed vulnerabilities are published as GitHub Security Advisories for this repository,
with a CVE where one applies, and are named in the release notes.

Pin is maintained by a small team. There is no bug bounty. We credit reporters in the advisory.

## Scope

In scope: the code in this repository (`apps/server`, `apps/extract`, `apps/web`, `apps/desktop`, `crates/*` with the
anchor witness and the egress gateway, `packages/*`, `deploy/*`) and container images and desktop builds made from it.
No image or desktop build is published yet.

Out of scope: denial of service by traffic volume, social engineering, findings that need a compromised operator host
or database superuser, missing hardening headers without a demonstrated impact, reports from automated scanners
without a demonstrated impact, and third-party services (identity providers, model providers, SMTP relays) except
where Pin uses them insecurely. A vulnerability in a dependency is in scope when Pin's use of it is exploitable;
please also report it to the dependency's maintainers.

What a language model writes is not in itself a vulnerability: Pin treats model output as untrusted and puts review
and approval in front of it. A way to make model output or retrieved text take effect **without** that review is in
scope (for example a prompt injection that triggers an unapproved action or sends data out).

## Rules for testing

- Test only against your own installation. Never test against an instance you do not operate, including any Normivo
  demo or customer instance.
- Use synthetic data only. Do not submit personal, patient or customer data to Pin or to any model provider while testing.
- Do not run tests that would make paid model calls on someone else's account.
- Stop and report as soon as you can show impact; do not access more data than you need to prove it.

We will not pursue legal action against good-faith research that follows these rules, and we will say so to a third
party if one questions your research on Pin.

## Supported versions

Pin is pre-1.0. Security fixes are made on the current main line only. From the first supported release, this section
will name the supported versions and how long each receives fixes.

## For operators

A security fix can change validated behaviour. Each advisory states which controls and which qualification tests are
affected, so that the fix can go through your change control with a defined re-test scope. Whether and when to
install it remains your decision.

## More

- Internal security review: `docs/security/security-review-2026-10.md`
- Scope for an independent penetration test: `docs/security/pentest-scope.md`
- Runtime threat model: `docs/architecture/runtime-threat-model.md`
- Supply chain (CI, SBOMs, signing): `docs/development/supply-chain.md`
