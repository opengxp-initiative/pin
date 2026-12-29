# Pin TypeScript SDK

The SDK is generated from [`docs/api/openapi.json`](../../docs/api/openapi.json). Regenerate it with `node --experimental-strip-types scripts/generate-sdk.ts`; check it with `node --experimental-strip-types scripts/generate-sdk.ts --check`. The generated `operationRoutes` and `OperationId` exports provide route metadata for a generic facade; `PinClient.request()` is the typed low-level call.

```ts
import { PinClient } from '@pin/sdk';

const pin = new PinClient(process.env.PIN_API_URL!, process.env.PIN_API_TOKEN!);
const run = await pin.createRun({
  mode: 'chat',
  model: 'local',
  preset: 'general',
  input: 'Summarize this synthetic fixture.'
});
```

The token is an opaque bearer credential supplied by the caller. It can be a user session token or an independent scoped API identity token. The SDK does not accept actor IDs as authority. The private demo API does not provide OAuth, OIDC, SSO, or user delegation.

The compatible inference endpoint covers intercepted inference calls through Pin's model policy, budget, run, and trail controls. It does not observe independent third-party retrieval, file changes, approvals, or business actions. Those operations need Pin APIs or another trusted event-producing integration. Its presence does not certify a workflow or make it compliant by changing a base URL.

The `/v1/models`, `/v1/chat/completions`, and `/api/v1/webhooks` operations are marked planned in OpenAPI until the server routes are implemented. Chat completions support plain-text `system`, `user`, and `assistant` messages; no tools or JSON mode are part of this initial contract. Streaming is an optional server capability; the typed SDK currently exposes non-streaming responses.
