import { inflateRawSync } from 'node:zlib';
import type { Limits } from './config.ts';
import { Refusal } from './types.ts';

const endOfDirectory = 0x06054b50;
const directoryEntry = 0x02014b50;
const localHeader = 0x04034b50;

/**
 * Zip-bomb refusal before mammoth inflates anything. Reads the central directory and refuses too many entries,
 * ZIP64, unknown compression and any layout in which mammoth's reader would use a different directory; then
 * inflates every entry with a hard output cap, so the real uncompressed total (not the declared one, which can lie)
 * must stay under the limit. Inflated bytes are discarded at once. This bounds the off-heap memory that the parse
 * thread's heap limit does not cover.
 */
export function checkZipDirectory(raw: Uint8Array, limits: Limits) {
  const view = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const end = findEndOfDirectory(view);
  const entries = view.readUInt16LE(end + 10);
  const size = view.readUInt32LE(end + 12);
  const offset = view.readUInt32LE(end + 16);
  // Any saturated field sends the DOCX reader (JSZip) to a ZIP64 directory that this guard never reads.
  const saturated = [4, 6, 8, 10].some(field => view.readUInt16LE(end + field) === 0xffff);
  if (saturated || size === 0xffffffff || offset === 0xffffffff) throw new Refusal('unsupported_type');
  if (entries > limits.maxZipEntries) throw new Refusal('too_large');
  // The guard must check the directory the reader will use. JSZip shifts every offset when the directory does not
  // end at the end record, and reads entries until their signature stops, whatever the declared count says. So the
  // declared entries must fill the directory exactly, and the directory must end where the end record begins.
  if (offset + size !== end) throw new Refusal('unreadable');
  let at = offset;
  let inflated = 0;
  for (let i = 0; i < entries; i++) {
    if (at + 46 > view.length || view.readUInt32LE(at) !== directoryEntry) throw new Refusal('unreadable');
    if (view.readUInt32LE(at + 24) > limits.maxInflatedBytes) throw new Refusal('too_large');
    inflated += entrySize(view, at, limits.maxInflatedBytes - inflated);
    at += 46 + view.readUInt16LE(at + 28) + view.readUInt16LE(at + 30) + view.readUInt16LE(at + 32);
  }
  if (at !== end) throw new Refusal('unreadable');
}

/** Actual uncompressed size of one entry, refusing as soon as it would exceed what is left of the budget. */
function entrySize(view: Buffer, entry: number, budget: number) {
  const method = view.readUInt16LE(entry + 10);
  const compressed = view.readUInt32LE(entry + 20);
  const local = view.readUInt32LE(entry + 42);
  if (compressed === 0xffffffff || local === 0xffffffff) throw new Refusal('unsupported_type');
  if (local + 30 > view.length || view.readUInt32LE(local) !== localHeader) throw new Refusal('unreadable');
  const start = local + 30 + view.readUInt16LE(local + 26) + view.readUInt16LE(local + 28);
  if (start + compressed > view.length) throw new Refusal('unreadable');
  const data = view.subarray(start, start + compressed);
  if (method === 0) {
    if (compressed > budget) throw new Refusal('too_large');
    return compressed;
  }
  if (method !== 8) throw new Refusal('unsupported_type');
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(1, budget) }).length;
  } catch (error: any) {
    throw new Refusal(
      error?.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError ? 'too_large' : 'unreadable',
    );
  }
}

function findEndOfDirectory(view: Buffer) {
  // The record is 22 bytes plus a comment of at most 65,535 bytes at the very end of the file.
  for (let at = view.length - 22; at >= Math.max(0, view.length - 22 - 0xffff); at--)
    if (view.readUInt32LE(at) === endOfDirectory) return at;
  throw new Refusal('unreadable');
}
