// Check references against the exact proposal, without fetching or duplicating source text.
// A binding says which revision to inspect. Only a reviewer can assess support for the claim.
const reference =
  /^pin-source:([\da-f-]+)#(?:chunk=[\da-f]{64}&)?sha256=([\da-f]{64})(?:&page=\d+)?(?:&section=[^&\s)]*)?(?:&ocr=1)?$/;
const watermark =
  /^---\npin:\n  statement: "Generated with AI assistance by Pin"\n  run-id: .*\n  model-route: .*\n  model-id: .*\n  model-provenance: .*\n  config-digest: .*\n---\n/;

export function citationReview(draft: { content: string; sourceIds: string[]; sourceDigests: string[] }) {
  const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
  const sources = new Map(draft.sourceIds.map((id, i) => [id, draft.sourceDigests[i]]));
  const uncited: number[] = [];
  const unbound: number[] = [];
  const prefix = draft.content.match(watermark)?.[0] ?? '';
  let lineNumber = prefix.split('\n').length;
  for (const line of draft.content.slice(prefix.length).split(/\r\n?|\n/)) {
    let missing = false;
    let mismatch = false;
    for (const { segment: sentence } of sentences.segment(line)) {
      let bound = false;
      const prose = sentence.replace(/pin-source:[^\s)]*/gi, token => {
        const match = reference.exec(token.replace(/[.,!?;:]$/, ''));
        if (match && sources.get(match[1]) === match[2]) bound = true;
        else mismatch = true;
        return '';
      });
      if (!bound && /[\p{L}\p{N}]/u.test(prose)) missing = true;
    }
    if (missing) uncited.push(lineNumber);
    if (mismatch) unbound.push(lineNumber);
    lineNumber++;
  }
  return { uncited, unbound };
}
