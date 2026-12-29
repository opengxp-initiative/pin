import {
  screen,
  screenChat,
  countKinds,
  describeFindings,
  type Action,
  type Kind,
  type ScreenResult,
} from '@pin/privacy';
import type { ResolvedModelRoute } from '@pin/core';
import type { Context } from './context.ts';
import { PrivacyRules } from './privacy-rules.ts';
import { companySpans } from './company-pii.ts';
import { remoteSpans } from './remote-pii.ts';
import { requireValue, type Actor, type Db } from './store.ts';

/** What a run keeps about its screening: decision and counts, never the matched text. */
export interface PrivacyOutcome {
  decision: Action;
  masked: boolean;
  counts: Partial<Record<Kind, number>>;
  rulesVersion: number;
  profile: 'ordinary' | 'controlled';
  location: 'hosted' | 'private';
  route: string;
  entry: 'run' | 'infer' | 'qualification';
  /** A private chat keeps the decision only: kind counts would describe content the organisation must not see. */
  private?: true;
}

export interface Screened {
  text: string;
  outcome: PrivacyOutcome;
  result: ScreenResult;
}

/** Independently enforce policy on what arrives, including requests from clients without local masking. */
export class PrivacyEnforcement {
  private rules: PrivacyRules;

  constructor(private c: Context) {
    this.rules = new PrivacyRules(c.store);
  }

  /** Returns the text to dispatch (masked when policy says so) or throws 422 when the policy blocks it. */
  async enforce(
    actor: Actor,
    text: string,
    where: {
      profile: PrivacyOutcome['profile'];
      route: ResolvedModelRoute;
      entry: PrivacyOutcome['entry'];
      chat?: boolean;
      screeningVersion?: number;
      private?: boolean;
    },
  ): Promise<Screened> {
    const stored = await this.rules.load(actor);
    const location = where.route.location === 'hosted' ? 'hosted' : 'private';
    const chat = where.chat && where.profile === 'ordinary';
    const policy = chat ? stored.rules.chat : undefined;
    if (chat && (where.screeningVersion !== undefined || policy?.detector === 'mac')) {
      // A freshness check, not proof of execution. Independent enforcement requires company mode.
      requireValue(
        where.screeningVersion === stored.version,
        'Privacy rules changed or a Mac check is required. Refresh Pin before sending.',
        409,
      );
    }
    let result = chat
      ? screenChat(text, stored.rules, location)
      : screen(text, stored.rules, { profile: where.profile, location });
    let ruleFindings: ScreenResult['findings'] = [];
    if ((policy?.detector === 'company' || policy?.detector === 'remote') && result.decision !== 'block') {
      const prepared = result.masked;
      requireValue(prepared.length <= 12000, 'Use a shorter message for the company privacy check.', 413);
      let extra: ScreenResult;
      try {
        const spans =
          policy.detector === 'remote'
            ? await remoteSpans(this.c.config.piiServices, actor, policy.serviceId, prepared)
            : await companySpans(this.c.config, actor.workspace, prepared);
        extra = screenChat(prepared, stored.rules, location, spans);
      } catch {
        // Never propagate detector bodies, addresses, transport errors or matched values.
        throw Object.assign(new Error('Company privacy check failed. No message was sent to the assistant.'), {
          statusCode: 503,
        });
      }
      requireValue(
        (await this.rules.load(actor)).version === stored.version,
        'Privacy rules changed. Refresh Pin before sending.',
        409,
      );
      if (extra.decision === 'block') result = extra;
      else if (extra.decision === 'mask') {
        // The two passes use different coordinate spaces. Combine counts, never character offsets.
        ruleFindings = result.findings;
        result = extra;
      }
    }
    const outcome = keptOutcome({
      decision: result.decision,
      masked: result.decision === 'mask',
      counts: countKinds([...ruleFindings, ...result.findings]),
      rulesVersion: stored.version,
      profile: where.profile,
      location,
      route: where.route.route,
      entry: where.entry,
      ...(where.private && { private: true as const }),
    });
    if (result.decision === 'block') {
      await this.record(actor, outcome);
      throw Object.assign(new Error(blockMessage(result, location)), { statusCode: 422 });
    }
    return { text: result.decision === 'mask' ? result.masked : text, outcome, result };
  }

  /** Trail event with kinds and counts only. Pass the run's transaction when it has one. */
  async record(actor: Actor, outcome: PrivacyOutcome, runId?: string, tx?: Db) {
    if (outcome.decision === 'allow') return;
    await this.c.store.event(actor, 'privacy.screened', outcome, runId, tx);
  }
}

/** What may be stored about a screening: a private chat's outcome loses its kind counts. */
const keptOutcome = (outcome: PrivacyOutcome): PrivacyOutcome =>
  outcome.private ? { ...outcome, counts: {} } : outcome;

function blockMessage(result: ScreenResult, location: string) {
  const blocking = result.findings.filter(f => f.action === 'block');
  const where = location === 'hosted' ? 'a hosted model' : 'this model under the workspace privacy policy';
  return `${describeFindings(blocking.length ? blocking : result.findings)} that cannot be sent to ${where}. Remove it or choose a private model.`;
}
