import type { RecordData } from './store.ts';
import { sectionLabels } from './annex22.ts';

/**
 * Human-readable page of a qualification pack. Deterministic: rendering the same manifest gives the same bytes,
 * so verification can recompute it. Every value is escaped; nothing from the manifest is executed.
 */
export function renderPackHtml(manifest: RecordData, manifestDigest: string) {
  const approved = manifest.versions?.find((v: RecordData) => v.version === manifest.usecase?.approvedVersion);
  const subject = approved ?? manifest.versions?.at(-1) ?? {};
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Qualification pack · ${esc(subject.name)}</title>
<style>${style}</style></head><body><main>
<header><p class="eyebrow">Pin use-case qualification pack</p><h1>${esc(subject.name)}</h1>
<p class="meta">Use case <code>${esc(manifest.usecase?.id)}</code> · approved version ${esc(manifest.usecase?.approvedVersion ?? 'none')} · generated ${esc(manifest.generatedAt)} by ${esc(manifest.generatedBy)}</p>
<p class="meta">Manifest SHA-256 <code>${esc(manifestDigest)}</code> · Trail checkpoint ${esc(manifest.checkpoint?.seq ?? '—')} <code>${esc(manifest.checkpoint?.hash ?? '')}</code></p></header>
${manifest.legacy ? '<p class="note">The approved version predates Annex 22 fields and is not qualified.</p>' : ''}
${waiversBanner(manifest.waivers ?? [])}
${annexSection(subject)}
${versionsSection(manifest.versions ?? [])}
${modelsSection(manifest.models ?? [])}
${testsetsSection(manifest.testsets ?? [])}
${resultsSection(manifest.results ?? [])}
${reviewsSection(manifest.reviews ?? [])}
${triggersSection(manifest.openTriggers ?? [])}
${trailSection(manifest.trail ?? [])}
<section><h2>Limitations</h2><ul>${(manifest.limitations ?? []).map((l: string) => `<li>${esc(l)}</li>`).join('')}</ul></section>
</main></body></html>
`;
}

function annexSection(version: RecordData) {
  const fields = version.annex22 ?? {};
  const rows = (Object.keys(sectionLabels) as (keyof typeof sectionLabels)[]).map(
    key =>
      `<tr><th>${esc(sectionLabels[key])}</th><td>${fields[key] === undefined ? '<em>missing</em>' : value(fields[key])}</td></tr>`,
  );
  return `<section><h2>Annex 22 record (version ${esc(version.version)})</h2><table>${rows.join('')}</table></section>`;
}

function versionsSection(versions: RecordData[]) {
  return table(
    'Version history and approvals',
    ['Version', 'Status', 'Classification', 'Proposed by', 'Reason', 'Decided by', 'Decided at', 'Decision reason'],
    versions.map(v => [
      v.version,
      v.status,
      v.classification,
      v.proposedBy,
      v.reason,
      v.decidedBy,
      v.decidedAt,
      v.decisionReason,
    ]),
  );
}

function modelsSection(models: RecordData[]) {
  return table(
    'Bound model provenance',
    ['Route', 'Version', 'Status', 'Model', 'Location', 'Provenance', 'Weights digest', 'Engine'],
    models.map(m => [
      m.route,
      m.version,
      m.current ? `${m.status} (current)` : m.status,
      m.modelId,
      m.location,
      `${m.provenanceKind}: ${m.provenance}`,
      m.weightsDigest,
      m.engine,
    ]),
  );
}

function testsetsSection(testsets: RecordData[]) {
  return table(
    'Frozen test sets',
    ['Name', 'Id', 'Cases', 'Frozen', 'SHA-256'],
    testsets.map(t => [t.name, t.id, t.cases?.length, t.frozenAt, t.digest]),
  );
}

function resultsSection(results: RecordData[]) {
  return table(
    'Results against acceptance criteria',
    ['Test set', 'Revision', 'Config digest', 'Criteria', 'Verdict', 'Recorded'],
    results.map(r => [
      r.testsetName,
      r.revisionId,
      r.configDigest,
      (r.criteria ?? [])
        .map((c: RecordData) => `${c.metric} ${c.value ?? 'n/a'} vs ${c.threshold}: ${c.passed ? 'met' : 'not met'}`)
        .join('; '),
      r.verdict,
      r.createdAt,
    ]),
  );
}

/** Shown before everything else: a waiver replaces a test review, so a reader must not miss it. */
function waiversBanner(waivers: RecordData[]) {
  if (!waivers.length) return '';
  const rows = waivers.map(
    w =>
      `<li><strong>${esc(w.route)} v${esc(w.revisionVersion)}</strong>, test set <code>${esc(w.testsetId)}</code>: waived by ${esc(w.waivedBy)} at ${esc(w.createdAt)}. Reason: ${esc(w.reason)}</li>`,
  );
  return `<section class="waivers"><h2>Waivers: ${waivers.length} test set(s) were not reviewed</h2><p>A person with the QA duty waived the reviewed passing result for these. They count for change control only in the exact scope below.</p><ul>${rows.join('')}</ul></section>`;
}

function reviewsSection(reviews: RecordData[]) {
  return table(
    'Result reviews (second person)',
    ['Reviewed by', 'Time', 'Meaning', 'Result', 'Verdict', 'Reason'],
    reviews.map(r => [r.reviewedBy, r.createdAt, r.meaning, r.resultId, r.verdict, r.reason]),
  );
}

function triggersSection(triggers: RecordData[]) {
  return table(
    'Reassessment triggers',
    ['Trigger', 'Status', 'Detail'],
    triggers.map(t => [t.trigger, t.status, t.detail]),
  );
}

function trailSection(trail: RecordData[]) {
  return table(
    'Trail references',
    ['Seq', 'Type', 'Actor', 'Time', 'Hash'],
    trail.map(e => [e.seq, e.type, e.actorId, e.createdAt, e.hash]),
  );
}

function table(title: string, headings: string[], rows: unknown[][]) {
  const body = rows.length
    ? rows.map(row => `<tr>${row.map(cell => `<td>${esc(cell ?? '—')}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${headings.length}">None recorded</td></tr>`;
  return `<section><h2>${esc(title)}</h2><table><thead><tr>${headings.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></section>`;
}

function value(field: unknown): string {
  if (Array.isArray(field)) return field.map(item => value(item)).join('<br>');
  if (field && typeof field === 'object')
    return Object.entries(field as RecordData)
      .map(([key, item]) => `<span class="key">${esc(key)}</span> ${value(item)}`)
      .join('<br>');
  return esc(field);
}

function esc(input: unknown) {
  return String(input).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
}

const style = `body{margin:0;background:#fbfbfd;color:#1d1d1f;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1040px;margin:0 auto;padding:32px 16px}h1{font-size:28px;margin:4px 0 8px}h2{font-size:17px;margin:28px 0 8px}
.eyebrow{text-transform:uppercase;letter-spacing:.06em;font-size:11px;color:#6e6e73;margin:0}.meta{color:#6e6e73;margin:2px 0;overflow-wrap:anywhere}
.waivers{background:#fdecea;border-left:4px solid #c62828;border-radius:8px;padding:8px 12px}.note{background:#fff4e5;border-radius:8px;padding:8px 12px}.key{color:#6e6e73}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden;font-size:13px}
th,td{text-align:left;vertical-align:top;padding:7px 10px;border-bottom:1px solid #e5e5ea;overflow-wrap:anywhere}th{font-weight:600;color:#3a3a3c}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
@media print{body{background:#fff}main{padding:0}}`;
