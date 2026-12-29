import { useEffect, useState } from 'react';
import type { PinApi } from './api';

interface Layer {
  exhausted: boolean;
  message: string | null;
}

/** The message of the first limit that stops this person from sending, or nothing. Re-checked as work completes. */
export function useBudgetBlock(api: PinApi, refreshKey: unknown) {
  const [text, setText] = useState('');
  useEffect(() => {
    let current = true;
    api.get<{ layers: Layer[] }>('/me/budget').then(
      budget => current && setText(budget.layers.find(layer => layer.exhausted)?.message ?? ''),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [api, refreshKey]);
  return text;
}
