import { esc, manifestation, page, when, type Signature } from './evidence-render.ts';
import { renderPdf } from './pdf-render.ts';
import type { Check } from './iq-oq-reports.ts';
import type { RecordData } from './store.ts';

// Human-readable IQ/OQ report: pass/fail per check with requirement IDs, the recording signature and integrity.
const responsibility =
  'This report covers installation (IQ) and operational (OQ) checks of the Pin software as installed. Performance qualification (PQ) for the intended use, written procedures, training records, periodic review and the decision to release the system remain the regulated user’s responsibility.';

function signatureOf(manifest: RecordData, name: string): Signature {
  return {
    name,
    userId: manifest.recordedBy,
    at: manifest.recordedAt,
    meaning: manifest.meaning,
    outcome: 'Recorded',
    reason: manifest.reason,
    auth: manifest.freshAuth,
  };
}

/** Format v2 carries the anchor beside the manifest (an attestation); v1 carried it inside. */
function anchorText(bundle: RecordData) {
  const anchor = bundle.attestation?.anchor ?? bundle.manifest.anchor;
  if (anchor) return anchor.signature;
  return 'none: Trail anchoring is not configured, or signing failed and awaits a retry';
}

const rows = (checks: Check[]) =>
  checks.map(
    c =>
      `<tr><td><code>${esc(c.id)}</code></td><td>${esc(c.title)}</td><td>${esc(c.requirements.join(' '))}</td><td><strong>${esc(c.status.toUpperCase())}</strong></td><td>${esc(c.detail)}</td></tr>`,
  );

const table = (title: string, checks: Check[]) =>
  `<h2>${title}</h2><table><tr><th>Check</th><th>What it proves</th><th>Requirements</th><th>Result</th><th>Observed</th></tr>${rows(checks).join('') || '<tr><td colspan="5">No checks.</td></tr>'}</table>`;

export function renderIqOqHtml(bundle: RecordData, signerName: string, zone: string) {
  const m = bundle.manifest;
  const checks: Check[] = m.report.checks;
  const corroboration = m.corroboration;
  const events = Object.entries(corroboration?.eventTypes ?? {})
    .map(([type, n]) => `<tr><td><code>${esc(type)}</code></td><td>${esc(n)}</td></tr>`)
    .join('');
  const body = `<h1>Pin IQ/OQ report</h1>
<p class="note">Report ${esc(m.id)} · recorded ${esc(when(m.recordedAt, zone))}</p>
<dl><dt>Verdict</dt><dd><strong>${esc(String(m.verdict).toUpperCase())}</strong></dd><dt>Checks</dt><dd>${esc(`${m.counts.pass} pass, ${m.counts.fail} fail, ${m.counts.notRun} not run, ${m.counts.info} informational`)}</dd><dt>Installation</dt><dd>${esc(m.report.runner.baseUrl)}</dd><dt>Runner</dt><dd>${esc(m.report.runner.version)}, ${esc(m.report.runner.startedAt)} to ${esc(m.report.runner.finishedAt)}</dd><dt>Qualification workspace</dt><dd>${esc(m.report.qualificationWorkspace ?? 'none (IQ only)')}</dd></dl>
${manifestation(signatureOf(m, signerName), zone)}
${table(
  'Installation qualification (IQ)',
  checks.filter(c => c.phase === 'IQ'),
)}
${table(
  'Operational qualification (OQ)',
  checks.filter(c => c.phase === 'OQ'),
)}
${corroboration ? `<h2>Server corroboration</h2><p class="note">Recorded by the server from the qualification workspace’s own Trail when the report was submitted.</p><dl><dt>Trail head</dt><dd class="digest">${esc(corroboration.head ? `seq ${corroboration.head.seq} · ${corroboration.head.hash}` : 'empty')}</dd><dt>Chain against anchors</dt><dd>${esc(corroboration.chainVerified === null ? 'anchoring not configured' : corroboration.chainVerified ? 'verified' : 'NOT verified')}</dd></dl><table><tr><th>Event type</th><th>Count</th></tr>${events}</table>` : ''}
<h2>Integrity</h2><dl><dt>Result SHA-256</dt><dd class="digest">${esc(m.resultDigest)}</dd><dt>Manifest SHA-256</dt><dd class="digest">${esc(bundle.manifestDigest)}</dd><dt>Trail event</dt><dd class="digest">iq-oq.recorded · seq ${esc(m.checkpoint.seq)} · ${esc(m.checkpoint.hash)}</dd><dt>Signed anchor</dt><dd class="digest">${esc(anchorText(bundle))}</dd></dl>
<h2>Responsibilities</h2><p>${esc(responsibility)}</p>
<p class="note">The runner observed these results through the public API; the server records them with the administrator’s signature. Verify the JSON bundle with scripts/qualify-installation.ts --verify against the anchor public key.</p>`;
  return page(`Pin IQ/OQ ${m.id}`, body);
}

export function renderIqOqPdf(bundle: RecordData, signerName: string, zone: string) {
  const m = bundle.manifest;
  const checks: Check[] = m.report.checks;
  const lines = (phase: string) =>
    checks
      .filter(c => c.phase === phase)
      .map(c => [c.status.toUpperCase(), c.id, c.requirements.join(' '), c.title, c.detail]);
  return renderPdf('Pin IQ/OQ report', [
    {
      kv: [
        ['Report', m.id],
        ['Verdict', String(m.verdict).toUpperCase()],
        ['Checks', `${m.counts.pass} pass, ${m.counts.fail} fail, ${m.counts.notRun} not run, ${m.counts.info} info`],
        ['Installation', m.report.runner.baseUrl],
        ['Qualification workspace', m.report.qualificationWorkspace ?? 'none (IQ only)'],
      ],
    },
    { signature: signatureOf(m, signerName), zone },
    { h: 'Installation qualification (IQ)' },
    { table: lines('IQ') },
    { h: 'Operational qualification (OQ)' },
    { table: lines('OQ') },
    { h: 'Integrity' },
    {
      kv: [
        ['Result SHA-256', m.resultDigest],
        ['Manifest SHA-256', bundle.manifestDigest],
        ['Trail event', `iq-oq.recorded seq ${m.checkpoint.seq} ${m.checkpoint.hash}`],
        ['Signed anchor', anchorText(bundle)],
      ],
    },
    { h: 'Responsibilities' },
    { p: responsibility },
  ]);
}
