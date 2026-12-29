// Content encryption at rest: per-conversation data keys under a key-encryption key (KEK). See
// docs/architecture/content-encryption.md. The sealed format and the key contexts are stored data: never change them.
export { ContentCrypto, isSealed, type Erasure, type Opened, type Sealed, type TrailWriter } from './lib/crypto.ts';
