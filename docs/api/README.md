# Public API contract

[`openapi.json`](openapi.json) is the public OpenAPI 3.1 contract. SDK operations and exported TypeScript shapes are generated from that file with `scripts/generate-sdk.ts`.

The current server routes cover session login, `me`, conversations, runs/events/cancel, document sources and analysis, proposals, assigned review queues and decisions, command status/receipts, policy/budget, devices/grants, trail/evidence, fixture apps, use cases with Annex 22 records, frozen test sets, qualification runs, second-person result reviews, model change control and qualification packs ([use-case qualification](../architecture/use-case-qualification.md)), aggregate evaluation, user-authorized client delegation, the compatible inference gateway, and fixture webhooks with delivery status. The contract requires a reason for policy updates. Requests use JSON and bearer credentials. Callers may supply a session token, an independent scoped API identity token, or the short-lived token returned when a user explicitly delegates selected scopes to an API client. Every request derives actor and authority from the validated credential. OAuth/OIDC and SSO are not implemented.

The shared error envelope is `{ "error": string, "code": string, "requestId": string }`. For responses following this contract, the SDK exposes typed details through `PinApiError.error` and preserves the original response as `payload`.

The live compatibility gateway is bounded to plain text system/user/assistant messages and intercepted inference; it exposes no tools. It accepts at most 30 messages and 12,000 combined role-prefixed characters, with an optional output token cap. It supports JSON completions and bounded SSE. Its records cover inference routed through Pin's model policy, run, budget, and trail. They do not audit independent third-party file changes, retrieval, approvals, or business actions. Those actions require Pin APIs or a trusted integration emitting records. A compatible base URL alone provides no compliance guarantee.

Webhooks currently accept only the owned `fixture` destination and the event types in OpenAPI. Creation returns an ID and a signing secret (`whsec_` + base64); list responses omit the secret. The durable delivery outbox retries a bounded number of times and exposes delivery status to administrators. No caller-supplied destination URL is fetched.

### Receiving webhooks

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com/). Each request carries `webhook-id` (the delivery id, identical on every retry), `webhook-timestamp` (Unix seconds) and `webhook-signature`, plus `x-pin-subscription`. The signature header is one or more space-separated entries `v1,<base64>`, where each is the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<raw body>` keyed with the base64-decoded part of a `whsec_` secret.

- Verify the raw body, accept the delivery only if any entry matches any secret you hold, and reject timestamps more than five minutes from your clock.
- Delivery is at-least-once: a retry, or a delivery whose acknowledgement was lost, arrives again with the same `webhook-id`. Deduplicate on it. A 2xx response acknowledges; anything else is retried with backoff, three attempts in all.
- Rotate with `POST /api/v1/webhooks/{id}/rotate-secret` (administrator session, reason, fresh authentication, optional `overlapHours`, default 24). The response carries the new secret once. Until the overlap ends, every delivery carries a signature for both secrets, so receivers can switch at any time inside the window; the rotation is a Trail event without the secret.
- The SDK ships a verifier, `verifyWebhook(secrets, headers, rawBody)` from `@pin/sdk/webhook`, and a runnable receiver in `packages/sdk/examples/webhook-receiver.ts`.
- Breaking change from the earlier private-demo format: the headers were `x-pin-delivery`, `x-pin-timestamp` and `x-pin-signature` (hex HMAC over `timestamp.deliveryId.body`). Those are gone. Subscriptions created before the change keep their old bare secret; Pin uses it as a raw UTF-8 key in the new scheme, so verification works only if the receiver does the same. Rotate such a subscription once to get a standard `whsec_` secret.

The SDK example uses synthetic text and the `local` model route. It requires a configured local/company endpoint and scoped API token; it makes no paid provider request by default. A successful run exercises the run and event APIs only. The SDK includes the implemented delegation endpoints, which intersect the user's and API client's scopes and can be revoked; delegated end-to-end workflow coverage still depends on which operations the server exposes to those scopes.

Controlled inference is admitted once per run, retaining the input and source snapshot. Create a new run for another attempt. New webhook subscriptions start at their recorded creation cursor. Evidence verification compares complete retained events, checks artifact bytes and requires a manifest digest recorded by the server at export.

Run events can be followed with `GET /api/v1/runs/{id}/events/stream` (Server-Sent Events). Each message carries `id: <seq>`, `event: <type>` and the JSON event as `data`; resume with `Last-Event-ID` or `?after=`. The server rechecks the credential every few seconds and ends the stream with a final `event: error` when authority is revoked, caps streams at 4 per credential and 10 minutes each, and closes after a terminal run status. The SDK exposes it as `PinClient.streamRunEvents(runId, { after, signal })`, using `fetch` because `EventSource` cannot send bearer headers. `GET /api/v1/trail` is paged with `after` and `limit` (max 500). Admins see only governance events of other actors there, without free-text fields; every user sees their own events.

**Workspace header.** A client may send `X-Pin-Workspace: <workspace id>` to name the workspace it shows. When it differs from the workspace of the session, the request is refused with 409 and `code: "PIN_WORKSPACE_MISMATCH"` before it runs. `/api/v1/auth/*`, `GET /api/v1/me` and `GET /api/v1/me/workspaces` are exempt, and requests without the header are unaffected. The web console sends it so a tab cannot act on a workspace another tab switched the shared session to.

A request with an `Idempotency-Key` that succeeds, or fails with a conflict (409, 410, 412), replays that result for the same key and payload; the same key with a different payload is refused with 409. Any other 4xx (400, 401, 402, 403, 404, 413, 422, 429 and so on) changed nothing, so it frees the key: a corrected request may reuse it. While a request is running, a retry with its key gets 409. A 5xx or unknown failure leaves the key pending and its outcome uncertain.

## Short-lived application access

Supply the original workspace API key as the generated SDK's bearer credential. Call `issueAppToken({ grant_type: 'client_credentials', scope: 'runs:read' })` and give the returned access token to the worker. Limit its space-separated scopes to the immediate job. The token lifetime is at most five minutes and never exceeds the remaining parent lifetime.

For a delegated job, the same client calls `issueAppToken` with grant type `urn:ietf:params:oauth:grant-type:token-exchange`, the delegation bearer as `subject_token`, subject type `urn:ietf:params:oauth:token-type:access_token` in `subject_token_type`, and explicit `scope`. The user must have granted that client the requested scopes in the same workspace. Human sessions cannot be exchanged. The client cannot exchange a derived token again.

Both `POST /api/v1/auth/token` and `POST /api/v1/auth/revoke` accept JSON or form data. HTTP Basic uses the API actor ID and its key over TLS. To end access early call `revokeAppToken({ token: access_token })` with the original client credential. Revocation is idempotent and discloses no details of unrelated tokens. Pin rechecks client and delegation authority at authentication and dispatch. Issuance and revocation are recorded by a separate issuance ID. Keep tokens out of URLs and logs.

A browser session cookie cannot authorize either operation. The access overview reports the standing key's expiry. The retention worker removes expired tokens in bounded batches. Legal holds still apply. The append-only issuance and revocation events remain available.

A security area delegate can inspect identity providers. Only full administrators may change provider trust, issue sign-in invitations to administrators or change an administrator's sign-in address.

## Check a Tap integration

With dependencies prepared in both repositories, run `PIN_TEST_TAP_ROOT=../tap node --import tsx --test tests/tap-interop.test.ts` from Pin. Only set this variable to a trusted checkout. The test imports Tap's reference node, listens on an ephemeral loopback port and uses synthetic responses. Both engines exercise new and restored conversations. A wrong model or a mismatched configured item must release no text and settle the attempt once. The test skips when the variable is absent.
