export const digitsOf = (s: string) => s.replace(/\D/g, '');

export function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** ISO 13616 mod-97 over the rearranged string, computed piecewise to stay in safe integers. */
export function ibanValid(iban: string) {
  const s = iban.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  if (s.startsWith('DE') && s.length !== 22) return false;
  let remainder = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) {
    const value = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/**
 * German tax ID (IdNr): 11 digits, no leading zero, exactly one digit repeated (twice or thrice,
 * never three in a row) among the first ten, and an ISO 7064 MOD 11,10 check digit.
 */
export function steuerIdValid(id: string) {
  if (!/^[1-9]\d{10}$/.test(id)) return false;
  const first = id.slice(0, 10);
  const counts = new Map<string, number>();
  for (const d of first) counts.set(d, (counts.get(d) ?? 0) + 1);
  const repeated = [...counts.values()].filter(n => n > 1);
  if (repeated.length !== 1 || repeated[0] > 3 || /(\d)\1\1/.test(first)) return false;
  let product = 10;
  for (const ch of first) {
    let sum = (Number(ch) + product) % 10;
    if (sum === 0) sum = 10;
    product = (sum * 2) % 11;
  }
  const check = 11 - product === 10 ? 0 : 11 - product;
  return check === Number(id[10]);
}
