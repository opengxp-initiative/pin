import { useEffect, useState } from 'react';
import type { PinApi } from '../api';
import { Field } from './Form';

interface Layer {
  scope: string;
  capUsd?: number;
  usedUsd?: number;
  exhausted: boolean;
}

// Shown only when an administrator set a personal cap; team and workspace limits appear only when they stop you.
export function BudgetField({ api }: { api: PinApi }) {
  const [mine, setMine] = useState<Layer>();
  useEffect(() => {
    api.get<{ layers: Layer[] }>('/me/budget').then(
      budget => setMine(budget.layers.find(layer => layer.scope === 'user')),
      () => undefined,
    );
  }, [api]);
  if (mine?.capUsd === undefined) return null;
  const used = mine.usedUsd ?? 0;
  return (
    <Field
      label="Your AI budget"
      help={mine.exhausted ? 'Used up for this period. Ask your administrator.' : undefined}
    >
      ${used.toFixed(2)} of ${mine.capUsd.toFixed(2)} used this month
    </Field>
  );
}
