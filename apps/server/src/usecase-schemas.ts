import { z } from 'zod';
import { proofFields } from './fresh-auth.ts';
import { annex22Draft } from './annex22.ts';

/** Id of one immutable use case revision record. */
export const usecaseRevisionId = (usecaseId: string, version: number) => `usecase:${usecaseId}:v${version}`;

// Controlled records have no default retention: the period is a required, reviewed field before approval.
const retentionDays = z.number().int().min(1).max(36500);
const proposal = {
  reason: z.string().min(3),
  ...proofFields,
};
export const proposeBody = z.object({
  name: z.string().min(3).max(100),
  classification: z.enum(['controlled-assistance', 'ordinary']),
  rationale: z.string().min(10).max(2000),
  reviewers: z.array(z.string().min(1)).min(1).max(20),
  retentionDays: retentionDays.optional(),
  annex22: annex22Draft.optional(),
  ...proposal,
});
export const reviseBody = z.object({
  name: z.string().min(3).max(100).optional(),
  classification: z.enum(['controlled-assistance', 'ordinary']).optional(),
  rationale: z.string().min(10).max(2000).optional(),
  reviewers: z.array(z.string().min(1)).min(1).max(20).optional(),
  retentionDays: retentionDays.optional(),
  annex22: annex22Draft.optional(),
  ...proposal,
});
export const decisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  expectedVersion: z.number().int().min(1),
  ...proposal,
});
