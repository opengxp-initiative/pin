import { eventTypesWhere, type ReviewSection } from '@pin/core/events';

// Types are grouped by what a reviewer asks about them (the `review` field of the event catalog in @pin/core/events).
// Chat content never appears here, only the type and the actor.
const inSection = (section: ReviewSection) => eventTypesWhere(spec => spec.review === section) as string[];

export const PRIVILEGED = inSection('privileged');
export const POLICY_REGISTRY = inSection('policyRegistry');
// Changes the code always records a reason for. A missing one means a path skipped the rule.
export const REASON_REQUIRED = eventTypesWhere(spec => spec.reason === true) as string[];
export const SECTIONS = {
  privilegedChanges: PRIVILEGED,
  policyRegistryChanges: POLICY_REGISTRY,
  failedAuthentications: inSection('failedAuthentication'),
  freshAuthFailures: inSection('freshAuthFailure'),
  deletionsExpiries: inSection('deletionExpiry'),
  uncertainOutcomes: inSection('uncertainOutcome'),
};
export const sectionTypes = {
  failures: [...SECTIONS.failedAuthentications, ...SECTIONS.freshAuthFailures] as string[],
};
export const ADMIN_TYPES = [...PRIVILEGED, ...POLICY_REGISTRY];
