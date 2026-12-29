# Offline Ink export

Pin retains the JSON evidence and its original Trail proof. An optional Ed25519 issuer packages it as Ink v0.1. The source pin and hashes are in [vendor/ink/pin.json](../../vendor/ink/pin.json). Run `npm run ink:check` to validate the snapshot. Its licences and unmodified TypeScript sources come from the corresponding Ink revision.

## Server downloads

Provide a separate, read-only PKCS#8 private key at `PIN_INK_SIGNING_KEY_FILE`. Keep the witness and admission keys separate. Give reviewers the corresponding public key by an independent channel. Do not rely on the copy inside a download. Restart the server after configuring it.

Append `?format=ink` to the following authorized GET requests under `/api/v1`. The usual permissions, workspace boundaries and private-chat exclusion apply. Without a key, the server refuses Ink downloads. For Pin verification retain the exact embedded JSON at `content/sha256-<subject hex>`. A new run export appends a Trail event and creates a different snapshot. Treat all exports as sensitive.

| Path | Signed records and checks |
| --- | --- |
| `/runs/{id}/evidence` | One agent run and a review per approved or rejected draft. Verifies the Pin attestation, event hashes and all referenced bytes. Missing or altered sources block export. |
| `/admin/iq-oq/reports/{id}` | Factory qualification with requirement IDs and original checks. Incomplete results cannot become passes. Informational observations remain in the JSON. |
| `/audit-reviews/{id}/report` | Periodic review with the QA signer's explicit conclusion, severity-graded deviations, informational observations and due date captured at signing. Older reviews without a conclusion stay readable as HTML and PDF. The stored record must match its signed event. |

The archive subject is the SHA-256 digest of the complete canonical Pin document. The single-entry limit is 64 MiB. A Pin decision made with fresh authentication is review evidence. Ink approval signatures require separate, subject-bound WebAuthn evidence. This issuer has no release authority. Pin records the route identity returned by Tap as a server assertion. It cannot independently establish which weights ran.

## Request an independent signature

Freeze one export and keep its filename and location private. Review the signed evidence and its limitations before seeking approval. In the Ink repository, follow [Request a decision on a frozen file](https://github.com/opengxp-initiative/ink/blob/main/spec/signature-service.md#request-a-decision-on-a-frozen-file). For example, with the authenticated host's tool identity and a policy-approved class, run the following from the Ink root.

```sh
npm run decision:file -- request "$ARCHIVE" "$SYSTEM" "$TOOL_ID" "$CLASS" "Review retained Pin evidence" request.json
npm run decision:file -- check "$ARCHIVE" record.json service-public.pem "$RECORD_DIGEST" "$REQUEST_ID" "$CLASS" "$MEANING"
```

Between those commands, the host submits the request, an authorized person reviews the exact archive and completes Ink's ceremony, and an auditor obtains the decision record. The resulting `approval-signature` covers the entire file. Retain it separately alongside the exact original bytes. The local match checks the service seal and binding. Verify human authentication, policy and the required number of signers independently. A later signature cannot retroactively supply the original issuer with trusted time.

## Issuance time and verification

Server downloads use the issuer's clock. Without independent time, Ink reports `INDETERMINATE` or a stronger finding. The server never calls a timestamp authority for these downloads. The operator-run qualification client can timestamp the **export** of a verified IQ/OQ report. This does not date the underlying events. OpenSSL with timestamp support must be available to the client.

```sh
npm run qualify -- --url "$PIN_URL" --user "$PIN_USER" --password-file "$PASSWORD_FILE" \
  --anchor-public-key "$PIN_WITNESS_PUBLIC" --ink-key "$EXPORT_SIGNER_FILE" \
  --ink-tsa "$TSA_HTTPS_URL" --ink-tsa-ca "$TSA_CA_FILE" --ink-tsa-digest "$TSA_CA_DER_DIGEST"
gxp-ink verify "$ARCHIVE" --trust-root "$EXPORT_PUBLIC_KEY"
```

The CA digest has the form `sha256:<lowercase hex>` over DER. Supply all three timestamp options together or omit them. The client sends an imprint to the configured endpoint and checks the signed response. Timestamp failure stops issuance. Review the qualification verdict separately from verifier integrity. A signed report can accurately describe failed checks.

For an offline interoperability check, set `INK_GXP_BIN` to the independently built verifier and run `node --import tsx --test tests/ink-export.test.ts`. The test generates a private, disposable timestamp authority, checks all three record families and exercises the wrong root, missing time and an overdue review. It never uses an external time service.
