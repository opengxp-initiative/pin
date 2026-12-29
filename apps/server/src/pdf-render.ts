import PDFDocument from 'pdfkit';
import type { FastifyReply } from 'fastify';
import { authMethod, signatureOf, when, type Signature } from './evidence-render.ts';
import type { RecordData } from './store.ts';

/**
 * PDF twins of the HTML records, drawn with pdfkit (pure JavaScript, built-in fonts, no browser). The text is the same
 * stored data; layout is plain on purpose. This is not PDF/A and carries no digital signature: archive by converting
 * with LibreOffice headless and checking with veraPDF, and see docs/architecture/audit-review-and-signatures.md.
 */
type Block =
  | { h: string }
  | { p: string }
  | { kv: [string, string][] }
  | { table: string[][] }
  | { signature: Signature; zone: string };

export const sendPdf = (reply: FastifyReply, pdf: Buffer) => reply.type('application/pdf').send(pdf);

export function renderPdf(title: string, blocks: Block[]): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: title, Creator: 'Pin' } });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>(resolve => doc.on('end', () => resolve(Buffer.concat(chunks))));
  doc.font('Helvetica-Bold').fontSize(16).text(title).moveDown(0.5);
  for (const block of blocks) draw(doc, block);
  doc.end();
  return done;
}

function draw(doc: PDFKit.PDFDocument, block: Block) {
  if ('h' in block) return void doc.moveDown(0.6).font('Helvetica-Bold').fontSize(12).text(block.h).moveDown(0.2);
  if ('p' in block) return void doc.font('Helvetica').fontSize(9).text(block.p).moveDown(0.3);
  if ('kv' in block) return pairs(doc, block.kv);
  if ('table' in block) return void block.table.forEach(row => doc.font('Helvetica').fontSize(8).text(row.join('   ')));
  const sig = block.signature;
  const top = doc.y;
  doc.moveDown(0.3);
  pairs(doc, [
    ['Electronic signature', sig.outcome],
    ['Printed name', sig.name],
    ['User ID', sig.userId],
    ['Signed (UTC)', when(sig.at, 'UTC')],
    ...(block.zone === 'UTC' ? [] : ([['Signed (local)', when(sig.at, block.zone)]] as [string, string][])),
    ['Meaning', sig.meaning],
    ['Reason', sig.reason],
    ['Authentication', authMethod(sig.auth)],
  ]);
  doc.rect(44, top, doc.page.width - 88, doc.y - top + 4).stroke();
  doc.moveDown(0.5);
}

function pairs(doc: PDFKit.PDFDocument, rows: [string, string][]) {
  for (const [key, value] of rows) {
    doc.font('Helvetica-Bold').fontSize(9).text(`${key}: `, { continued: true });
    doc.font('Helvetica').text(String(value ?? ''));
  }
}

const decision = (draft: RecordData, names: Map<string, string>, zone: string): Block[] => [
  { h: `${draft.destination} (${draft.kind}, ${draft.status})` },
  { kv: [['SHA-256', draft.digest]] },
  ...(draft.reviewedBy ? [{ signature: signatureOf(draft, names), zone }] : [{ p: 'No decision signed yet.' }]),
];

export const decisionPdf = (proposal: RecordData, names: Map<string, string>, zone: string) =>
  renderPdf('Signed decision', [
    { p: `Run ${proposal.runId} / proposal ${proposal.id}` },
    ...decision(proposal, names, zone),
    { p: 'The signature binds this exact digest and destination.' },
  ]);

export function evidencePdf(bundle: RecordData, names: Map<string, string>, zone: string) {
  const { manifest, manifestDigest } = bundle;
  const run = manifest.run ?? {};
  const model = run.modelConfig ?? {};
  return renderPdf('Pin evidence record', [
    {
      kv: [
        ['Run', run.id],
        ['State', run.status],
        ['Model', `${model.route ?? run.model} / ${model.modelId} (${model.provenanceKind})`],
        ['Config digest', run.configHash],
      ],
    },
    { h: 'Signed decisions' },
    ...(manifest.drafts ?? []).flatMap((d: RecordData) => decision(d, names, zone)),
    { h: 'Integrity' },
    {
      kv: [
        ['Manifest SHA-256', manifestDigest],
        [
          'Trail checkpoint',
          manifest.checkpoint ? `seq ${manifest.checkpoint.seq} ${manifest.checkpoint.hash}` : 'none',
        ],
      ],
    },
    { h: 'Content digests' },
    { table: (manifest.contents ?? []).map((c: RecordData) => [c.id, c.digest]) },
    { h: 'Limits' },
    { p: [...(manifest.limitations ?? []), ...(manifest.gaps ?? [])].join('\n') },
  ]);
}

export function reviewPdf(
  record: RecordData,
  proof: { recordDigest: string; trail?: { seq: string; hash: string; d: string } },
  names: Map<string, string>,
  zone: string,
) {
  const s = record.summary;
  const signature = signatureOf({ ...record, reviewedBy: record.signedBy }, names, {
    at: record.signedAt,
    outcome: 'Reviewed',
  });
  return renderPdf('Audit trail review', [
    { p: `Period ${record.from} to ${record.to} (end exclusive) / review ${record.id}` },
    { signature, zone },
    { h: 'Findings' },
    {
      p:
        record.findings
          .map((f: RecordData) => `${[f.severity, f.grade].filter(Boolean).join(' / ')}: ${f.text}`)
          .join('\n') || 'No findings recorded.',
    },
    { h: 'Flags' },
    { p: s.flags.map((f: RecordData) => `${f.title} (${f.severity}): ${f.detail}`).join('\n') || 'No anomaly flags.' },
    { h: 'Integrity' },
    {
      kv: [
        [
          'Hash chain',
          s.chain.verified ? `verified over ${s.chain.checked} events` : `BROKEN at seq ${s.chain.brokenAt}`,
        ],
        ...(record.conclusion
          ? ([
              ['QA conclusion', record.conclusion],
              ['Next due', record.nextDue],
            ] satisfies [string, string][])
          : []),
        ['Summary SHA-256', record.summaryDigest],
        ['Record SHA-256', proof.recordDigest],
        ['Trail sign-off', proof.trail ? `seq ${proof.trail.seq} ${proof.trail.hash}` : 'not found'],
      ],
    },
    { h: 'Events by type' },
    { table: s.byType.map((t: RecordData) => [t.type, String(t.count)]) },
  ]);
}
