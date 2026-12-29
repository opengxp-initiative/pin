import type { Case, RequirementRow, RustResult, TestResult } from './results.ts';
import { totals } from './results.ts';
import { rustCrates } from './rust.ts';

export type Environment = Record<string, string>;
export interface Report {
  generatedAt: string;
  environment: Environment;
  problems: string[];
  rows: RequirementRow[];
  results: TestResult[];
  unmatched: Case[];
  /** Every cargo result supplied, per crate group (rust.ts); empty when no cargo report was given. */
  rust?: RustResult[];
}

const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );

const css = `
body{font:12px/1.45 system-ui,sans-serif;color:#111;background:#fff;max-width:1100px;margin:1.5rem auto;padding:0 1rem}
h1{font-size:1.4rem;margin:0 0 .25rem}h2{font-size:1.1rem;margin:1.5rem 0 .5rem;border-bottom:1px solid #999}
h3{font-size:.95rem;margin:1rem 0 .25rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.1rem 1rem}
dt{color:#444}dd{margin:0;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;margin:.25rem 0}
td,th{border:1px solid #bbb;padding:.2rem .4rem;text-align:left;vertical-align:top}code{font-family:ui-monospace,monospace}
.pass{color:#065f2c}.fail{color:#a00;font-weight:600}.skip,.not-run,.manual,.untested,.ignored{color:#7a4b00}
.req{break-inside:avoid}.note{color:#444}.gap{border-left:4px solid #b00;padding-left:.5rem}
@page{margin:14mm}@media print{body{margin:0;max-width:none}}`;

const crateLabel = (crate: string) => rustCrates.find(c => c.name === crate)?.label ?? `Rust (${crate})`;
const status = (s: string) => `<span class="${esc(s)}">${esc(s)}</span>`;

/** Print-ready traceability matrix: requirement, risk, clauses, tests and their results. */
export function renderHtml(report: Report) {
  const t = totals(report.results);
  const env = Object.entries(report.environment)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd><code>${esc(v)}</code></dd>`)
    .join('');
  const summary = report.rows
    .map(
      r =>
        `<tr><td><a href="#${esc(r.id)}">${esc(r.id)}</a></td><td>${esc(r.title)}</td><td>${esc(r.risk)}</td><td>${r.tests.length}</td>${rustCrates.map(c => `<td>${r.rustResults.filter(x => x.crate === c.name).length}</td>`).join('')}<td>${status(r.verdict)}</td></tr>`,
    )
    .join('');
  const body = `<h1>Pin traceability matrix</h1>
<p class="note">Generated ${esc(report.generatedAt)} from <code>docs/qualification/requirements.json</code>, the <code>// @req</code> tags in the test sources and the test report of this build. A passing test shows the control behaves as tested on the synthetic fixtures; it is not a compliance statement.</p>
<h2>Build and environment</h2><dl>${env}</dl>
<h2>Totals</h2><dl><dt>Tests</dt><dd>${t.tests}</dd><dt>Passed</dt><dd>${t.pass}</dd><dt>Failed</dt><dd>${t.fail}</dd><dt>Skipped</dt><dd>${t.skip}</dd><dt>Not run</dt><dd>${t.notRun}</dd>${rustCrates.map(c => `<dt>${esc(c.label)}</dt><dd>${esc(rustTotals(report.rust ?? [], c.name))}</dd>`).join('')}<dt>Tag check</dt><dd>${report.problems.length ? `<span class="fail">${report.problems.length} problem(s)</span>` : '<span class="pass">clean</span>'}</dd></dl>
${report.problems.length ? `<ul>${report.problems.map(p => `<li class="fail">${esc(p)}</li>`).join('')}</ul>` : ''}
<h2>Requirements</h2><table><tr><th>ID</th><th>Requirement</th><th>Risk</th><th>Tests</th>${rustCrates.map(c => `<th>${esc(c.label)}</th>`).join('')}<th>Verdict</th></tr>${summary}</table>
<h2>Detail</h2>${report.rows.map(detail).join('')}
${unmatchedSection(report.unmatched)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pin traceability matrix</title><style>${css}</style></head><body>${body}</body></html>`;
}

function detail(r: RequirementRow) {
  const tests = r.tests
    .map(
      t =>
        `<tr><td>${status(t.status)}</td><td>${esc(t.title)}${t.cases.length > 1 ? ` <span class="note">(${t.cases.length} cases)</span>` : ''}</td><td><code>${esc(t.file)}:${t.line}</code></td></tr>`,
    )
    .join('');
  const rust = r.rustResults
    .map(
      x =>
        `<tr><td>${status(x.status)}</td><td><code>${esc(x.name)}</code></td><td>${esc(crateLabel(x.crate))}</td></tr>`,
    )
    .join('');
  return `<section class="req" id="${esc(r.id)}"><h3>${esc(r.id)} ${esc(r.title)} · ${esc(r.risk)} risk · ${status(r.verdict)}</h3>
<p>${esc(r.statement)}</p><p class="note">Clauses: ${esc(r.clauses.join('; '))}. Risk rationale: ${esc(r.rationale)}</p>
${r.gap ? `<p class="gap">Known gap: ${esc(r.gap)}</p>` : ''}${r.manual ? `<p class="note">Manual verification: ${esc(r.manual)}</p>` : ''}
${tests || rust ? `<table><tr><th>Result</th><th>Test</th><th>Location</th></tr>${tests}${rust}</table>` : '<p class="note">No automated test.</p>'}</section>`;
}

function unmatchedSection(unmatched: Case[]) {
  if (!unmatched.length) return '';
  const rows = unmatched.map(
    c => `<tr><td>${status(c.status)}</td><td>${esc(c.name)}</td><td><code>${esc(c.file)}</code></td></tr>`,
  );
  return `<h2>Reported results without a tagged source test</h2><table>${rows.join('')}</table>`;
}

/** Machine-readable twin of the HTML. */
export function renderJson(report: Report) {
  return JSON.stringify(
    {
      version: 1,
      generatedAt: report.generatedAt,
      environment: report.environment,
      totals: totals(report.results),
      problems: report.problems,
      requirements: report.rows.map(r => ({
        id: r.id,
        group: r.group,
        title: r.title,
        risk: r.risk,
        clauses: r.clauses,
        verdict: r.verdict,
        gap: r.gap ?? null,
        manual: r.manual ?? null,
        tests: r.tests.map(t => ({
          file: t.file,
          line: t.line,
          title: t.title,
          status: t.status,
          cases: t.cases.length,
        })),
        rust: r.rustResults,
      })),
      unmatched: report.unmatched,
    },
    null,
    2,
  );
}

/** One crate group's cargo results, counted; the matrix shows each group separately. */
function rustTotals(rust: RustResult[], crate: string) {
  const mine = rust.filter(r => r.crate === crate);
  if (!mine.length) return 'no cargo report supplied';
  const count = (s: string) => mine.filter(r => r.status === s).length;
  return `${mine.length} results · passed ${count('pass')} · failed ${count('fail')} · ignored ${count('ignored')}`;
}

/** The per-release test summary: what ran, on what, and what did not pass. */
export function renderSummary(report: Report) {
  const t = totals(report.results);
  const byVerdict = (risk: string) => {
    const rows = report.rows.filter(r => r.risk === risk);
    const count = (v: string) => rows.filter(r => r.verdict === v).length;
    return `| ${risk} | ${rows.length} | ${count('pass')} | ${count('fail')} | ${count('not-run') + count('untested')} | ${count('manual')} |`;
  };
  const failing = report.results.filter(r => r.status === 'fail' || r.status === 'not-run');
  const gaps = report.rows.filter(r => r.gap || r.verdict === 'untested');
  return [
    '# Pin test summary',
    '',
    ...Object.entries(report.environment).map(([k, v]) => `- ${k}: \`${v}\``),
    `- generated: ${report.generatedAt}`,
    '',
    `Tests: ${t.tests} · passed ${t.pass} · failed ${t.fail} · skipped ${t.skip} · not run ${t.notRun}. Tag check: ${report.problems.length ? `${report.problems.length} problem(s)` : 'clean'}.`,
    '',
    ...rustCrates.map(c => `${c.label}: ${rustTotals(report.rust ?? [], c.name)}.`),
    '',
    '| Risk | Requirements | Pass | Fail | Not run or untested | Manual |',
    '|---|---|---|---|---|---|',
    ...['high', 'medium', 'low'].map(byVerdict),
    '',
    failing.length ? '## Failed or not run' : '## Failed or not run: none',
    ...failing.map(f => `- ${f.status}: ${f.file}:${f.line} ${f.title}`),
    '',
    '## Known gaps and untested requirements',
    ...(gaps.length
      ? gaps.map(r => `- ${r.id} ${r.title} (${r.risk}): ${r.gap ?? r.manual ?? 'no test'}`)
      : ['- none']),
    ...(report.problems.length ? ['', '## Tag check problems', ...report.problems.map(p => `- ${p}`)] : []),
    '',
  ].join('\n');
}
