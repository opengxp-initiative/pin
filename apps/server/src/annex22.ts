import { z } from 'zod';
import { routeKey } from './registry-model.ts';
import type { RecordData } from './store.ts';

/**
 * The fields draft EU GMP Annex 22 expects for an AI use case. A proposal may leave sections out;
 * approval of a controlled use case refuses until every section is present and consistent.
 */
const level = z.enum(['none', 'low', 'medium', 'high']);
const text = (max: number) => z.string().trim().min(3).max(max);

export const criterionMetrics = [
  'case-pass-rate',
  'required-phrase-rate',
  'citation-rate',
  'schema-valid-rate',
  'match-rate',
  'forbidden-phrase-violations',
] as const;
export type Metric = (typeof criterionMetrics)[number];
/** Rates must reach the threshold; violation counts must not exceed it. */
export const maximumMetrics: Metric[] = ['forbidden-phrase-violations'];

export const triggerKinds = [
  'model-change',
  'config-change',
  'drift-signal',
  'near-zero-edit-rate',
  'periodic',
] as const;
// Model and configuration changes are enforced technically; the periodic review needs an interval.
const mandatoryTriggers = ['model-change', 'config-change', 'periodic'];

const criterion = z.object({ metric: z.enum(criterionMetrics), threshold: z.number().min(0).max(1000) }).strict();

export const sections = {
  intendedUse: z.string().trim().min(10).max(4000),
  risk: z
    .object({
      patientSafety: level,
      productQuality: level,
      dataIntegrity: level,
      rationale: z.string().trim().min(10).max(4000),
    })
    .strict(),
  // Draft Annex 22 confines generative models to non-critical GMP uses; every Pin route is generative.
  gmpCriticality: z.enum(['non-critical', 'critical']),
  testData: z
    .object({
      testsetIds: z.array(z.string().min(1).max(200)).min(1).max(10),
      independence: z.string().trim().min(10).max(2000),
    })
    .strict(),
  acceptanceCriteria: z.array(criterion).min(1).max(6),
  confidence: text(2000),
  explainability: text(2000),
  humanReview: z.object({ role: text(200), checks: text(2000) }).strict(),
  monitoring: z.object({ metrics: text(1000), frequency: text(200), owner: text(200) }).strict(),
  reassessment: z
    .object({
      triggers: z.array(z.enum(triggerKinds)).min(1).max(5),
      intervalMonths: z.number().int().min(1).max(60),
      driftSignal: text(1000).optional(),
      editRateFloor: z.number().min(0).max(1).optional(),
    })
    .strict(),
  // The qualified configuration: runs of this use case must use one of these routes with this mode and preset.
  configuration: z
    .object({
      routes: z.array(routeKey).min(1).max(5),
      mode: z.enum(['documents', 'apps']),
      preset: z.enum(['completeness', 'general', 'application']),
    })
    .strict(),
};

export const annex22Draft = z.object(sections).partial().strict();
export type Annex22 = z.infer<z.ZodObject<typeof sections>>;

export const sectionLabels: Record<keyof typeof sections, string> = {
  intendedUse: 'intended use',
  risk: 'risk assessment',
  gmpCriticality: 'GMP criticality',
  testData: 'independent test data',
  acceptanceCriteria: 'acceptance criteria',
  confidence: 'confidence notes',
  explainability: 'explainability notes',
  humanReview: 'human-in-the-loop role',
  monitoring: 'monitoring plan',
  reassessment: 'reassessment triggers',
  configuration: 'qualified configuration',
};

/** What still prevents approval, in words a reviewer can act on. Empty when the record is complete. */
export function annex22Gaps(annex22: RecordData | undefined): string[] {
  const fields = annex22 ?? {};
  const missing = (Object.keys(sections) as (keyof typeof sections)[]).filter(key => fields[key] === undefined);
  const gaps = missing.map(key => `missing ${sectionLabels[key]}`);
  if (fields.gmpCriticality === 'critical')
    gaps.push('generative models may only serve non-critical GMP uses (draft Annex 22)');
  const triggers: string[] = fields.reassessment?.triggers ?? [];
  const absent = mandatoryTriggers.filter(kind => fields.reassessment && !triggers.includes(kind));
  if (absent.length) gaps.push(`reassessment triggers must include ${absent.join(', ')}`);
  const metrics = (fields.acceptanceCriteria ?? []).map((c: RecordData) => c.metric);
  if (new Set(metrics).size !== metrics.length) gaps.push('each acceptance metric may appear only once');
  return gaps;
}

/** Proposal and revision bodies merge section by section; a section given replaces the earlier one whole. */
export function mergeAnnex22(previous: RecordData | undefined, changes: RecordData | undefined) {
  if (!previous && !changes) return undefined;
  return { ...previous, ...changes };
}
