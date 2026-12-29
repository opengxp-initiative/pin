// Pure form logic for the Annex 22 record, kept apart from the component so it can be tested in Node.

/** Form state for the Annex 22 record; every value is a string or list the inputs edit directly. */
export interface Annex22Draft {
  intendedUse: string;
  patientSafety: string;
  productQuality: string;
  dataIntegrity: string;
  riskRationale: string;
  gmpCriticality: string;
  testsetIds: string[];
  independence: string;
  criteria: Record<string, string>;
  confidence: string;
  explainability: string;
  reviewRole: string;
  reviewChecks: string;
  monitoringMetrics: string;
  monitoringFrequency: string;
  monitoringOwner: string;
  triggers: string[];
  intervalMonths: string;
  routes: string;
  mode: string;
  preset: string;
}

/** Starts from a stored record (or blank defaults that already include the mandatory triggers). */
export function draftFrom(a: Record<string, any> = {}): Annex22Draft {
  return {
    intendedUse: a.intendedUse ?? '',
    patientSafety: a.risk?.patientSafety ?? 'none',
    productQuality: a.risk?.productQuality ?? 'low',
    dataIntegrity: a.risk?.dataIntegrity ?? 'low',
    riskRationale: a.risk?.rationale ?? '',
    gmpCriticality: a.gmpCriticality ?? 'non-critical',
    testsetIds: a.testData?.testsetIds ?? [],
    independence: a.testData?.independence ?? '',
    criteria: Object.fromEntries(
      (a.acceptanceCriteria ?? [{ metric: 'case-pass-rate', threshold: 1 }]).map((c: any) => [
        c.metric,
        String(c.threshold),
      ]),
    ),
    confidence: a.confidence ?? '',
    explainability: a.explainability ?? '',
    reviewRole: a.humanReview?.role ?? '',
    reviewChecks: a.humanReview?.checks ?? '',
    monitoringMetrics: a.monitoring?.metrics ?? '',
    monitoringFrequency: a.monitoring?.frequency ?? '',
    monitoringOwner: a.monitoring?.owner ?? '',
    triggers: a.reassessment?.triggers ?? ['model-change', 'config-change', 'periodic'],
    intervalMonths: String(a.reassessment?.intervalMonths ?? 12),
    routes: (a.configuration?.routes ?? []).join(', '),
    mode: a.configuration?.mode ?? 'documents',
    preset: a.configuration?.preset ?? 'completeness',
  };
}

/** Sends only sections that are filled in; the server reports what is still missing before approval. */
export function annex22Payload(d: Annex22Draft) {
  const has = (...values: string[]) => values.every(v => v.trim());
  const criteria = Object.entries(d.criteria)
    .filter(([, threshold]) => threshold.trim())
    .map(([metric, threshold]) => ({ metric, threshold: Number(threshold) }));
  const routes = d.routes
    .split(',')
    .map(r => r.trim())
    .filter(Boolean);
  return {
    gmpCriticality: d.gmpCriticality,
    ...(has(d.intendedUse) && { intendedUse: d.intendedUse }),
    ...(has(d.riskRationale) && {
      risk: {
        patientSafety: d.patientSafety,
        productQuality: d.productQuality,
        dataIntegrity: d.dataIntegrity,
        rationale: d.riskRationale,
      },
    }),
    ...(d.testsetIds.length > 0 &&
      has(d.independence) && { testData: { testsetIds: d.testsetIds, independence: d.independence } }),
    ...(criteria.length > 0 && { acceptanceCriteria: criteria }),
    ...(has(d.confidence) && { confidence: d.confidence }),
    ...(has(d.explainability) && { explainability: d.explainability }),
    ...(has(d.reviewRole, d.reviewChecks) && { humanReview: { role: d.reviewRole, checks: d.reviewChecks } }),
    ...(has(d.monitoringMetrics, d.monitoringFrequency, d.monitoringOwner) && {
      monitoring: { metrics: d.monitoringMetrics, frequency: d.monitoringFrequency, owner: d.monitoringOwner },
    }),
    ...(has(d.intervalMonths) && { reassessment: { triggers: d.triggers, intervalMonths: Number(d.intervalMonths) } }),
    ...(routes.length > 0 && { configuration: { routes, mode: d.mode, preset: d.preset } }),
  };
}
