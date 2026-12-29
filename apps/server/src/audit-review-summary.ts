import type { Db, RecordData, Scope } from './store.ts';
import { GENESIS, linkIntact, readChain } from './trail-chain.ts';
import { ADMIN_TYPES, REASON_REQUIRED, SECTIONS, sectionTypes } from './audit-review-types.ts';

export interface ReviewSettings {
  frequencyDays: number;
  /** Failures by one identity within the period that make the review stop and look. */
  authFailureThreshold: number;
  businessHours: { startHour: number; endHour: number; days: number[]; timeZone: string };
}

export const defaultReviewSettings: ReviewSettings = {
  frequencyDays: 30,
  authFailureThreshold: 5,
  businessHours: { startHour: 7, endHour: 19, days: [1, 2, 3, 4, 5], timeZone: 'UTC' },
};

const ROW_CAP = 200;
const none = { runs: 0, ended: 0 };
const GAP_SCAN_CAP = 2_000_000;

export type SectionKey = keyof typeof SECTIONS | 'outOfHoursAdmin';
/** When a person's access was last switched off, from the Trail. Absent for people deactivated without a dated event. */
export type Deactivations = Map<string, { seq: number; at: string }>;
export interface Row {
  seq: number;
  type: string;
  actorId: string;
  at: string;
}
export interface Flag {
  id: string;
  severity: 'attention' | 'info';
  title: string;
  detail: string;
  seqs: number[];
}

/** Metadata-only picture of the Trail for one period. Everything here is derived from the Trail alone. */
export class TrailSummary {
  constructor(
    private db: Db,
    private scope: Scope,
    private settings: ReviewSettings,
    private inactiveUsers: Set<string>,
    private deactivations: Deactivations = new Map(),
  ) {}

  async build(from: Date, to: Date) {
    const window = await this.window(from, to);
    if (!window) {
      const empty = await this.assemble(from, to, null, [], [], await this.verifyChain(null));
      return { ...empty, privateChats: none };
    }
    const byType = await this.counts(window);
    const rows = await this.classified(window);
    const actors = await this.actorCounts(window);
    const after = await this.afterDeactivation(window);
    const summary = await this.assemble(from, to, window, byType, rows, await this.verifyChain(window), actors, after);
    return { ...summary, privateChats: await this.privateChats(window) };
  }

  /** Private chats as two numbers: runs started and chats ended (erased). Nothing about who, what or how long. */
  private async privateChats(w: { lo: number; hi: number }) {
    const r = await this.db.query(
      `SELECT count(*) FILTER (WHERE type='run.created' AND data->>'private'='true')::int runs,
              count(*) FILTER (WHERE type='content.erased' AND data->>'reason' LIKE 'private-chat-%')::int ended
         FROM events WHERE workspace=$1 AND seq BETWEEN $2 AND $3`,
      [this.scope.workspace, w.lo, w.hi],
    );
    return { runs: r.rows[0].runs as number, ended: r.rows[0].ended as number };
  }

  /** The period is a seq range: seq is the chain order, and `created_at` can lag it for a long transaction. */
  private async window(from: Date, to: Date) {
    const r = await this.db.query(
      `SELECT min(seq) lo, max(seq) hi FROM events WHERE workspace=$1 AND created_at>=$2 AND created_at<$3`,
      [this.scope.workspace, from, to],
    );
    return r.rows[0].lo == null ? null : { lo: Number(r.rows[0].lo), hi: Number(r.rows[0].hi) };
  }

  private async counts(w: { lo: number; hi: number }) {
    const r = await this.db.query(
      `SELECT type, count(*)::int n FROM events WHERE workspace=$1 AND seq BETWEEN $2 AND $3 GROUP BY type ORDER BY type`,
      [this.scope.workspace, w.lo, w.hi],
    );
    return r.rows.map(x => ({ type: x.type as string, count: x.n as number }));
  }

  private async actorCounts(w: { lo: number; hi: number }) {
    const r = await this.db.query(
      `SELECT actor_id, count(*)::int n, min(seq) first FROM events WHERE workspace=$1 AND seq BETWEEN $2 AND $3 GROUP BY actor_id`,
      [this.scope.workspace, w.lo, w.hi],
    );
    return r.rows.map(x => ({ actorId: x.actor_id as string, count: x.n as number, firstSeq: Number(x.first) }));
  }

  /** Events by each person after the Trail dates their deactivation. Counts and a seq only. */
  private async afterDeactivation(w: { lo: number; hi: number }) {
    const dated = [...this.deactivations].filter(([id]) => this.inactiveUsers.has(id));
    if (!dated.length) return new Map<string, { count: number; firstSeq: number }>();
    const r = await this.db.query(
      `SELECT e.actor_id, count(*)::int n, min(e.seq) first
         FROM events e JOIN unnest($2::text[], $3::bigint[]) d(u, s) ON e.actor_id = d.u AND e.seq > d.s
        WHERE e.workspace=$1 AND e.seq BETWEEN $4 AND $5 GROUP BY e.actor_id`,
      [this.scope.workspace, dated.map(([id]) => id), dated.map(([, d]) => d.seq), w.lo, w.hi],
    );
    return new Map<string, { count: number; firstSeq: number }>(
      r.rows.map(x => [x.actor_id as string, { count: x.n as number, firstSeq: Number(x.first) }]),
    );
  }

  /** Only types a reviewer asks about leave SQL. `data` is read for one boolean (was a reason given) and dropped. */
  private async classified(w: { lo: number; hi: number }) {
    const types = [...new Set([...Object.values(SECTIONS).flat(), ...ADMIN_TYPES, ...REASON_REQUIRED])];
    const r = await this.db.query(
      `SELECT seq,type,actor_id,created_at,(btrim(coalesce(data->>'reason',''))<>'') has_reason,
              CASE WHEN type='auth.failed' THEN greatest(coalesce((data->>'failures')::int,1),1) ELSE 1 END weight
         FROM events WHERE workspace=$1 AND seq BETWEEN $2 AND $3 AND type=ANY($4) ORDER BY seq`,
      [this.scope.workspace, w.lo, w.hi, types],
    );
    return r.rows.map(x => ({
      seq: Number(x.seq),
      type: x.type as string,
      actorId: x.actor_id as string,
      at: (x.created_at as Date).toISOString(),
      hasReason: x.has_reason as boolean,
      weight: x.weight as number,
    }));
  }

  /** Recomputes every link in the period and joins it to the event just before. Content stays sealed: only hashes are read. */
  private async verifyChain(w: { lo: number; hi: number } | null) {
    if (!w) return { verified: true, checked: 0, headSeq: null, headHash: null, brokenAt: null as number | null };
    const before = await this.db.query(
      `SELECT hash FROM events WHERE workspace=$1 AND seq<$2 ORDER BY seq DESC LIMIT 1`,
      [this.scope.workspace, w.lo],
    );
    let previous: string = before.rows[0]?.hash ?? GENESIS;
    let checked = 0;
    let brokenAt: number | null = null;
    let head = { seq: null as number | null, hash: null as string | null };
    await readChain(
      this.db,
      this.scope.workspace,
      link => {
        if (!linkIntact(link, previous)) {
          brokenAt = link.seq;
          return false;
        }
        previous = link.hash;
        head = { seq: link.seq, hash: link.hash };
        checked++;
      },
      w.lo - 1,
      w.hi,
    );
    return { verified: brokenAt === null, checked, headSeq: head.seq, headHash: head.hash, brokenAt };
  }

  /** Missing seq values across the whole table. Rolled-back writes leave them, so they are information, not proof. */
  private async seqGaps(w: { lo: number; hi: number }) {
    if (w.hi - w.lo > GAP_SCAN_CAP) return null;
    const r = await this.db.query(
      `SELECT count(*)::int n FROM generate_series($1::bigint,$2::bigint) g(s) WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.seq=g.s)`,
      [w.lo, w.hi],
    );
    return r.rows[0].n as number;
  }

  private outOfHours(at: string) {
    const { startHour, endHour, days, timeZone } = this.settings.businessHours;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      hourCycle: 'h23',
      weekday: 'short',
    }).formatToParts(new Date(at));
    const hour = Number(parts.find(p => p.type === 'hour')!.value);
    const day =
      ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.find(p => p.type === 'weekday')!.value) + 1;
    return !days.includes(day) || hour < startHour || hour >= endHour;
  }

  private async assemble(
    from: Date,
    to: Date,
    w: { lo: number; hi: number } | null,
    byType: { type: string; count: number }[],
    rows: (Row & { hasReason: boolean; weight: number })[],
    chain: Awaited<ReturnType<TrailSummary['verifyChain']>>,
    actors: { actorId: string; count: number; firstSeq: number }[] = [],
    after = new Map<string, { count: number; firstSeq: number }>(),
  ) {
    const strip = ({ seq, type, actorId, at }: Row) => ({ seq, type, actorId, at });
    const sections = {} as Record<SectionKey, { total: number; rows: Row[] }>;
    const pick = (key: SectionKey, list: typeof rows) =>
      (sections[key] = { total: list.length, rows: list.slice(0, ROW_CAP).map(strip) });
    for (const [key, types] of Object.entries(SECTIONS))
      pick(
        key as SectionKey,
        rows.filter(r => (types as readonly string[]).includes(r.type)),
      );
    const admin = rows.filter(r => ADMIN_TYPES.includes(r.type));
    const afterHours = admin.filter(r => this.outOfHours(r.at));
    pick('outOfHoursAdmin', afterHours);
    const unexplained = rows.filter(r => REASON_REQUIRED.includes(r.type) && !r.hasReason);
    const gaps = w ? await this.seqGaps(w) : 0;
    const failureRows = rows.filter(r => sectionTypes.failures.includes(r.type));
    const flags = this.flags({ unexplained, afterHours, actors, after, failureRows, chain, gaps });
    return {
      version: 1,
      period: { from: from.toISOString(), to: to.toISOString() },
      settings: this.settings,
      totals: { events: byType.reduce((n, t) => n + t.count, 0), firstSeq: w?.lo ?? null, lastSeq: w?.hi ?? null },
      byType,
      sections,
      flags,
      chain,
      limits: [
        'Derived from the Trail alone; no chat content or free text is read.',
        'Failed password sign-ins of existing accounts are recorded as sampled counts (first failure and each power of ten per ten-minute window); unknown usernames are not recorded.',
        'Events by a now-deactivated user are judged against the dated deactivation event in the Trail (SCIM); a deactivation without one is listed for checking, not judged.',
        'Hash verification detects alteration of recorded events; it cannot show that an event was never written.',
      ],
    };
  }

  private flags(x: {
    unexplained: Row[];
    afterHours: { seq: number }[];
    actors: { actorId: string; count: number; firstSeq: number }[];
    after: Map<string, { count: number; firstSeq: number }>;
    failureRows: { actorId: string; weight: number }[];
    chain: { verified: boolean; brokenAt: number | null };
    gaps: number | null;
  }): Flag[] {
    const out: Flag[] = [];
    const add = (id: string, severity: Flag['severity'], title: string, detail: string, seqs: number[] = []) =>
      out.push({ id, severity, title, detail, seqs: seqs.slice(0, 50) });
    if (!x.chain.verified)
      add(
        'chain-broken',
        'attention',
        'Hash chain broken',
        `The first event that does not verify is seq ${x.chain.brokenAt}.`,
        [x.chain.brokenAt!],
      );
    if (x.unexplained.length)
      add(
        'admin-change-without-reason',
        'attention',
        'Administrative changes without a recorded reason',
        `${x.unexplained.length} event(s); there should be none.`,
        x.unexplained.map(r => r.seq),
      );
    const failures = new Map<string, number>();
    for (const r of x.failureRows) failures.set(r.actorId, (failures.get(r.actorId) ?? 0) + r.weight);
    const repeated = [...failures].filter(([, n]) => n >= this.settings.authFailureThreshold);
    if (repeated.length)
      add(
        'repeated-auth-failures',
        'attention',
        'Repeated authentication failures',
        repeated.map(([id, n]) => `${id}: ${n}`).join('; '),
      );
    if (x.afterHours.length)
      add(
        'out-of-hours-admin',
        'attention',
        'Administrative activity outside business hours',
        `${x.afterHours.length} event(s) outside the configured hours.`,
        x.afterHours.map(r => r.seq),
      );
    const inactive = this.deactivatedFindings(x.actors, x.after);
    if (inactive.length)
      add(
        'deactivated-user-events',
        'attention',
        'Events by a user who is deactivated now',
        inactive.map(a => a.text).join('; '),
        inactive.map(a => a.seq),
      );
    if (x.gaps)
      add(
        'seq-gaps',
        'info',
        'Sequence numbers missing from the table',
        `${x.gaps} missing value(s). Rolled-back writes leave these; the hash chain is the tamper evidence.`,
      );
    if (x.gaps === null)
      add('seq-gaps-skipped', 'info', 'Sequence gap scan skipped', 'The period spans too many events to scan.');
    return out;
  }

  /** Dated deactivation: only events after it count. Undated (no Trail event): every event is listed for checking. */
  private deactivatedFindings(
    actors: { actorId: string; count: number; firstSeq: number }[],
    after: Map<string, { count: number; firstSeq: number }>,
  ) {
    const found: { text: string; seq: number }[] = [];
    for (const a of actors) {
      if (!this.inactiveUsers.has(a.actorId)) continue;
      const dated = this.deactivations.get(a.actorId);
      if (!dated)
        found.push({ text: `${a.actorId}: ${a.count} (deactivation not dated in the Trail)`, seq: a.firstSeq });
      else if (after.has(a.actorId))
        found.push({
          text: `${a.actorId}: ${after.get(a.actorId)!.count} after deactivation at ${dated.at} (seq ${dated.seq})`,
          seq: after.get(a.actorId)!.firstSeq,
        });
    }
    return found;
  }
}
