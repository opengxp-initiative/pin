import { useEffect, useMemo, useState } from 'react';
import {
  describeFindings,
  screen,
  type Action,
  type Context,
  type Finding,
  type ModelSpan,
  type Rules,
  type ScreenResult,
} from '@pin/privacy';
import { native, nativeAvailable, type PinApi, type Profile } from '../api';
import { desktopPlatform } from '../platform';
import { routeOption, routeOptions } from '../models.ts';
import { prepareChatInput } from './chatInput.ts';

export interface Screening {
  result?: ScreenResult;
  decision: Action;
  findings: Finding[];
  /** "Contains an email address and 1 confidential term" */
  summary: string;
  /** Why Send is disabled, without repeating sensitive text. */
  blockReason: string;
  location: Context['location'];
}

const none: Screening = { decision: 'allow', findings: [], summary: '', blockReason: '', location: 'hosted' };
const maxAge = 60_000;

// Bind results to this session. A previous workspace's glossary must never screen a new workspace's draft.
function useRuleBundle(api: PinApi) {
  const [bundle, setBundle] = useState<{ api: PinApi; rules?: Rules }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => setAttempt(n => n + 1), maxAge);
    const refresh = () => setAttempt(n => n + 1);
    window.addEventListener('focus', refresh);
    setBundle(undefined);
    void api.get<{ rules: Rules }>('/privacy/screening/client-rules').then(
      body => live && setBundle({ api, rules: body.rules }),
      () => live && setBundle({ api }),
    );
    return () => {
      live = false;
      window.removeEventListener('focus', refresh);
      clearTimeout(timer);
    };
  }, [api, attempt]);
  const current = bundle?.api === api ? bundle : undefined;
  return { rules: current?.rules, failed: !!current && !current.rules, retry: () => setAttempt(n => n + 1) };
}

export function useClientRules(api: PinApi): Rules | undefined {
  return useRuleBundle(api).rules;
}

export function useChatScreening(api: PinApi, text: string, location: Context['location'], autoMask = true) {
  const { rules, failed, retry } = useRuleBundle(api);
  const detector = rules?.chat?.detector ?? 'off';
  const masking = rules?.chat?.masking ?? 'user';
  const check = useLocalModel(detector === 'mac' ? text.trim() : '', rules);
  const draft = useMemo(() => {
    try {
      const { result, outgoing } = prepareChatInput(text, rules, location, autoMask, check.spans);
      return { screening: describe(location, result), outgoing };
    } catch {
      return { screening: none, outgoing: undefined, error: 'Privacy check failed. Edit your message or retry.' };
    }
  }, [text, rules, location, autoMask, check.spans]);
  const status =
    draft.error ?? (failed ? 'Privacy rules unavailable.' : !rules ? 'Loading privacy rules…' : check.status);
  return {
    ...draft,
    detector,
    masking,
    version: rules?.version,
    status,
    retry: failed || draft.error || check.failed ? retry : undefined,
  };
}

// Serialise repeated edits while native is busy. Results are usable only for this exact text and rule bundle.
let pending: Promise<unknown> = Promise.resolve();
function useLocalModel(prompt: string, rules?: Rules) {
  const [last, setLast] = useState<{ prompt: string; rules: Rules; spans?: ModelSpan[] }>();
  const unavailable = !nativeAvailable || desktopPlatform(navigator.userAgent) !== 'mac';
  const invalid = prompt.length > 12000;
  useEffect(() => {
    setLast(undefined);
    if (!prompt || !rules || unavailable || invalid) return;
    let active = true;
    const timer = setTimeout(() => {
      pending = pending.then(async () => {
        if (!active) return;
        try {
          const spans = await native<ModelSpan[]>('detect_chat_pii', { text: prompt });
          if (active) setLast({ prompt, rules, spans });
        } catch {
          if (active) setLast({ prompt, rules });
        }
      });
    }, 320);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [prompt, rules, unavailable, invalid]);
  const current = last?.prompt === prompt && last.rules === rules ? last : undefined;
  const failed = !!current && !Array.isArray(current.spans);
  const status = !prompt
    ? ''
    : unavailable
      ? 'This workspace requires Pin for Mac with GLiNER.'
      : invalid
        ? 'Shorten your message to 12,000 characters for local detection.'
        : failed
          ? 'Local check failed. Use the GLiNER edition of Pin for Mac.'
          : !current
            ? 'Checking on this Mac…'
            : '';
  return { spans: failed ? undefined : current?.spans, status, failed };
}

/** Hosted until proven otherwise: an unknown route is screened as the stricter case. */
export function routeLocation(profile: Profile | undefined, route: string | null | undefined): Context['location'] {
  if (!route) return 'hosted';
  const location = routeOption(route, profile?.modelRoutes).location;
  return location === 'company-private' || location === 'test' ? 'private' : 'hosted';
}

/** An approved company-private route to offer instead of a hosted one. */
export function privateRouteOption(profile: Profile | undefined) {
  return routeOptions(profile).find(option => option.location === 'company-private');
}

/** Screens synchronously on every change: the engine needs well under a millisecond for a typical message. */
export function useScreening(rules: Rules | undefined, text: string, context: Context): Screening {
  return useMemo(() => {
    if (!rules || !text.trim()) return { ...none, location: context.location };
    return describe(context.location, screen(text, rules, context));
  }, [rules, text, context.profile, context.location]);
}

function describe(location: Context['location'], result?: ScreenResult): Screening {
  if (!result) return { ...none, location };
  return {
    result,
    decision: result.decision,
    findings: result.findings,
    summary: describeFindings(result.findings),
    blockReason: result.decision === 'block' ? reason(result.findings, location) : '',
    location,
  };
}

/** Label and enabled state of the send button for a decision. */
export function sendControl(screening: Screening, base = 'Send') {
  if (screening.decision === 'block') return { label: base, disabled: true };
  if (screening.decision === 'mask') return { label: `${base} masked`, disabled: false };
  if (screening.decision === 'warn') return { label: `${base} anyway`, disabled: false };
  return { label: base, disabled: false };
}

function reason(findings: Finding[], location: Context['location']) {
  const hit = findings.find(f => f.action === 'block') ?? findings[0];
  if (hit.unevaluated) return 'A workspace privacy pattern failed. Contact your administrator.';
  const label = hit.label.charAt(0).toUpperCase() + hit.label.slice(1);
  return location === 'hosted'
    ? `${label} can’t be sent to a hosted model`
    : `${label} isn’t allowed by this workspace’s privacy policy`;
}
