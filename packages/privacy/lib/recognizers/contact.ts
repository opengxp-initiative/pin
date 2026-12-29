import type { Recognizer } from '../types.ts';
import { digitsOf } from '../checksums.ts';
import { scan } from './shared.ts';

// The local part is bounded (RFC 5321 allows 64): unbounded, a long run without `@` is quadratic.
const email = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

// International (+49 / 0049) or German national (0…) numbers with common separators.
const phone =
  /(?<![\p{L}\p{N}+])(?:\+\d{1,3}|00\d{1,3}|0)[\s./-]?(?:\(0\)[\s./-]?)?\d{2,5}(?:[\s./-]?\d{2,6}){1,3}(?![\p{L}\p{N}])/gu;

export const emailRecognizer: Recognizer = {
  id: 'email',
  recognize: (text, rules) => scan(text, email, rules, { kind: 'email', label: 'email address', confidence: 'high' }),
};

export const phoneRecognizer: Recognizer = {
  id: 'phone',
  recognize: (text, rules) =>
    scan(text, phone, rules, {
      kind: 'phone',
      label: 'phone number',
      confidence: 'medium',
      accept: raw => {
        const n = digitsOf(raw).length;
        const body = raw.trimEnd();
        return n >= 8 && n <= 15 ? { start: 0, end: body.length } : null;
      },
    }),
};
