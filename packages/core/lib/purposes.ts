/**
 * What a fresh authentication is for. An OIDC step-up ticket is bound to exactly one of these strings,
 * so a confirmation given for one decision can never authorise another. Client and server share this list.
 */
export const purposes = {
  gateDecide: (proposalId: string, digest: string) => `gate.decide:${proposalId}:${digest}`,
  evaluationReview: (runId: string, caseIndex: number) => `evaluation.review:${runId}:${caseIndex}`,
  workspaceCreate: (workspaceId: string) => `workspace.create:${workspaceId}`,
  retentionPolicy: () => 'retention.policy',
  rolesAssign: (userId: string) => `roles.assign:${userId}`,
  legalHoldSet: () => 'legal-hold.set',
  legalHoldLift: (holdId: string) => `legal-hold.lift:${holdId}`,
  budgetReconcile: (reservationId: string) => `budget.reconcile:${reservationId}`,
  agentPropose: () => 'agent.propose',
  agentRevise: (agentId: string) => `agent.revise:${agentId}`,
  agentDecide: (agentId: string, version: number) => `agent.decide:${agentId}:v${version}`,
  modelPropose: () => 'model.propose',
  modelRevise: (route: string) => `model.revise:${route}`,
  modelDecide: (route: string, version: number) => `model.decide:${route}:v${version}`,
  usecasePropose: () => 'usecase.propose',
  usecaseRevise: (usecaseId: string) => `usecase.revise:${usecaseId}`,
  usecaseDecide: (usecaseId: string, version: number) => `usecase.decide:${usecaseId}:v${version}`,
  qualificationRun: (usecaseId: string, revisionId: string) => `qualification.run:${usecaseId}:${revisionId}`,
  qualificationReview: (resultId: string) => `qualification.review:${resultId}`,
  qualificationWaiver: (usecaseId: string, revisionId: string, testsetId: string) =>
    `qualification.waive:${usecaseId}:${revisionId}:${testsetId}`,
  testsetFreeze: (usecaseId: string) => `testset.freeze:${usecaseId}`,
  identityProvider: (providerId: string) => `identity.provider:${providerId}`,
  identitySettings: () => 'identity.settings',
  identityInvite: (userId: string) => `identity.invite:${userId}`,
  identityEmail: (userId: string) => `identity.email:${userId}`,
  scimTokenCreate: (name: string) => `identity.scim-token.create:${name}`,
  scimTokenRevoke: (tokenId: string) => `identity.scim-token.revoke:${tokenId}`,
  schedulePropose: () => 'schedule.propose',
  scheduleRevise: (scheduleId: string) => `schedule.revise:${scheduleId}`,
  scheduleDecide: (scheduleId: string, version: number) => `schedule.decide:${scheduleId}:v${version}`,
  scheduleSettings: () => 'schedule.settings',
  privacyScreening: () => 'privacy.screening',
  contentErase: (conversationId: string) => `content.erase:${conversationId}`,
  auditReviewSign: (from: string, to: string) => `audit-review.sign:${from}:${to}`,
  auditReviewSettings: () => 'audit-review.settings',
  /** Method, full path and `adminBodyDigest` of the body: a ticket for one change cannot carry another payload. */
  adminChange: (method: string, path: string, bodyDigest: string) =>
    `admin:${method.toUpperCase()} ${path}#${bodyDigest}`,
} as const;

/** The two ways to prove a fresh authentication. The OIDC ticket comes from a step-up round trip to the IdP. */
export type FreshProof = { kind: 'password'; password: string } | { kind: 'oidc'; ticket: string };
