import { esc, manifestation, page, when } from './evidence-render.ts';
import type { RecordData } from './store.ts';

const SECTION_TITLES: Record<string, string> = {
  privilegedChanges: 'Privileged and role changes',
  policyRegistryChanges: 'Policy, registry and configuration changes',
  failedAuthentications: 'Failed authentications (refused SSO)',
  freshAuthFailures: 'Failed fresh-authentication confirmations',
  deletionsExpiries: 'Deletions and expiries',
  uncertainOutcomes: 'Uncertain outcomes',
  outOfHoursAdmin: 'Administrative activity outside business hours',
};

/** The signed audit-trail review as a print-ready page. `trail` is the sign-off event, found by review id. */
export function renderReview(
  record: RecordData,
  proof: { recordDigest: string; trail?: { seq: string; hash: string; d: string } },
  names: Map<string, string>,
  zone: string,
) {
  const s = record.summary;
  const signature = manifestation(
    {
      name: names.get(record.signedBy) ?? record.signedBy,
      userId: record.signedBy,
      at: record.signedAt,
      meaning: record.meaning,
      outcome: 'Reviewed',
      reason: record.reason,
      auth: record.freshAuth,
    },
    zone,
  );
  const sections = Object.entries(SECTION_TITLES)
    .map(([key, title]) => {
      const section = s.sections[key];
      const rows = section.rows
        .map(
          (r: RecordData) =>
            `<tr><td>${r.seq}</td><td>${esc(r.type)}</td><td>${esc(r.actorId)}</td><td>${esc(when(r.at, 'UTC'))}</td></tr>`,
        )
        .join('');
      return `<h3>${esc(title)}: ${section.total}</h3>${rows ? `<table><tr><th>Seq</th><th>Type</th><th>Actor</th><th>UTC</th></tr>${rows}</table>` : ''}`;
    })
    .join('');
  const tied = proof.trail && proof.trail.d === proof.recordDigest;
  const body = `<h1>Audit trail review</h1>
<p class="note">Period ${esc(when(record.from, 'UTC'))} to ${esc(when(record.to, 'UTC'))} (end exclusive) · review ${esc(record.id)}</p>
${signature}
<h2>Findings</h2>${
    record.findings.length
      ? `<ul>${record.findings.map((f: RecordData) => `<li><strong>${esc([f.severity, f.grade].filter(Boolean).join(' / '))}</strong>: ${esc(f.text)}</li>`).join('')}</ul>`
      : '<p class="note">No findings recorded.</p>'
  }
<h2>Flags</h2>${
    s.flags
      .map(
        (f: RecordData) =>
          `<p class="flag"><strong>${esc(f.title)}</strong> (${esc(f.severity)}): ${esc(f.detail)}${f.seqs.length ? ` Seq ${esc(f.seqs.join(', '))}.` : ''}</p>`,
      )
      .join('') || '<p class="note">No anomaly flags.</p>'
  }
<h2>Integrity</h2><dl><dt>Hash chain</dt><dd>${s.chain.verified ? `verified over ${s.chain.checked} event(s)` : `BROKEN at seq ${esc(s.chain.brokenAt)}`}</dd>
<dt>Chain head</dt><dd class="digest">seq ${esc(s.chain.headSeq)} · ${esc(s.chain.headHash)}</dd>
${record.conclusion ? `<dt>QA conclusion</dt><dd>${esc(record.conclusion)} · next due ${esc(record.nextDue)}</dd>` : ''}
<dt>Summary SHA-256</dt><dd class="digest">${esc(record.summaryDigest)}</dd>
<dt>Record SHA-256</dt><dd class="digest">${esc(proof.recordDigest)}</dd>
<dt>Trail sign-off event</dt><dd class="digest">${proof.trail ? `seq ${esc(proof.trail.seq)} · ${esc(proof.trail.hash)} · ${tied ? 'record digest matches the Trail' : 'RECORD DIGEST DOES NOT MATCH THE TRAIL'}` : 'not found'}</dd></dl>
<h2>Private chats</h2><p>${Number(s.privateChats?.runs ?? 0)} run(s) in private chats; ${Number(s.privateChats?.ended ?? 0)} private chat(s) ended and erased. Counts only: private content is not kept.</p>
<h2>Events by type</h2><table><tr><th>Type</th><th>Count</th></tr>${s.byType.map((t: RecordData) => `<tr><td>${esc(t.type)}</td><td>${t.count}</td></tr>`).join('')}</table>
<h2>Detail</h2>${sections}
<h2>Limits</h2><ul>${s.limits.map((l: string) => `<li>${esc(l)}</li>`).join('')}</ul>`;
  return page(`Audit trail review ${record.id}`, body);
}
