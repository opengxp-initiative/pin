import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnchorConfig } from './anchor-config.ts';
import type { Context } from './context.ts';
import type pg from 'pg';
import type { Db, Scope } from './store.ts';
import {
  ChainVerifier,
  checkpointAnchorIssue,
  openAnchor,
  parseAnchorFile,
  chainHead,
  readChain,
  verifyStoredChain,
  type AnchorStatement,
  type ChainLink,
  type SignedAnchor,
} from './trail-chain.ts';

const LOCK_KEY = 710006;
const WORKSPACE_LOCK_KEY = 710008;
export const ANCHOR_FILE = 'anchors.jsonl';
type Head = { seq: number; hash: string };
type Trigger = AnchorStatement['trigger'];

/**
 * Has each workspace's Trail head signed with a key the database never holds, on a schedule and on demand, and keeps
 * every anchor twice: appended to an export file outside the database volume (authoritative), then in
 * trail_anchors (for queries). In production the key is held by the anchor witness, which also keeps its own head
 * log and refuses any head that does not extend what it signed. See docs/architecture/trail-anchoring.md.
 */
export class TrailAnchors {
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private c: Context,
    readonly config?: AnchorConfig,
  ) {}

  get enabled() {
    return Boolean(this.config);
  }

  start() {
    if (!this.config?.intervalMs) return;
    this.c.workers.every('trail-anchors', this.config.intervalMs, () => this.anchorAll());
  }

  /** One scheduled pass. A second instance skips while another holds the lock. Returns the anchors written. */
  async anchorAll() {
    const client = await this.c.store.pool.connect();
    const written: SignedAnchor[] = [];
    try {
      if (!(await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])).rows[0].ok) return written;
      try {
        for (const workspace of await this.c.store.listAcrossWorkspaces('workspace')) {
          const scope = await this.c.store.requireScope(workspace.id);
          const anchor = await this.anchorWorkspace(scope, 'scheduled').catch(error => {
            this.c.app.log.error({ err: error, workspace: scope.workspace }, 'Trail anchor refused');
          });
          if (anchor) written.push(anchor);
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
      }
    } finally {
      client.release();
    }
    return written;
  }

  /** Anchors the committed head. A scheduled pass skips a head that is already anchored. */
  async anchorWorkspace(scope: Scope, trigger: Trigger) {
    return this.withAnchorLock(scope.workspace, async client => {
      const head = await chainHead(client, scope.workspace);
      if (!head) return undefined;
      const latest = trigger === 'scheduled' && (await this.latestTrusted(scope.workspace, client));
      // Same position but another hash is a rewritten head: it goes on to requireExtends and is refused.
      if (latest && latest.seq === head.seq && latest.hash === head.hash) return undefined;
      return this.anchorHead(scope, head, trigger, client);
    });
  }

  /**
   * Commits `work`, then has the head of the event it returns signed: the witness only ever sees committed heads.
   * This workspace's anchoring lock is held across both steps on every instance, so no other anchor moves the
   * witness past the event in between; a head that is already anchored keeps its anchor. When signing fails the
   * commit stands, `anchor` is null and `failure` says why. Without anchoring configured it only commits.
   */
  async commitAndSign<T, E extends Head>(scope: Scope, work: (tx: pg.PoolClient) => Promise<{ value: T; event: E }>) {
    type Signed = { value: T; event: E; anchor: SignedAnchor | null; failure?: Error };
    if (!this.enabled) return { ...(await this.c.store.transaction(work)), anchor: null } as Signed;
    return this.withAnchorLock(scope.workspace, async (client): Promise<Signed> => {
      const { value, event } = await this.c.store.transactionOn(client, work);
      try {
        const head = { seq: event.seq, hash: event.hash };
        const anchor = await this.anchorHead(scope, head, 'evidence-export', client);
        return { value, event, anchor: { statement: anchor.statement, signature: anchor.signature } };
      } catch (error) {
        this.c.app.log.error({ err: error, workspace: scope.workspace }, 'Signing a committed event failed');
        return { value, event, anchor: null, failure: error as Error };
      }
    });
  }

  /** Runs `work` on one connection holding this workspace's anchoring lock, on every instance. */
  private async withAnchorLock<T>(workspace: string, work: (client: pg.PoolClient) => Promise<T>) {
    const client = await this.c.store.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('SELECT pg_advisory_lock($1, hashtext($2))', [WORKSPACE_LOCK_KEY, workspace]);
      try {
        return await work(client);
      } finally {
        await client
          .query('SELECT pg_advisory_unlock($1, hashtext($2))', [WORKSPACE_LOCK_KEY, workspace])
          .catch((error: Error) => (broken = error));
      }
    } finally {
      // A connection that could not unlock is closed, which releases its session locks.
      client.release(broken);
    }
  }

  /**
   * Signs `head` after checking that the chain since the last anchor still extends it. The signer (the witness in
   * production) checks that again against its own record. An evidence export of a head that is already anchored
   * reuses that anchor: the witness never signs the same head twice.
   */
  private async anchorHead(scope: Scope, head: Head, trigger: Trigger, client: Db) {
    const config = this.require();
    await this.requireExtends(scope.workspace, client);
    const latest = await this.latestTrusted(scope.workspace, client);
    if (trigger === 'evidence-export' && latest?.seq === head.seq && latest.hash === head.hash)
      return { statement: latest.statement, signature: latest.signature, tsa: latest.tsa ?? null } as SignedAnchor;
    const request = { workspace: scope.workspace, tenant: scope.tenant, trigger, head };
    const anchor = await config.signer.anchor(request, after => this.segment(scope.workspace, after, client));
    this.requireSigns(anchor, scope, head);
    await this.record(scope, head, anchor, client);
    return anchor;
  }

  /** Checked before it is kept: a line in the append-only export is never taken back, and verify reads every line. */
  private requireSigns(anchor: SignedAnchor, scope: Scope, head: Head) {
    const key = this.require().signer.publicKey;
    const signsHead =
      !checkpointAnchorIssue(anchor, key, { workspace: scope.workspace, ...head }) &&
      this.open(anchor).statement?.tenant === scope.tenant;
    if (!signsHead)
      throw Object.assign(new Error('The anchor signer returned an anchor that does not sign this head'), {
        statusCode: 502,
      });
  }

  /** The stored, committed chain after `after`. */
  private async segment(workspace: string, after: number, client: Db) {
    const links: ChainLink[] = [];
    await readChain(client, workspace, link => links.push(link), after);
    return links;
  }

  /** Verifies the stored chain against every signed anchor, and the database copy against the export file. */
  async verify(workspace: string) {
    const config = this.require();
    const exported = await this.exported(workspace);
    const stored = await this.stored(workspace, this.c.store.pool);
    const known = new Set(exported.anchors.map(a => a.signature));
    const missing = stored.filter(a => !known.has(a.signature));
    const report = await verifyStoredChain(
      this.c.store.pool,
      workspace,
      [...exported.anchors, ...missing],
      config.signer.publicKey,
    );
    if (missing.length)
      report.issues.push(`${missing.length} anchor(s) in the database are missing from the external export`);
    report.issues.push(...exported.problems);
    report.valid = report.issues.length === 0;
    return {
      ...report,
      keyId: config.signer.keyId,
      exportOnly: exported.anchors.length - (stored.length - missing.length),
    };
  }

  async list(workspace: string, limit: number) {
    const rows = (
      await this.c.store.pool.query(
        'SELECT statement,signature,tsa FROM trail_anchors WHERE workspace=$1 ORDER BY seq DESC,id DESC LIMIT $2',
        [workspace, limit],
      )
    ).rows;
    return rows.map(row => ({
      ...JSON.parse(row.statement),
      statement: row.statement,
      signature: row.signature,
      tsa: row.tsa,
    }));
  }

  /** Opens an anchor embedded in an evidence bundle with this server's key. */
  open(anchor: SignedAnchor) {
    return openAnchor(anchor, this.require().signer.publicKey);
  }

  private async requireExtends(workspace: string, client: Db) {
    const last = await this.latestTrusted(workspace, client);
    if (!last) return;
    const anchor = { statement: last.statement, signature: last.signature };
    const verifier = new ChainVerifier(workspace, [anchor], this.require().signer.publicKey, null);
    await readChain(client, workspace, link => verifier.add(link), last.seq - 1);
    const report = verifier.report();
    if (!report.valid)
      throw Object.assign(new Error('The Trail no longer extends its last signed anchor; anchoring is refused'), {
        statusCode: 409,
        issues: report.issues,
      });
  }

  /** The newest database anchor whose signature verifies; forged rows are ignored here and reported by verify. */
  private async latestTrusted(workspace: string, client: Db) {
    for (const anchor of await this.stored(workspace, client)) {
      const opened = this.open(anchor);
      if (!opened.problem)
        return { ...opened.statement!, statement: anchor.statement, signature: anchor.signature, tsa: anchor.tsa };
    }
    return undefined;
  }

  private async record(scope: Scope, head: Head, anchor: SignedAnchor, client: Db) {
    const config = this.require();
    // File first: a crash in between leaves an export-only anchor, which is harmless; a database-only one is not.
    const line = JSON.stringify(anchor) + '\n';
    const write = this.writing
      .catch(() => undefined)
      .then(() => appendFile(join(config.dir, ANCHOR_FILE), line, { mode: 0o600 }));
    this.writing = write;
    await write;
    await client.query(
      `INSERT INTO trail_anchors(workspace,tenant,seq,hash,key_id,statement,signature,tsa) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        scope.workspace,
        scope.tenant,
        head.seq,
        head.hash,
        config.signer.keyId,
        anchor.statement,
        anchor.signature,
        anchor.tsa,
      ],
    );
  }

  private async stored(workspace: string, client: Db): Promise<SignedAnchor[]> {
    return (
      await client.query(
        'SELECT statement,signature,tsa FROM trail_anchors WHERE workspace=$1 ORDER BY seq DESC,id DESC',
        [workspace],
      )
    ).rows;
  }

  private async exported(workspace: string) {
    const text = await readFile(join(this.require().dir, ANCHOR_FILE), 'utf8').catch(() => '');
    const { anchors, problems } = parseAnchorFile(text);
    return { anchors: anchors.filter(a => workspaceOf(a) === workspace), problems };
  }

  private require() {
    if (!this.config)
      throw Object.assign(new Error('Trail anchoring is not configured on this server'), { statusCode: 409 });
    return this.config;
  }
}

const workspaceOf = (anchor: SignedAnchor) => {
  try {
    return JSON.parse(anchor.statement).workspace as string;
  } catch {
    return undefined;
  }
};
