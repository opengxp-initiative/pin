// Pure helpers for the email delivery log. No DOM imports, so the node tests can load this file.
import type { AdminChange } from './adminChange.ts';

export interface Delivery {
  id: string;
  category: string;
  status: string;
  attempts: number;
  error: string | null;
  createdAt: string;
  to?: string;
  resendOf?: string | null;
  resentAs?: string | null;
}

/** The server resends an uncertain delivery once; a replaced one only points to its replacement. */
export const canResend = (delivery: Delivery) => delivery.status === 'uncertain' && !delivery.resentAs;

export const resendChange = (delivery: Delivery): AdminChange => ({
  method: 'POST',
  path: `/admin/email/deliveries/${delivery.id}/resend`,
  label: `Resend the ${delivery.category} email to ${delivery.to ?? 'the recipient'}`,
  body: {},
  notice: 'Email queued as a new delivery. The original stays marked uncertain.',
});
