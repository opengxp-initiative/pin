export { extract } from './extractor.ts';
import { Document, Packer, Paragraph } from 'docx';
import { watermarkedDocx, type DraftOrigin } from './watermark.ts';
import { digest } from './store.ts';
import { checkManifestDigest } from './manifest-digest.ts';
import { linkHash } from './trail-chain.ts';
/** The bytes staged for review. The watermark is already inside them (Markdown: in `content`), so approval binds it. */
export async function draftBytes(content: string, format: string, origin: DraftOrigin) {
  if (format === 'docx') return Packer.toBuffer(watermarkedDocx(content, origin));
  return Buffer.from(content);
}
/** A plain DOCX for synthetic source fixtures. It is not a Pin draft, so it carries no AI watermark. */
export function fixtureDocx(text: string) {
  return Packer.toBuffer(new Document({ sections: [{ children: text.split('\n').map(t => new Paragraph(t)) }] }));
}
export function completeness(sources: any[]) {
  const required = ['purpose', 'scope', 'responsibilities', 'procedure', 'references'];
  const findings = required.map(section => {
    const source = sources.find(s => s.text.toLowerCase().includes(section));
    return {
      section,
      status: source ? 'present' : 'missing',
      citation: source ? `pin-source:${source.id}#sha256=${source.digest}` : null,
    };
  });
  const report =
    '# Completeness review\n\nSynthetic checklist; presence checks do not establish adequacy.\n\n' +
    findings.map(f => `- ${f.section}: ${f.status}${f.citation ? ` [source](${f.citation})` : ''}`).join('\n');
  const content =
    report +
    '\n\n# Working draft\n\n' +
    sources
      .map(s => `## ${s.name}\n\n${s.text}\n\n[Retained source](pin-source:${s.id}#sha256=${s.digest})`)
      .join('\n\n');
  return { report, content, findings };
}
export function verifyBundle(bundle: any) {
  const issues: string[] = [];
  if (!bundle || !Array.isArray(bundle.contents) || !bundle.manifest)
    return { valid: false, issues: ['Invalid evidence bundle'] };
  // One pass over the caller's bundle (up to the upload limit): the first content with an id is the one checked.
  const contents = new Map<unknown, any>();
  for (const content of bundle.contents) if (content && !contents.has(content.id)) contents.set(content.id, content);
  for (const entry of bundle.manifest.contents ?? []) {
    const content = contents.get(entry.id);
    if (!content) issues.push(`Missing content: ${entry.id}`);
    else if (typeof content.rawBase64 !== 'string' || digest(Buffer.from(content.rawBase64, 'base64')) !== entry.digest)
      issues.push(`Altered content: ${entry.id}`);
  }
  for (const event of bundle.manifest.events ?? []) {
    // A bundle holds one run's events, a gappy subset of the workspace chain: each link's own hash is checked here,
    // and the server proves the links against the stored chain and its anchors (evidence.ts).
    if (typeof event.payload !== 'string' || linkHash(event.prevHash, event.payload) !== event.hash)
      issues.push('Event payload integrity mismatch');
  }
  const manifest = checkManifestDigest(bundle.manifest, bundle.manifestDigest);
  issues.push(...manifest.issues);
  return {
    valid: issues.length === 0,
    issues,
    digestScheme: manifest.scheme,
    limits: ['Hashes detect changes against this manifest; they do not prove immutable custody or factual accuracy.'],
  };
}
