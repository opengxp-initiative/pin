// Optional server-local CPU backend. Loaded only for enabled workspaces, never from a network address.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

const labels = [
  'person',
  'organization',
  'email',
  'phone number',
  'address',
  'date',
  'bank account',
  'credit card',
  'ID number',
  'URL',
  'IP address',
  'money',
  'password',
];
const kinds = ['person', 'organization', 'email', 'phone', 'address'];

async function asset(dir, name, digest) {
  const data = await readFile(join(dir, name));
  if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error('Invalid GLiNER asset');
  return data;
}

export async function loadDetector(directory) {
  const tokenizer = await asset(
    directory,
    'tokenizer.json',
    '914bd3c8fb7b525af9e23b60d0ec7b1248ddb2b99014efd9c02ebeb022f8cab7',
  );
  const encode = unigram(JSON.parse(tokenizer).model.vocab);
  const prompt = [1, ...labels.flatMap(label => [250103, ...label.split(' ').flatMap(encode)]), 250104];
  const weights = await asset(
    directory,
    'model_q4.onnx',
    '61b3eb400693ab2a37764d3f5b2c898fbd7e192b7931f546fd3585fc15b9e8c1',
  );
  const session = await InferenceSession.create(weights, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 3,
    logSeverityLevel: 4,
    extra: { session: { intra_op: { allow_spinning: '0' } } },
  });
  return async (text, signal) => {
    const words = Array.from(text.matchAll(/[\p{L}\p{N}_]+(?:[-_][\p{L}\p{N}_]+)*|[^\p{L}\p{N}_\s]/gu));
    const hits = [];
    for (let start = 0; start < words.length;) {
      signal.throwIfAborted();
      const ids = [...prompt],
        mask = prompt.map(() => 0);
      let end = start;
      while (end < words.length && end - start < 200) {
        const word = words[end][0];
        if (word.length > 500) throw new Error('Word too long');
        const tokens = encode(word);
        if (ids.length + tokens.length > 480) break;
        ids.push(...tokens);
        mask.push(end - start + 1, ...tokens.slice(1).map(() => 0));
        end++;
      }
      if (end === start) throw new Error('Word too long');
      ids.push(2);
      mask.push(0);
      const slice = words.slice(start, end);
      const { logits } = await session.run(tensors(ids, mask, slice.length));
      try {
        collect(hits, logits.data, slice);
      } finally {
        logits.dispose();
      }
      if (end === words.length) break;
      start = Math.max(start + 1, end - 16);
    }
    return hits;
  };
}

function collect(hits, scores, words) {
  if (scores.length !== words.length * 12 * labels.length) throw new Error('Invalid logits');
  for (let i = 0; i < words.length * 12; i++) {
    const first = words[Math.floor(i / 12)],
      last = words[Math.floor(i / 12) + (i % 12)];
    if (!last) continue;
    for (const [k, kind] of kinds.entries()) {
      const logit = scores[i * labels.length + k];
      if (!Number.isFinite(logit)) throw new Error('Invalid score');
      const score = 1 / (1 + Math.exp(-logit));
      if (score >= 0.1) hits.push({ kind, start: first.index, end: last.index + last[0].length, score });
      if (hits.length > 10000) throw new Error('Too many results');
    }
  }
}

function tensors(ids, mask, n) {
  const tensor = (data, shape = [1, data.length]) => new Tensor('int64', BigInt64Array.from(data, BigInt), shape);
  const indices = [],
    valid = new Uint8Array(n * 12);
  for (let i = 0; i < n * 12; i++) {
    const a = Math.floor(i / 12),
      b = a + (i % 12);
    valid[i] = Number(b < n);
    indices.push(b < n ? a : 0, b < n ? b : 0);
  }
  return {
    input_ids: tensor(ids),
    attention_mask: tensor(ids.map(() => 1)),
    words_mask: tensor(mask),
    text_lengths: tensor([n]),
    span_idx: tensor(indices, [1, n * 12, 2]),
    span_mask: new Tensor('bool', valid, [1, n * 12]),
  };
}

// Same unigram search and prompt as the Mac adapter. Never split a surrogate pair.
function unigram(vocab) {
  const table = new Map();
  let width = 0;
  vocab.forEach(([key, score], id) => {
    table.set(key, { id, score });
    width = Math.max(width, key.length);
  });
  return word => {
    const chars = Array.from('▁' + word.normalize('NFKC'));
    const best = Array(chars.length + 1).fill(-Infinity),
      prev = [],
      ids = [];
    best[0] = 0;
    for (let i = 0; i < chars.length; i++) {
      let key = '';
      for (let j = i + 1; j <= chars.length && j <= i + width; j++) {
        key += chars[j - 1];
        const token = table.get(key);
        if (!token && j > i + 1) continue;
        const value = best[i] + (token?.score ?? -100);
        if (value > best[j]) {
          best[j] = value;
          prev[j] = i;
          ids[j] = token?.id ?? 3;
        }
      }
    }
    const result = [];
    for (let i = chars.length; i; i = prev[i]) result.push(ids[i]);
    return result.reverse();
  };
}
