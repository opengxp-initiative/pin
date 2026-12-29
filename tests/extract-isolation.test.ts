import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { build } from 'esbuild';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
import { ExtractWorker } from '../apps/server/src/extract-worker.ts';
import { isolationProblems } from '../apps/extract/src/isolation.ts';
import { forbiddenParsers, parserImports, serverBuildOptions } from '../scripts/server-bundle.mjs';
import { syntheticPdf } from './pdf-fixture.ts';

// Challenge tests for invariant 10: untrusted PDF and DOCX are parsed only by the extraction worker, which holds no
// secrets and has no egress. Static checks of the deployment definitions, the bundle, and a live worker process.

const read = (path: string) => readFileSync(path, 'utf8');
const secretLike = /PASSWORD|SECRET|_KEY|KEK|CREDENTIAL|DATABASE_URL|_FILE\b/;

/** Lines of one block in an indentation-structured YAML file (the repository has no YAML parser on purpose). */
function block(text: string, header: string, indent: number) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line === ' '.repeat(indent) + header);
  assert.ok(start >= 0, `${header} not found`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.length - line.trimStart().length <= indent) break;
    body.push(line);
  }
  return body.join('\n');
}

const worker = await ExtractWorkerProcess.start({ PIN_EXTRACT_EGRESS_PROBE: '127.0.0.1:1' });
after(() => worker.close());

// @req INV-10 INV-08
test('compose: the extract service has no secrets, volumes, ports or host access and sits on an internal network only', () => {
  const compose = read('deploy/compose.yml');
  const extract = block(compose, 'extract:', 2);
  for (const key of [
    'secrets:',
    'volumes:',
    'ports:',
    'extra_hosts:',
    '<<:',
    'network_mode:',
    'privileged:',
    'devices:',
  ])
    assert.ok(!extract.includes(key), `extract service must not declare ${key}`);
  assert.ok(!secretLike.test(extract), 'no credential-like setting in the extract service');
  assert.match(extract, /networks: \[extract\]\n/);
  assert.match(extract, /read_only: true/);
  assert.match(extract, /cap_drop: \[ALL\]/);
  assert.match(extract, /no-new-privileges:true/);
  assert.match(extract, /mem_limit: \d/);
  assert.match(extract, /cpus: \d/);
  assert.match(extract, /pids_limit: \d/);
  const env = block(extract, 'environment:', 4);
  assert.deepEqual(
    [...env.matchAll(/^\s+([A-Z0-9_]+):/gm)].map(m => m[1]),
    ['PIN_EXTRACT_TOKEN_SHA256'],
  );
  assert.match(block(block(compose, 'networks:', 0), 'extract:', 2), /internal: true/);
  // Only the app joins that network, and only the app holds the token itself.
  const members = compose
    .split('\n')
    .filter(line => /networks: \[.*\bextract\b.*\]/.test(line))
    .map(l => l.trim());
  const app = block(compose, 'app:', 2);
  assert.equal(members.length, 2, 'the extract network has exactly two members');
  assert.equal(members[0], 'networks: [extract]');
  assert.ok(app.includes(members[1]), 'the other member is the app');
  assert.match(app, /- extract_token/);
  assert.match(app, /PIN_EXTRACT_URL: http:\/\/extract:3200/);
});

// @req INV-10 INV-08
test('helm: the extract pod mounts no Secret or token, runs non-root read-only, and its NetworkPolicy allows no egress', () => {
  const template = read('deploy/helm/pin/templates/extract.yaml');
  for (const forbidden of ['secretKeyRef', 'secretName', 'secret:', 'envFrom', 'hostPath', 'hostNetwork'])
    assert.ok(!template.includes(forbidden), `extract template must not use ${forbidden}`);
  assert.match(template, /automountServiceAccountToken: false/);
  assert.match(template, /enableServiceLinks: false/);
  assert.match(template, /include "pin.podSecurity"/);
  assert.match(template, /include "pin.containerSecurity"/);
  assert.match(template, /resources: \{\{- toYaml .Values.resources.extract/);
  const policies = read('deploy/helm/pin/templates/networkpolicy.yaml');
  const policy = policies.slice(policies.indexOf('name: {{ .Release.Name }}-extract'));
  assert.match(policy.slice(0, policy.indexOf('---')), /egress: \[\]/);
  const helpers = read('deploy/helm/pin/templates/_helpers.tpl');
  for (const setting of ['runAsNonRoot: true', 'readOnlyRootFilesystem: true', 'allowPrivilegeEscalation: false'])
    assert.ok(helpers.includes(setting), setting);
  const rendered = helmTemplate();
  if (!rendered) return; // helm not installed here: the template checks above still apply
  const deployment = rendered.find(d => /kind: Deployment/.test(d) && /name: t-extract\n/.test(d))!;
  assert.ok(deployment, 'rendered extract Deployment');
  assert.ok(!/secret/i.test(deployment.replace(/PIN_EXTRACT_TOKEN_SHA256/g, '')), 'no Secret reference rendered');
  assert.match(deployment, /readOnlyRootFilesystem: true/);
  assert.match(deployment, /memory: 1Gi/);
  const netpol = rendered.find(d => /kind: NetworkPolicy/.test(d) && /name: t-extract\n/.test(d))!;
  assert.match(netpol, /egress: \[\]/);
  assert.match(netpol, /component: app/);
});

// @req INV-10
test('images: the worker image has no secrets and no server code; the server image never installs the parsers', () => {
  const extract = read('deploy/Dockerfile.extract');
  assert.match(extract, /^USER node$/m);
  assert.ok(!/--mount=type=secret|COPY secrets|ARG .*(TOKEN|KEY|PASSWORD)/.test(extract));
  const runtime = extract.slice(extract.lastIndexOf('FROM '));
  for (const line of runtime.split('\n').filter(l => l.startsWith('COPY')))
    assert.match(
      line,
      /^COPY (package\.json package-lock\.json \.\/|apps\/extract\/package\.json |--from=build \/app\/dist dist)/,
    );
  const server = read('deploy/Dockerfile');
  assert.ok(!server.includes('apps/extract'), 'server image must not install the extract workspace');
  const root = JSON.parse(read('package.json'));
  for (const name of forbiddenParsers) assert.ok(!(name in root.dependencies), `${name} is not a server dependency`);
});

// @req INV-10
test('the server bundle imports no document parser; the check catches one that does', async () => {
  const server = await build({ ...serverBuildOptions, write: false, logLevel: 'silent' });
  assert.deepEqual(parserImports(server.metafile), []);
  const offending = await build({
    ...serverBuildOptions,
    entryPoints: undefined,
    stdin: {
      contents: "import m from 'mammoth'; import { PDFParse } from 'pdf-parse/node'; console.log(m, PDFParse);",
      loader: 'ts',
      resolveDir: '.',
    },
    outdir: undefined,
    sourcemap: false,
    write: false,
    logLevel: 'silent',
  });
  assert.equal(parserImports(offending.metafile).length, 2);
});

// @req INV-10 INV-01
test('the worker serves nothing without the shared token and accepts only the exact media type and magic bytes', async () => {
  const call = (path: string, init: RequestInit = {}) => fetch(worker.url + path, init);
  const auth = { authorization: `Bearer ${worker.token}` };
  assert.equal((await call('/health')).status, 200);
  const pdf = (headers: Record<string, string>, body: Buffer = syntheticPdf()) =>
    call('/v1/extract/pdf', { method: 'POST', headers, body: new Uint8Array(body) });
  assert.equal((await pdf({ 'content-type': 'application/pdf' })).status, 401);
  assert.equal((await pdf({ 'content-type': 'application/pdf', authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await call('/v1/facts')).status, 401);
  assert.equal((await pdf({ ...auth, 'content-type': 'text/plain' })).status, 415);
  assert.equal(
    (await pdf({ ...auth, 'content-type': 'application/pdf' }, Buffer.from('PK\x03\x04 not a pdf'))).status,
    415,
  );
  assert.equal((await call('/v1/other', { headers: auth })).status, 404);
  const ok = await pdf({ ...auth, 'content-type': 'application/pdf' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'application/json');
  assert.equal((await ok.json()).info.engine, 'pdf-parse');
});

// @req INV-10 FR-28
test('isolation self-report: no inherited secrets, and the egress probe detects an open path when one exists', async () => {
  const client = new ExtractWorker(worker.url, worker.token);
  const closed = (await client.facts()).isolation;
  assert.deepEqual(closed.secretEnv, [], 'the worker process inherits no credential variable from the server');
  assert.equal(closed.egress.connected, false);
  assert.equal(typeof closed.uid, 'number');
  // A worker that can reach its probe target is reported as a failing IQ check.
  const listener = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const open = await ExtractWorkerProcess.start({
    PIN_EXTRACT_EGRESS_PROBE: `127.0.0.1:${(listener.address() as AddressInfo).port}`,
  });
  try {
    const facts = (await new ExtractWorker(open.url, open.token).facts()).isolation;
    assert.equal(facts.egress.connected, true);
    assert.ok(isolationProblems(facts).some(p => p.startsWith('outbound connection')));
  } finally {
    await open.close();
    listener.close();
  }
  assert.ok(
    isolationProblems({ ...closed, uid: 0, secretFiles: ['/run/secrets/x'] }).includes(
      'runs as root or reports no uid',
    ),
  );
  assert.deepEqual(
    isolationProblems({ ...closed, uid: 1000, rootReadOnly: true, rootWritable: false }),
    [],
    'a confined worker passes',
  );
});

function helmTemplate(): string[] | undefined {
  try {
    const digest = 'a'.repeat(64);
    const out = execFileSync('helm', ['template', 't', 'deploy/helm/pin', '--set', `extract.tokenSha256=${digest}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // Comments are dropped so that prose ("no Secret") cannot satisfy or break a check.
    return out.split('\n---\n').map(doc => doc.replace(/^\s*#.*$/gm, ''));
  } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}
