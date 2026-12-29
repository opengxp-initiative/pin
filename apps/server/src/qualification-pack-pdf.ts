import PDFDocument from 'pdfkit';
import type { RecordData } from './store.ts';
import { sectionLabels } from './annex22.ts';

const margin = 48;
const grey = '#6e6e73';
const ink = '#1c1c1e';

/**
 * PDF rendering of a qualification pack, drawn with pdfkit like the other PDF records. Metadata dates come from the
 * manifest (and pdfkit derives the file ID from them), so the same manifest gives the same bytes and verification can
 * recompute it. Pure JavaScript; no browser is involved.
 */
export function renderPackPdf(manifest: RecordData, manifestDigest: string): Promise<Buffer> {
  const at = new Date(manifest.generatedAt ?? 0);
  const doc = new PDFDocument({
    size: 'A4',
    margin,
    info: {
      Title: `Qualification pack ${manifest.usecase?.id ?? ''}`,
      Creator: 'Pin',
      Producer: 'Pin',
      CreationDate: at,
      ModDate: at,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>(resolve => doc.on('end', () => resolve(Buffer.concat(chunks))));
  writePack(new PdfWriter(doc), manifest, manifestDigest);
  doc.end();
  return done;
}

function writePack(w: PdfWriter, manifest: RecordData, manifestDigest: string) {
  const versions: RecordData[] = manifest.versions ?? [];
  const subject = versions.find(v => v.version === manifest.usecase?.approvedVersion) ?? versions.at(-1) ?? {};
  w.line('PIN USE-CASE QUALIFICATION PACK', { size: 8, color: grey });
  w.line(subject.name ?? manifest.usecase?.id, { size: 18, bold: true });
  w.line(`Use case ${manifest.usecase?.id} · approved version ${manifest.usecase?.approvedVersion ?? 'none'}`, {
    color: grey,
  });
  w.line(`Generated ${manifest.generatedAt} by ${manifest.generatedBy}`, { color: grey });
  w.line(`Manifest SHA-256 ${manifestDigest}`, { color: grey, size: 8 });
  w.line(`Trail checkpoint ${manifest.checkpoint?.seq ?? '-'} ${manifest.checkpoint?.hash ?? ''}`, {
    color: grey,
    size: 8,
  });
  if (manifest.legacy) w.line('The approved version predates Annex 22 fields and is not qualified.');
  if (manifest.waivers?.length) {
    w.heading(`WAIVERS: ${manifest.waivers.length} test set(s) were not reviewed`);
    for (const x of manifest.waivers)
      w.line(
        `${x.route} v${x.revisionVersion} · test set ${x.testsetId} · waived by ${x.waivedBy} at ${x.createdAt} · reason: ${x.reason}`,
      );
  }
  w.heading(`Annex 22 record (version ${subject.version ?? '-'})`);
  for (const [key, label] of Object.entries(sectionLabels))
    w.line(`${label}: ${flatten(subject.annex22?.[key]) || 'missing'}`);
  w.heading('Version history and approvals');
  for (const v of versions)
    w.line(
      `v${v.version} ${v.status} · proposed by ${v.proposedBy}: ${v.reason}${v.decidedBy ? ` · decided by ${v.decidedBy} at ${v.decidedAt}: ${v.decisionReason}` : ''}`,
    );
  w.heading('Bound model provenance');
  for (const m of manifest.models ?? [])
    w.line(
      `${m.route} v${m.version} ${m.status}${m.current ? ' (current)' : ''} · ${m.modelId} · ${m.location} · ${m.provenanceKind}: ${m.provenance}`,
    );
  w.heading('Frozen test sets');
  for (const t of manifest.testsets ?? [])
    w.line(`${t.name} · ${t.cases?.length ?? 0} cases · frozen ${t.frozenAt} · ${t.digest}`);
  w.heading('Results against acceptance criteria');
  for (const r of manifest.results ?? [])
    w.line(
      `${r.testsetName} on ${r.revisionId}: ${String(r.verdict).toUpperCase()} · config ${r.configDigest} · ${criteriaText(r)}`,
    );
  w.heading('Result reviews (second person)');
  for (const r of manifest.reviews ?? [])
    w.line(
      `${r.reviewedBy} at ${r.createdAt} · meaning: ${r.meaning} · result ${r.resultId} (${r.verdict}) · reason: ${r.reason}`,
    );
  w.heading('Reassessment triggers');
  for (const t of manifest.openTriggers ?? []) w.line(`${t.trigger} (${t.status}): ${t.detail}`);
  w.heading('Trail references');
  for (const e of manifest.trail ?? [])
    w.line(`${e.seq} ${e.type} · ${e.actorId} · ${e.createdAt} · ${e.hash}`, { size: 7 });
  w.heading('Limitations');
  for (const l of manifest.limitations ?? []) w.line(`- ${l}`);
}

/** Top-to-bottom text; pdfkit wraps lines (splitting long digests) and breaks pages. */
class PdfWriter {
  constructor(private doc: PDFKit.PDFDocument) {}

  heading(text: string) {
    this.doc.moveDown(0.8);
    this.line(text, { size: 12, bold: true });
  }

  line(text: unknown, options: { size?: number; bold?: boolean; color?: string } = {}) {
    this.doc
      .font(options.bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(options.size ?? 9)
      .fillColor(options.color ?? ink)
      .text(winAnsi(String(text ?? '')), { lineGap: 1.5 });
  }
}

// Standard PDF fonts only encode WinAnsi; anything else becomes '?'.
const winAnsiExtras = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function winAnsi(text: string) {
  return [...text]
    .map(ch => {
      const code = ch.charCodeAt(0);
      if (ch === '\t' || ch === '\n' || ch === '\r') return ' ';
      return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || winAnsiExtras.has(ch) ? ch : '?';
    })
    .join('');
}

function criteriaText(result: RecordData) {
  return (result.criteria ?? [])
    .map((c: RecordData) => `${c.metric} ${c.value ?? 'n/a'} vs ${c.threshold} ${c.passed ? 'met' : 'not met'}`)
    .join('; ');
}

function flatten(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(flatten).join('; ');
  if (typeof value === 'object')
    return Object.entries(value as RecordData)
      .map(([key, item]) => `${key} ${flatten(item)}`)
      .join(', ');
  return String(value);
}
