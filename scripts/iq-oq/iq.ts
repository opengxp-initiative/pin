import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { keyIdOf, publicKeyFromPem } from '../../apps/server/src/trail-chain.ts';
import { isolationProblems } from '../../apps/extract/src/isolation.ts';
import { Checks, expect, type Outcome } from './checks.ts';
import type { PinClient } from './client.ts';

export type IqOptions = { anchorPublicKeyPem?: string; backupTimerUnit?: string };
export type Facts = Record<string, any>;

const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);

/**
 * Installation qualification: read-only checks of the installed service through the public API (administrator
 * session) plus what the runner can see of its host. Returns the installation facts for the OQ.
 */
export async function runIq(client: PinClient, token: string, checks: Checks, options: IqOptions = {}) {
  await checks.run(
    { id: 'IQ-HEALTH', phase: 'IQ', title: 'Service and database answer the health check', requirements: ['M5-6'] },
    async () => {
      const health = await client.call('GET', '/health');
      expect(health.status === 200 && health.body?.status === 'ok', `Health returned ${health.status}`);
      return { detail: `Health ok, version ${health.body.version}`, observed: { version: health.body.version } };
    },
  );
  const reply = await client.api('GET', '/admin/iq-oq/installation', token);
  const readable = await checks.run(
    meta('IQ-FACTS', 'Installation facts are readable by the administrator', ['FR-28']),
    async () => {
      expect(reply.status === 200, `Returned ${reply.status}: ${reply.body?.error ?? ''}`);
      return { detail: 'Read through GET /api/v1/admin/iq-oq/installation' };
    },
  );
  if (!readable) return undefined;
  const facts: Facts = reply.body;
  await versions(checks, facts);
  await migrations(checks, facts);
  await databaseRole(checks, facts);
  await secrets(checks, facts);
  await anchoring(client, token, checks, facts, options);
  await egress(checks, facts);
  await gatewayCheck(checks, facts);
  await extraction(checks, facts);
  await transport(client, checks, facts);
  await backupTimer(checks, options.backupTimerUnit ?? 'pin-backup.timer');
  return facts;
}

const meta = (id: string, title: string, requirements: string[]) => ({ id, phase: 'IQ' as const, title, requirements });

function versions(checks: Checks, facts: Facts) {
  return checks.run(meta('IQ-VERSIONS', 'Software versions are identified', ['INV-02', 'FR-25']), async () => {
    const s = facts.server;
    expect(s?.version, 'The server reports no version');
    const missing = [
      !s.buildCommit && 'build commit (PIN_BUILD_COMMIT)',
      !s.imageDigest && 'image digest (PIN_IMAGE_DIGEST)',
    ].filter(Boolean);
    return {
      detail: `Pin ${s.version} on Node ${s.node}, engine ${s.runtimeEngine}${missing.length ? `; not provided by the deployment: ${missing.join(', ')}` : ''}`,
      observed: {
        version: s.version,
        node: s.node,
        engine: s.runtimeEngine,
        buildCommit: s.buildCommit,
        imageDigest: s.imageDigest,
        recordValidation: s.recordValidation,
      },
    };
  });
}

function migrations(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-MIGRATIONS', 'Every shipped migration is applied with its recorded checksum', ['FR-23', 'M5-5']),
    async () => {
      const m = facts.migrations;
      expect(m.verified, `Schema check failed: ${m.problem}`);
      const applied = new Map<number, string>(m.applied.map((a: Facts) => [a.version, a.checksum]));
      const wrong = m.expected.filter((e: Facts) => applied.get(e.version) !== e.checksum).map((e: Facts) => e.name);
      expect(!wrong.length, `Checksum mismatch or missing: ${wrong.join(', ')}`);
      const ledger = createHash('sha256')
        .update(m.expected.map((e: Facts) => `${e.name}:${e.checksum}`).join('\n'))
        .digest('hex');
      return {
        detail: `${m.expected.length} migrations applied, latest ${m.expected.at(-1)?.name}; ledger digest ${ledger}`,
        observed: { count: m.expected.length, latest: m.expected.at(-1)?.name ?? null, ledgerSha256: ledger },
      };
    },
  );
}

function databaseRole(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-DB-ROLE', 'The runtime database role is neither superuser nor Trail owner', ['INV-07', 'M0-2']),
    async () => {
      const d = facts.database;
      expect(!d.runtimeIsSuperuser, `Runtime role ${d.runtimeRole} is a superuser`);
      expect(!d.runtimeOwnsTrail, `Runtime role ${d.runtimeRole} owns the Trail table`);
      return {
        detail: `PostgreSQL ${d.serverVersion}; runtime role ${d.runtimeRole}`,
        observed: { postgres: d.serverVersion, role: d.runtimeRole },
      };
    },
  );
}

function secrets(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-SECRETS', 'Required secrets are present (values never read)', ['INV-08', 'FR-14', 'FR-04']),
    async () => {
      const list: Facts[] = facts.secrets;
      const required = ['content KEK', 'Trail anchor signing key', 'bootstrap password'];
      const absent = list.filter(s => required.includes(s.name) && !s.present).map(s => s.name);
      expect(!absent.length, `Missing: ${absent.join(', ')}`);
      const gatewayHeld = (s: Facts) => s.heldBy === 'egress gateway';
      const optional = list.filter(s => !required.includes(s.name) && !s.present && !gatewayHeld(s)).map(s => s.name);
      const delegated = list.filter(gatewayHeld).map(s => s.name);
      return {
        detail: `Present: ${required.join(', ')}${optional.length ? `. Not configured (routes using them cannot run): ${optional.join(', ')}` : ''}${delegated.length ? `. Held by the egress gateway, not this container: ${delegated.join(', ')}` : ''}`,
        observed: Object.fromEntries(list.map(s => [s.name, s.fingerprint ? `present, ${s.fingerprint}` : s.present])),
      };
    },
  );
}

async function anchoring(client: PinClient, token: string, checks: Checks, facts: Facts, options: IqOptions) {
  await checks.run(
    meta('IQ-ANCHOR', 'Trail anchoring is configured with the expected key', ['FR-04', 'INV-07']),
    async () => {
      const a = facts.anchoring;
      expect(a.configured, 'Trail anchoring is not configured (PIN_ANCHOR_WITNESS_URL, PIN_ANCHOR_DIR)');
      if (options.anchorPublicKeyPem) {
        const expected = keyIdOf(publicKeyFromPem(options.anchorPublicKeyPem));
        expect(expected === a.keyId, `Server key ${a.keyId} differs from the expected key ${expected}`);
      }
      const schedule = a.intervalMs ? `every ${Math.round(a.intervalMs / 60000)} min` : 'schedule off';
      return {
        detail: `Key ${a.keyId}${options.anchorPublicKeyPem ? ' (matches the expected public key)' : ' (no expected key given)'}, ${schedule}, TSA ${a.tsaUrl ?? 'not configured'}`,
        observed: { keyId: a.keyId, intervalMs: a.intervalMs, tsaUrl: a.tsaUrl },
      };
    },
  );
  await witness(checks, facts);
  await checks.run(
    meta('IQ-TRAIL', 'The administrator workspace Trail verifies against its signed anchors', [
      'INV-07',
      'FR-04',
      'M0-3',
    ]),
    async () => {
      const verified = await client.api('GET', '/admin/trail/verify', token);
      expect(verified.status === 200, `Trail verification returned ${verified.status}: ${verified.body?.error ?? ''}`);
      expect(verified.body.valid, `Trail does not verify: ${(verified.body.issues ?? []).slice(0, 3).join('; ')}`);
      return {
        detail: `${verified.body.events} events verified, ${verified.body.anchorsChecked} anchors checked, ${verified.body.unanchoredEvents} after the latest anchor`,
        observed: {
          events: verified.body.events,
          anchorsChecked: verified.body.anchorsChecked,
          head: verified.body.head?.hash ?? null,
        },
      };
    },
  );
}

/** The anchor key must live in the witness, out of reach of the app process that writes the Trail (FR-36). */
function witness(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-WITNESS', 'The anchor key is held by the anchor witness and the app cannot read it', [
      'FR-36',
      'FR-04',
      'INV-07',
    ]),
    async () => {
      const a = facts.anchoring;
      expect(a.configured, 'Trail anchoring is not configured');
      expect(
        a.signer === 'witness',
        'Anchors are signed inside the app process (local signer, tests and development only); set PIN_ANCHOR_WITNESS_URL',
      );
      expect(
        a.keyReadableByApp === false,
        `The app can read the witness private key at ${(a.keyReadableAt ?? []).join(', ') || 'an unknown path'}`,
      );
      return {
        detail: `Witness ${a.witness} signs with key ${a.keyId}; no file the app can read holds that private key. TSA ${a.tsaUrl ?? 'not configured'}`,
        observed: { signer: a.signer, witness: a.witness, keyId: a.keyId, keyReadableByApp: a.keyReadableByApp },
      };
    },
  );
}

function egress(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-EGRESS', 'Egress allowlists are explicit and hosted routes use TLS', ['INV-12', 'M4-6']),
    async () => {
      const e = facts.egress;
      const lists: Record<string, string[]> = {
        smtp: e.smtpAllowedHosts,
        tsa: e.tsaAllowedHosts,
        kms: e.kmsAllowedHosts,
      };
      const wild = Object.entries(lists)
        .filter(([, hosts]) => hosts.some(h => h.includes('*')))
        .map(([k]) => k);
      expect(!wild.length, `Wildcard entries in the ${wild.join(', ')} allowlist`);
      const plain = e.modelRoutes.filter((r: Facts) => r.location === 'hosted' && !r.https).map((r: Facts) => r.route);
      expect(!plain.length, `Hosted routes without https: ${plain.join(', ')}`);
      const routes = e.modelRoutes.map((r: Facts) => `${r.route} (${r.location}, ${r.host})`).join(', ');
      return {
        detail: `Model routes: ${routes || 'none'}. SMTP: ${lists.smtp.join(', ') || 'none'}. TSA: ${lists.tsa.join(', ') || 'none'}. KMS: ${lists.kms.join(', ') || 'none'}. Webhooks: ${e.webhookDestinations.join(', ')}. Network firewalls remain the operator's control.`,
        observed: {
          modelRoutes: routes,
          smtp: lists.smtp.join(','),
          tsa: lists.tsa.join(','),
          kms: lists.kms.join(','),
        },
      };
    },
  );
}

/** FR-37: the app holds no provider key, cannot reach model hosts itself, and the gateway trusts its ticket key. */
export function gatewayCheck(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-GATEWAY', 'Model egress leaves only through the ticket-checking gateway', ['FR-37', 'INV-08', 'INV-12']),
    async (): Promise<Outcome> => {
      const g = facts.gateway;
      if (!g?.configured)
        return {
          status: 'info',
          detail: `No egress gateway (PIN_EGRESS_GATEWAY_URL unset): the app dispatches itself and holds the provider keys. Ticket key ${g?.ticketKeyId} (${g?.ticketKeySource}).`,
          observed: { configured: false },
        };
      expect(g.ticketKeySource === 'file', 'The admission ticket key is per-process; set PIN_ADMISSION_KEY_FILE');
      expect(g.gatewayTrusts, `The gateway at ${g.url} does not answer its health check`);
      expect(
        g.gatewayTrusts.includes(g.ticketKeyId),
        `The gateway does not trust the app's ticket key ${g.ticketKeyId}`,
      );
      expect(!g.appCredentials.length, `The app container holds provider credentials: ${g.appCredentials.join(', ')}`);
      const direct = g.directReach.filter((r: Facts) => r.reachable).map((r: Facts) => `${r.route} (${r.host})`);
      expect(!direct.length, `The app can reach model hosts directly: ${direct.join(', ')}`);
      return {
        detail: `Gateway ${g.url} trusts ticket key ${g.ticketKeyId}; no provider credential in the app; no direct route to ${g.directReach.map((r: Facts) => r.host).join(', ') || 'any model host'}`,
        observed: {
          url: g.url,
          ticketKeyId: g.ticketKeyId,
          unreachable: g.directReach.map((r: Facts) => r.host).join(','),
        },
      };
    },
  );
}

function extraction(checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-EXTRACT', 'Untrusted documents are parsed by an isolated extraction worker', ['INV-10', 'FR-16']),
    async (): Promise<Outcome> => {
      const e = facts.extraction;
      if (!e?.configured)
        return {
          status: 'info',
          detail:
            'No extraction worker configured (PIN_EXTRACT_URL): PDF and DOCX uploads are refused; TXT and Markdown work',
          observed: { configured: false },
        };
      expect(e.reachable, `Extraction worker at ${e.host} is not usable: ${e.problem}`);
      // Evaluated here on the worker's report, not by the worker: a worker cannot mark its own report as passing.
      const problems = isolationProblems(e.worker?.isolation);
      expect(!problems.length, `Extraction worker isolation: ${problems.join('; ')}`);
      const i = e.worker.isolation;
      return {
        detail: `Worker ${e.worker.version} at ${e.host}: uid ${i.uid}, read-only root, no secret files or credential variables, no connection to ${i.egress.target}. Self-reported by the worker; the deployment definitions are the primary control`,
        observed: { host: e.host, version: e.worker.version, uid: i.uid, egressProbe: i.egress.target },
      };
    },
  );
}

function transport(client: PinClient, checks: Checks, facts: Facts) {
  return checks.run(
    meta('IQ-TLS', 'Transport security matches how the service is reached', ['FR-03', 'INV-12']),
    async () => {
      const url = new URL(client.origin);
      const health = await client.call('GET', '/health');
      const hsts = health.headers.get('strict-transport-security');
      if (url.protocol === 'https:') {
        expect(
          hsts && /max-age=\d{6,}/.test(hsts),
          'Reached over https, but no Strict-Transport-Security header (set PIN_HSTS=1)',
        );
        return { detail: `https with HSTS (${hsts})`, observed: { protocol: 'https', hsts } };
      }
      expect(loopback(url.hostname), `Plain HTTP to a non-loopback host (${url.hostname}); put TLS in front of Pin`);
      return {
        status: 'info',
        detail: `Plain HTTP on loopback (${url.host}); any non-local access must go through TLS. Server HSTS setting: ${facts.transport.hsts ? 'on' : 'off'}`,
        observed: { protocol: 'http', hsts: facts.transport.hsts },
      };
    },
  );
}

function backupTimer(checks: Checks, unit: string) {
  return checks.run(
    meta('IQ-BACKUP', 'The scheduled backup timer is installed', ['M5-5']),
    async (): Promise<Outcome> => {
      const enabled = await promisify(execFile)('systemctl', ['is-enabled', unit]).then(
        r => r.stdout.trim(),
        () => undefined,
      );
      if (enabled === 'enabled') return { detail: `${unit} is enabled`, observed: { unit, state: enabled } };
      const installed = await access(`/etc/systemd/system/${unit}`).then(
        () => true,
        () => false,
      );
      expect(!installed, `${unit} is installed but not enabled`);
      return {
        status: 'info',
        detail: `${unit} not detectable from this host; run the IQ on the Docker host or confirm the backup schedule by hand`,
        observed: { unit },
      };
    },
  );
}
