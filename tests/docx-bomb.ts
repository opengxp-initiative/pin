import { crc32, createDeflateRaw } from 'node:zlib';
import JSZip from 'jszip';
import { fixtureDocx } from '../apps/server/src/documents.ts';

type Entry = { name: string; data: Buffer; size: number; crc: number; method: number };

/**
 * A real DOCX whose word/document.xml is replaced by `inflatedMb` of one repeated character: a few hundred KB on the
 * wire, far more when inflated. With `lie`, the zip headers declare a tiny uncompressed size, as a hostile file would.
 */
export async function docxBomb(inflatedMb: number, lie = false) {
  const base = await JSZip.loadAsync(await fixtureDocx('Synthetic bomb'));
  const entries: Entry[] = [];
  for (const name of Object.keys(base.files).filter(n => !base.files[n].dir && n !== 'word/document.xml')) {
    const data = await base.file(name)!.async('nodebuffer');
    entries.push({ name, data, size: data.length, crc: crc32(data), method: 0 });
  }
  entries.push(await deflatedDocument(inflatedMb * 1024 * 1024));
  return zip(entries, lie);
}

async function deflatedDocument(bytes: number): Promise<Entry> {
  const head = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>',
  );
  const tail = Buffer.from('</w:t></w:r></w:p></w:body></w:document>');
  const chunk = Buffer.alloc(1024 * 1024, 'A');
  const deflate = createDeflateRaw({ level: 9 });
  const out: Buffer[] = [];
  deflate.on('data', d => out.push(d));
  const done = new Promise(resolve => deflate.on('end', resolve));
  let crc = crc32(head);
  deflate.write(head);
  for (let written = 0; written < bytes; written += chunk.length) {
    crc = crc32(chunk, crc);
    if (!deflate.write(chunk)) await new Promise(resolve => deflate.once('drain', resolve));
  }
  crc = crc32(tail, crc);
  deflate.end(tail);
  await done;
  const size = head.length + Math.ceil(bytes / chunk.length) * chunk.length + tail.length;
  return { name: 'word/document.xml', data: Buffer.concat(out), size, crc, method: 8 };
}

function zip(entries: Entry[], lie: boolean) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const size = lie && e.method === 8 ? 1000 : e.size;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(e.method, 10);
    dir.writeUInt32LE(e.crc, 16);
    dir.writeUInt32LE(e.data.length, 20);
    dir.writeUInt32LE(size, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, name, e.data);
    central.push(dir, name);
    offset += 30 + name.length + e.data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
