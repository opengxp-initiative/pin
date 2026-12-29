import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ResolvedModelRoute } from '@pin/core';
import { TicketSigner, type EngineAttempt } from '@pin/runtime-pi';

/**
 * Issues the signed admission ticket for each admitted model attempt (docs/architecture/admission-tickets.md).
 * Called only after the attempt is admitted: reserved in the budget ledger for a priced route, recorded as
 * `model.attempt` otherwise. The key comes from PIN_ADMISSION_KEY_FILE; without it a per-process key is generated,
 * which is enough for in-process dispatch but not for a separate egress gateway (that needs the public key).
 */
export class AdmissionTickets {
  constructor(
    readonly signer: TicketSigner,
    readonly source: 'file' | 'ephemeral',
  ) {}

  get keyId() {
    return this.signer.keyId;
  }

  get publicPem() {
    return this.signer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }

  /**
   * `maxTokens` is the server's own frozen output cap, not the engine's claim. The body bound is the input bound the
   * reservation priced: UTF-8 bytes never undercount tokens, so a body within it cannot bill more input than reserved.
   */
  issue(attempt: EngineAttempt, route: ResolvedModelRoute, admitted: { maxTokens: number; reservation: boolean }) {
    return {
      ticket: this.signer.issue({
        run: attempt.runId,
        attempt: attempt.id,
        turn: attempt.turn,
        reservation: admitted.reservation ? attempt.id : null,
        route,
        maxTokens: admitted.maxTokens,
        maxBodyBytes: attempt.inputTokensBound,
      }),
    };
  }
}

export function ephemeralAdmissionTickets() {
  return new AdmissionTickets(new TicketSigner(generateKeyPairSync('ed25519').privateKey), 'ephemeral');
}

export async function loadAdmissionTickets(env: NodeJS.ProcessEnv) {
  const file = env.PIN_ADMISSION_KEY_FILE;
  if (!file) return ephemeralAdmissionTickets();
  const pem = await readFile(file, 'utf8').catch(() => {
    throw configError('PIN_ADMISSION_KEY_FILE cannot be read');
  });
  return new AdmissionTickets(new TicketSigner(parseKey(pem)), 'file');
}

function parseKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Never echo the file: it is a private key.
    throw configError('PIN_ADMISSION_KEY_FILE is not a PEM private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw configError('PIN_ADMISSION_KEY_FILE must hold an Ed25519 key');
  return key;
}

const configError = (message: string) => Object.assign(new Error(message), { statusCode: 500 });
