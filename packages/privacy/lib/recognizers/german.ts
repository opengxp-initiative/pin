import type { Recognizer } from '../types.ts';
import { digitsOf, steuerIdValid } from '../checksums.ts';
import { scan } from './shared.ts';

const taxId = /(?<![\p{L}\p{N}])\d{2}[ ]?\d{3}[ ]?\d{3}[ ]?\d{3}(?![\p{L}\p{N}])/gu;
// Rentenversicherungsnummer: area (2), birth date (6), first letter of birth name, serial (2), check digit.
const social = /(?<![\p{L}\p{N}])\d{2}[ ]?\d{6}[ ]?[A-Z][ ]?\d{3}(?![\p{L}\p{N}])/gu;

export const taxIdRecognizer: Recognizer = {
  id: 'tax-id',
  recognize: (text, rules) =>
    scan(text, taxId, rules, {
      kind: 'tax-id',
      label: 'German tax ID',
      confidence: 'medium',
      accept: raw => (steuerIdValid(digitsOf(raw)) ? { start: 0, end: raw.length } : null),
    }),
};

// Shape only: the check digit is not verified, so confidence is low.
export const socialSecurityRecognizer: Recognizer = {
  id: 'social-security',
  recognize: (text, rules) =>
    scan(text, social, rules, { kind: 'social-security', label: 'social security number', confidence: 'low' }),
};
