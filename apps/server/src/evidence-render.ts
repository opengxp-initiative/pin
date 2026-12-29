import type { FastifyReply } from 'fastify';
import { amrShowsMfa } from './fresh-auth.ts';
import type { RecordData } from './store.ts';

/**
 * Human-readable signed records (21 CFR 11.50). HTML with a print stylesheet is the format: the server image carries
 * no browser, and "Print to PDF" from any browser or the Mac app produces the archival copy. Every value is escaped;
 * the server-wide CSP (index.ts) also blocks inline script, so a stored string can never run.
 */
export const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );

/** Replies with a document that is safe to open on its own. */
export function sendHtml(reply: FastifyReply, html: string) {
  return reply.type('text/html; charset=utf-8').send(html);
}

/** An IANA zone the viewer asked for, or UTC. The server never trusts it for anything but display. */
export function zoneOf(value: unknown) {
  if (typeof value !== 'string' || !value) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return value;
  } catch {
    return 'UTC';
  }
}

export function when(iso: string | undefined, zone: string) {
  if (!iso) return '';
  const utc = new Date(iso)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC');
  if (zone === 'UTC') return utc;
  const local = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'long', timeZone: zone }).format(
    new Date(iso),
  );
  return `${utc} (local: ${local}, ${zone})`;
}

/** Everything §11.50 asks to see next to a signature, taken from the stored decision, never from the viewer. */
export interface Signature {
  name: string;
  userId: string;
  at: string;
  meaning: string;
  outcome: 'Approved' | 'Rejected' | 'Reviewed' | 'Recorded';
  reason: string;
  auth?: RecordData;
}

export function authMethod(auth: RecordData | undefined) {
  if (!auth) return 'Not recorded';
  if (auth.method === 'password') return 'Password re-entered at signing';
  const amr = Array.isArray(auth.amr) ? auth.amr.join(', ') : '';
  const mfa = amrShowsMfa(auth.amr) ? 'multi-factor shown' : 'multi-factor not shown by the provider';
  return `SSO step-up via ${auth.provider ?? 'provider'}; authenticated ${when(auth.authTime, 'UTC')}; amr: ${amr || 'none reported'} (${mfa})`;
}

export function manifestation(sig: Signature, zone: string) {
  const row = (label: string, value: string) => `<dt>${label}</dt><dd>${esc(value)}</dd>`;
  return `<section class="signature" aria-label="Electronic signature">
<h3>Electronic signature: ${esc(sig.outcome)}</h3>
<dl>${row('Printed name', sig.name)}${row('User ID', sig.userId)}${row('Signed (UTC)', when(sig.at, 'UTC'))}${
    zone === 'UTC' ? '' : row('Signed (local display)', when(sig.at, zone))
  }${row('Meaning', sig.meaning)}${row('Reason', sig.reason)}${row('Authentication', authMethod(sig.auth))}</dl>
</section>`;
}

const css = `
:root{color-scheme:light}
body{font:14px/1.5 system-ui,sans-serif;color:#111;background:#fff;max-width:880px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.1rem;margin:1.75rem 0 .5rem;border-bottom:1px solid #999}h3{font-size:1rem;margin:0 0 .5rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem;margin:0}dt{color:#444}dd{margin:0;overflow-wrap:anywhere}
code,.digest{font-family:ui-monospace,monospace;font-size:.85em;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:.25rem .5rem;text-align:left;vertical-align:top}
.signature{border:2px solid #111;padding:.75rem 1rem;margin:1rem 0;break-inside:avoid}
.note{color:#444;font-size:.9em}.flag{border-left:4px solid #b00;padding-left:.5rem;margin:.25rem 0}
@page{margin:16mm}@media print{body{margin:0;max-width:none}a{color:inherit}}`;

export function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${css}</style></head><body>${body}</body></html>`;
}

const digestRow = (label: string, value: unknown) => `<dt>${label}</dt><dd class="digest">${esc(value)}</dd>`;

/** The signature fields of a decided proposal, or of any record that uses the same field names. */
export function signatureOf(draft: RecordData, names: Map<string, string>, over: Partial<Signature> = {}): Signature {
  return {
    name: names.get(draft.reviewedBy) ?? draft.reviewedBy,
    userId: draft.reviewedBy,
    at: draft.reviewedAt ?? draft.signedAt,
    meaning: draft.approvalMeaning ?? draft.meaning,
    outcome: draft.status === 'rejected' ? 'Rejected' : 'Approved',
    reason: draft.reviewReason ?? draft.reason,
    auth: draft.freshAuth,
    ...over,
  };
}

function decisionBlock(draft: RecordData, names: Map<string, string>, zone: string) {
  const head = `<h3>${esc(draft.destination)} <span class="note">(${esc(draft.kind)}, ${esc(draft.status)})</span></h3>
<dl>${digestRow('SHA-256', draft.digest)}</dl>`;
  if (!['approved', 'rejected'].includes(draft.status) && !draft.reviewedBy)
    return `${head}<p class="note">No decision signed yet.</p>`;
  const sig = signatureOf(draft, names);
  return head + manifestation(sig, zone);
}

/** One proposal and its signed decision. `proposal` is the stored record; `names` maps user ids to printed names. */
export function renderDecision(proposal: RecordData, names: Map<string, string>, zone: string) {
  return page(
    `Signed decision ${proposal.id}`,
    `<h1>Signed decision</h1><p class="note">Run ${esc(proposal.runId)} · proposal ${esc(proposal.id)}</p>${decisionBlock(proposal, names, zone)}
<p class="note">The signature binds this exact digest and destination. Retained in the Trail as gate.approved or gate.rejected.</p>`,
  );
}

/** The evidence bundle in reading form, with every signed decision and the integrity digests. */
export function renderEvidence(bundle: RecordData, names: Map<string, string>, zone: string) {
  const { manifest, manifestDigest } = bundle;
  const run = manifest.run ?? {};
  const model = run.modelConfig ?? {};
  const rows = (items: RecordData[], cells: (i: RecordData) => unknown[]) =>
    items
      .map(
        i =>
          `<tr>${cells(i)
            .map(c => `<td class="digest">${esc(c)}</td>`)
            .join('')}</tr>`,
      )
      .join('');
  const body = `<h1>Pin evidence record</h1>
<p class="note">Rendered ${esc(when(new Date().toISOString(), zone))}. Inspect the JSON bundle for the full machine-readable record.</p>
<h2>Run</h2><dl><dt>Run</dt><dd>${esc(run.id)}</dd><dt>State</dt><dd>${esc(run.status)}</dd><dt>Model</dt><dd>${esc(model.route ?? run.model)} / ${esc(model.modelId)} (${esc(model.provenanceKind)})</dd><dt>Content</dt><dd>${manifest.erased ? 'erased under the retention policy' : 'present'}</dd>${digestRow('Config digest', run.configHash)}</dl>
<h2>Signed decisions</h2>${(manifest.drafts ?? []).map((d: RecordData) => decisionBlock(d, names, zone)).join('') || '<p class="note">No drafts.</p>'}
<h2>Integrity</h2><dl>${digestRow('Manifest SHA-256', manifestDigest)}${digestRow('Trail checkpoint', manifest.checkpoint ? `seq ${manifest.checkpoint.seq} · ${manifest.checkpoint.hash}` : 'none')}</dl>
<h2>Content digests</h2><table><tr><th>Id</th><th>SHA-256</th></tr>${rows(manifest.contents ?? [], c => [c.id, c.digest])}</table>
<h2>Commands</h2><table><tr><th>Id</th><th>Status</th><th>Destination</th></tr>${rows(manifest.commands ?? [], c => [c.id, c.status, c.destination])}</table>
<h2>Limits</h2><ul>${[...(manifest.limitations ?? []), ...(manifest.gaps ?? [])].map((l: string) => `<li>${esc(l)}</li>`).join('')}</ul>
<p class="note">Verify by posting the JSON bundle to /api/v1/evidence/verify. This page shows what the bundle contains; it does not prove it.</p>`;
  return page(`Pin evidence ${run.id ?? ''}`, body);
}
