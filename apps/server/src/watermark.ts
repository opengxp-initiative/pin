import { Document, Footer, Paragraph, TextRun } from 'docx';
import type { RecordData } from './store.ts';

/** Shown on every generated draft (EU AI Act Art. 50 transparency). The text is fixed; nothing model-written enters it. */
export const AI_STATEMENT = 'Generated with AI assistance by Pin';

export interface DraftOrigin {
  runId: string;
  route: string;
  modelId: string;
  provenanceKind: string;
  configDigest: string;
}

/** What the draft says about its own origin, read from the frozen run record rather than from the caller. */
export function originOf(run: RecordData): DraftOrigin {
  const model = run.modelConfig ?? {};
  return {
    runId: run.id,
    route: model.route ?? run.model,
    modelId: model.modelId ?? 'unknown',
    provenanceKind: model.provenanceKind ?? 'unknown',
    configDigest: run.configHash ?? 'unknown',
  };
}

const modelLine = (o: DraftOrigin) => `${o.route} / ${o.modelId} (${o.provenanceKind})`;

// The block is machine-written and bounded, so a revision can replace it instead of stacking a second one.
const FRONT_MATTER = /^---\npin:\n(?: {2}.*\n)+---\n\n?/;

/** Markdown drafts carry the watermark as YAML front matter inside the staged bytes, so the digest covers it. */
export function watermarkMarkdown(content: string, origin: DraftOrigin) {
  const field = (name: string, value: string) => `  ${name}: ${JSON.stringify(value)}\n`;
  const block =
    '---\npin:\n' +
    field('statement', AI_STATEMENT) +
    field('run-id', origin.runId) +
    field('model-route', origin.route) +
    field('model-id', origin.modelId) +
    field('model-provenance', origin.provenanceKind) +
    field('config-digest', origin.configDigest) +
    '---\n\n';
  return block + content.replace(FRONT_MATTER, '');
}

/** DOCX drafts carry it in the core and custom properties and in a visible footer. */
export function watermarkedDocx(content: string, origin: DraftOrigin) {
  const footer = `${AI_STATEMENT} · run ${origin.runId} · model ${modelLine(origin)} · config ${origin.configDigest.slice(0, 16)}`;
  return new Document({
    creator: 'Pin',
    title: 'Pin draft',
    description: `${AI_STATEMENT}. Run ${origin.runId}; model ${modelLine(origin)}; config digest ${origin.configDigest}.`,
    keywords: 'ai-generated',
    customProperties: [
      { name: 'PinGeneratedWithAI', value: AI_STATEMENT },
      { name: 'PinRunId', value: origin.runId },
      { name: 'PinModelRoute', value: origin.route },
      { name: 'PinModelId', value: origin.modelId },
      { name: 'PinModelProvenanceKind', value: origin.provenanceKind },
      { name: 'PinConfigDigest', value: origin.configDigest },
    ],
    sections: [
      {
        footers: {
          default: new Footer({ children: [new Paragraph({ children: [new TextRun({ text: footer, size: 16 })] })] }),
        },
        children: content.split('\n').map(text => new Paragraph(text)),
      },
    ],
  });
}
