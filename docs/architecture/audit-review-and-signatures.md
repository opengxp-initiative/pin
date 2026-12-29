# Audit-trail review, signature manifestation and output watermarks

Maps to EU Annex 11 section 9, PIC/S PI 041, 21 CFR 11.50 and EU AI Act Art. 50. Code: `audit-review*.ts`,
`evidence-render.ts`, `pdf-render.ts`, `signed-record-routes.ts`, `watermark.ts`. Migration `0013`.

## Audit-trail review

**Role.** A new duty role `qa` (QA reviewer). Reusing `reviewer` was rejected: that role decides drafts and so appears in
the Trail being reviewed. Reusing `admin` was rejected: administrators make the changes under review. As with `privacy`
and `legal`, the role is assigned by an administrator, is exclusive of `admin`, and grants no chat content. It is mappable
from an IdP group like the other duty roles.

**Authority.** The QA role summarises, signs and sets the review settings. Administrators may read the list, settings and
signed reports, never sign. Every route checks a human session and the server-held role.

**Summary** (`GET /audit-reviews/summary?from&to`, QA only). Metadata only: counts by event type; sections of
`{seq, type, actor, time}` for privileged and role changes, policy/registry/configuration changes, failed authentications,
fresh-auth failures, deletions and expiries, uncertain outcomes, and out-of-hours admin activity (capped at 200 rows each,
with totals). Free text and chat content are never read; `reason` is read only as "was one given". The summary is a pure
function of the Trail and the settings, so its digest is reproducible.

**Deterministic flags.** Hash-chain break (every link and hash in the period recomputed, joined to the preceding event);
administrative change without a reason (for event types that always carry one); repeated authentication failures per
identity against a threshold; admin activity outside configured business hours and time zone; events by a user who is
deactivated now; missing global sequence numbers (information only: rolled-back writes leave them, the chain is the tamper
evidence). The period is a seq range, because `created_at` is the transaction start and can lag chain order.

**Sign-off** (`POST /audit-reviews`). Needs reason and fresh authentication bound to the purpose
`audit-review.sign:{from}:{to}`. The meaning is fixed server-side as "Reviewed". The server recomputes the summary under
the Trail append lock and refuses with 409 if its digest differs from the one the reviewer saw; flags of severity
"attention" require at least one finding. It writes a protected `audit-review` record (the summary as signed, findings,
signer, time, reason, authentication method) and an `audit-review.signed` Trail event carrying the record digest. Migration
0013 adds a trigger that rejects any UPDATE of that kind (a separate trigger, so it cannot be overwritten by a later change
to `pin_protect_record`); deletes are already denied by default.

**Frequency and overdue.** `PUT /audit-reviews/settings` (QA, reason, fresh auth, Trail event): frequency in days, business
hours, time zone, failure threshold. Defaults: 30 days, Mon-Fri 07:00-19:00 UTC, 5 failures. The notifier tick calls
`raiseOverdueReview`; once per missed due date it records `audit-review.overdue`, which becomes an in-app notification
(category `audit-review`, email per user preference) for every active QA reviewer. The baseline is the end of the last signed
period, or the first Trail event.

**Recording gaps found while building this.** Failed fresh-authentication confirmations were not recorded; they are now
(`fresh-auth.failed`: method and purpose, never the credential). Failed password sign-ins of an
existing account are now recorded as `auth.failed` (user id, reason class `invalid-credentials` or
`password-sign-in-disabled`, `failures`, never the password or the typed username), but sampled so nobody can flood the
chain: an account gets an event on its first failure in a ten-minute window and again when the window's count reaches 10,
100, 1000 and so on (`auth-failures.ts`, counted in the same Postgres counter table as the rate limiter). Each event's
`failures` is the number since the previous event, so the review's per-identity total (`authFailureThreshold`) adds up to
the true count, while one account writes at most about four events per window. Unknown usernames are not recorded: they
have no workspace, and writing them into one would let a stranger append to a customer's chain; the per-address
sign-in rate limit already bounds those guesses. `auth.failed`, `auth.sso-refused` and `fresh-auth.failed` count as failed
authentications.

**Deactivation dating.** SCIM deactivation (`scim.user-deactivated`, and `scim.user-deleted`) is a dated Trail event
with `userId`. The review takes each person's latest such event (a later `scim.user-reactivated` clears it) and flags only
events by a now-deactivated user that come after it (`audit-deactivations.ts`). A person who is inactive without a dated
event (set outside SCIM) is still listed for checking, with that stated. Pin has no administrator deactivation route yet;
when one is added it must write a dated event of the same shape.

## Signature manifestation (Part 11 section 11.50)

Every signed decision renders a block with printed full name, user id, UTC time (plus local time in the viewer's zone, passed
as `tz` and used for display only), meaning, reason and authentication method (password, or SSO step-up with provider,
authentication time and `amr`, noting whether MFA is shown). All fields come from the stored decision, never the request.

Routes: `GET /proposals/:id/signed-record`, `GET /runs/:id/evidence?format=html|pdf`, `GET /audit-reviews/:id/report`; each
takes `?format=pdf` and `?tz=`. Evidence output includes the manifest digest, checkpoint and content digests; the review
report shows the summary, record and chain-head digests and the Trail sign-off event, and states whether the record digest
matches the Trail. Access equals the underlying record (run/proposal access, or QA/admin for reviews). The existing
`evidence.exported` event is written for every evidence render.

**Format choice.** HTML with a print stylesheet is primary: no dependency, no browser in the server image, and "Print to PDF"
gives an archival copy. PDF is also produced with `pdfkit` 0.20.2 (MIT, pure JavaScript, built-in fonts). It is plain layout
from the same stored data. The built-in fonts cover Latin text only.

**What "signed" means here.** The HTML and PDF are renderings of records whose signature is the protected record plus the
hash-chained Trail event. They carry no cryptographic signature of their own; the report shows the digests to compare.

**Deferred: PAdES via `@signpdf` (3.3.0, MIT).** Not implemented because it is not contained: it needs a server signing key
and certificate (new secret handling, rotation, revocation, a trust chain a PDF reader will accept, since a self-signed
certificate shows as untrusted) and an RFC 3161 timestamp authority (an outbound dependency and a trust decision). It would be
added after the owner decides who issues the key. **PDF/A** is out of scope: the archiving path is to convert the PDF with
LibreOffice headless and validate with veraPDF.

## Output watermark (AI Act Art. 50)

Drafts say they are AI-assisted and from where. `watermark.ts` reads the origin from the frozen run (run id, route, model id,
provenance kind, config digest). DOCX: core `description` and keywords, custom properties `PinGeneratedWithAI`, `PinRunId`,
`PinModelRoute`, `PinModelId`, `PinModelProvenanceKind`, `PinConfigDigest`, and a visible footer. Markdown: YAML front matter
under a `pin:` key, stored in the proposal `content` so every path (preview, download, Mac staging fallback) holds the same
bytes. It is applied in `ProposalCreation.create` before the artifact is saved, so the digest, the Trail event and the
reviewer's approval bind the watermarked bytes. A revision replaces an earlier `pin:` block instead of stacking one. Fixture
(`kind: fixture`) records and synthetic source DOCX (`fixtureDocx`) are not drafts and are not marked. A person can remove
the mark after the file is written; it is transparency for honest use, not tamper-proofing.

## Deferred

- Signatures on other decision types (agent, model, use case, schedule, evaluation); they use the same `Signature` shape.
- Recording failed password sign-ins (flood risk above).
- Cryptographic PDF signing and timestamping, PDF/A (above).
- Cross-workspace operator review; the review is per workspace.
