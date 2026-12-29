import type { Recognizer } from '../types.ts';
import { digitsOf, ibanValid, luhn } from '../checksums.ts';
import { scan } from './shared.ts';

const iban = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]{4}){2,7}(?: ?[A-Za-z0-9]{1,3})?(?![A-Za-z0-9])/g;
const card = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

export const ibanRecognizer: Recognizer = {
  id: 'iban',
  recognize: (text, rules) =>
    scan(text, iban, rules, {
      kind: 'iban',
      label: 'IBAN',
      confidence: 'high',
      accept: raw => {
        // A trailing word can be swallowed as extra groups; shorten until the checksum holds.
        let end = raw.length;
        while (end > 15) {
          if (ibanValid(raw.slice(0, end))) return { start: 0, end };
          const cut = raw.lastIndexOf(' ', end - 1);
          if (cut < 0) return null;
          end = cut;
        }
        return null;
      },
    }),
};

export const cardRecognizer: Recognizer = {
  id: 'card',
  recognize: (text, rules) =>
    scan(text, card, rules, {
      kind: 'card',
      label: 'payment card number',
      confidence: 'high',
      accept: raw => {
        const digits = digitsOf(raw);
        return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? { start: 0, end: raw.length } : null;
      },
    }),
};
