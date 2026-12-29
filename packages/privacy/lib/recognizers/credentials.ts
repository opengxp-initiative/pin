import type { Finding, Recognizer } from '../types.ts';

// Keep the field name for context. A pasted header or unterminated quoted value can contain spaces.
const patterns = [
  /\b(?:authorization|proxy-authorization|cookie|set-cookie)[ \t]*:[ \t]*([^\r\n]+)/dgi,
  /\bbearer[ \t]+([a-z0-9._~+\/-]{4,}=*)/dgi,
  /(?<![\p{L}\p{N}])(?:password|passwd|passwort|pwd|passphrase|api[ _-]?key|(?:access|refresh|auth|session)[ _-]?token|token|client[ _-]?secret)["']?[ \t]*[:=][ \t]*("(?:\\[^\r\n]|[^"\\\r\n])*(?:"|$)|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|$)|[^\s,;]+)/dgimu,
  /\b((?:gh[pousr]_|github_pat_|sk-|glpat-|xox[baprs]-|hf_|npm_)[a-zA-Z0-9_-]{16,})/dg,
  /\b(eyJ[a-zA-Z0-9_-]{3,}\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/dg,
  /(-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$))/dg,
];

export const credentialRecognizer: Recognizer = {
  id: 'secret',
  recognize(text) {
    const found: Finding[] = [];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (match[1].trim() === '[SECRET]') continue;
        const [start, end] = match.indices![1];
        found.push({ kind: 'secret', start, end, confidence: 'high', action: 'mask', label: 'credential' });
      }
    }
    return found;
  },
};
