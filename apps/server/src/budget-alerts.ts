import { layerSpend, spentTotal, type Layer } from './budget-layers.ts';
import type { Actor, Db } from './store.ts';
import { Store } from './store.ts';

export const thresholds = [80, 100] as const;

/**
 * Records one `budget.threshold` Trail event the first time a layer's period spend reaches 80% and 100% of its cap.
 * The notifier turns these events into notifications. The credential layer has no audience and is skipped.
 */
export async function raiseThresholds(store: Store, actor: Actor, layers: Layer[], runId: string | undefined, tx: Db) {
  // The demo credential and a single firing are not budgets anyone manages, so they raise no threshold alert.
  for (const layer of layers.filter(l => l.scope !== 'credential' && l.scope !== 'firing')) {
    const used = spentTotal(await layerSpend(tx, actor, layer));
    for (const threshold of thresholds) {
      if (used < (layer.capUsd * threshold) / 100) continue;
      const key = `${layer.scope}:${layer.subjectId}:${layer.periodStart?.toISOString()}:${threshold}`;
      if (await store.get('budget-alert', key, actor, tx)) continue;
      await store.put('budget-alert', { id: key, createdAt: new Date().toISOString() }, actor, tx);
      await store.event(
        actor,
        'budget.threshold',
        {
          scope: layer.scope,
          subjectId: layer.subjectId,
          threshold,
          capUsd: layer.capUsd,
          periodStart: layer.periodStart?.toISOString(),
        },
        runId,
        tx,
      );
    }
  }
}
