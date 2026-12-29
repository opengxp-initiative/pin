import { createCanvas } from '@napi-rs/canvas';
import { deflateSync } from 'node:zlib';

const width = 1275; // letter page at 150 dpi
const height = 1650;

// A synthetic scan: every page is one grayscale raster of rendered text and carries no text layer.
export function scannedPdf(pages: string[][]): Buffer {
  const images = pages.map(lines => deflateSync(renderGray(lines)));
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (data: string | Buffer) => {
    const buffer = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    parts.push(buffer);
    size += buffer.length;
  };
  const object = (n: number, body: string, stream?: Buffer) => {
    offsets[n] = size;
    push(`${n} 0 obj\n${body}`);
    if (stream) {
      push('\nstream\n');
      push(stream);
      push('\nendstream');
    }
    push('\nendobj\n');
  };
  push('%PDF-1.4\n');
  const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  images.forEach((image, i) => {
    const page = 3 + i * 3;
    const draw = Buffer.from(`q 612 0 0 792 0 0 cm /Im0 Do Q`);
    object(
      page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 ${page + 1} 0 R >> >> /Contents ${page + 2} 0 R >>`,
    );
    object(
      page + 1,
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>`,
      image,
    );
    object(page + 2, `<< /Length ${draw.length} >>`, draw);
  });
  const count = 3 + pages.length * 3;
  const xref = size;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

function renderGray(lines: string[]): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#000';
  context.font = '44px sans-serif';
  lines.forEach((line, i) => context.fillText(line, 100, 160 + i * 80));
  const rgba = context.getImageData(0, 0, width, height).data;
  const gray = Buffer.alloc(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4];
  return gray;
}
