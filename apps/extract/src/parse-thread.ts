import { parentPort, workerData } from 'node:worker_threads';
import { parse } from './parse.ts';
import { Refusal } from './types.ts';

// Entry of one parse thread. It receives the bytes and limits, answers once and is then terminated.
const { format, bytes, limits } = workerData;
parse(format, bytes, limits).then(
  result => parentPort!.postMessage({ ok: true, result }),
  error => parentPort!.postMessage({ ok: false, code: error instanceof Refusal ? error.code : 'unreadable' }),
);
