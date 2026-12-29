import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import type { ModelSpan } from '@pin/privacy';
import type { Config } from './config.ts';
import { requireValue } from './store.ts';

// Only this local module can be loaded. Operator settings select data, never executable code or URLs.
const backend = resolve('apps/pii/gliner.mjs');
type Detector = (text: string, signal: AbortSignal) => Promise<ModelSpan[]>;
let loaded: { directory: string; model: Promise<Detector> } | undefined;
let busy = false;

export function companyAvailable(config: Config, workspace: string) {
  const dir = config.piiDirectory;
  return (
    !!dir &&
    config.piiWorkspaces.includes(workspace) &&
    existsSync(backend) &&
    existsSync(resolve('apps/pii/node_modules/onnxruntime-node')) &&
    ['tokenizer.json', 'model_q4.onnx'].every(name => existsSync(resolve(dir, name)))
  );
}

export async function companySpans(config: Config, workspace: string, text: string) {
  const directory = config.piiDirectory;
  requireValue(
    directory && companyAvailable(config, workspace),
    'Company detector unavailable. Contact your administrator.',
    503,
  );
  requireValue(text.length <= 12000, 'Use a shorter message for the company privacy check.', 413);
  requireValue(!busy, 'Company detector busy. Retry shortly.', 503);
  busy = true;
  try {
    if (loaded?.directory !== directory) {
      const model = import(pathToFileURL(backend).href).then(m => m.loadDetector(directory) as Promise<Detector>);
      loaded = { directory, model };
    }
    const detector = await loaded.model;
    const signal = AbortSignal.timeout(20000);
    const hits = await detector(text, signal);
    signal.throwIfAborted();
    return hits;
  } catch {
    loaded = undefined;
    throw Object.assign(new Error('Company privacy check failed. No message was sent to the assistant.'), {
      statusCode: 503,
    });
  } finally {
    busy = false;
  }
}
