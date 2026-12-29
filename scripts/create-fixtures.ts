import { mkdir, writeFile } from 'node:fs/promises';
import { syntheticPdf } from '../tests/pdf-fixture.ts';
import { fixtureDocx } from '../apps/server/src/documents.ts';
const root = 'tests/fixtures';
await mkdir(root, { recursive: true });
const text =
  '# Synthetic training SOP\n\nPurpose: demonstrate controlled drafts.\nScope: synthetic examples only.\nResponsibilities: Demo Quality Team.\nProcedure: inspect sources, prepare a draft, review the exact revision.\nReferences: fictional training manual.\n';
for (const ext of ['txt', 'md']) await writeFile(`${root}/training.${ext}`, text);
await writeFile(`${root}/training.pdf`, syntheticPdf());
await writeFile(`${root}/training.docx`, await fixtureDocx(text));
console.log('Synthetic TXT, Markdown, text PDF and DOCX fixtures created');
