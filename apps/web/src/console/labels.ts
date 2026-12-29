// Plain labels for technical ids. Unknown ids come back unchanged, so a new server value is never hidden.
const toolLabels: Record<string, string> = {
  'documents.read': 'Read documents',
  'documents.analyze': 'Analyse documents',
  'documents.write': 'Write documents',
  'apps.lookup': 'Look up in applications',
  'apps.browser': 'Use an application in the browser',
  'apps.write': 'Change data in applications',
};
const scopeLabels: Record<string, string> = {
  'runs:read': 'See runs',
  'runs:write': 'Start runs',
  'sources:write': 'Add sources',
  'proposals:write': 'Propose changes',
  'commands:execute': 'Run approved commands',
  'evidence:read': 'Read evidence',
  'mcp:tools': 'Use the MCP server',
};
const provenanceLabels: Record<string, string> = {
  'owned-artifact': 'Owned model file',
  'provider-snapshot': 'Provider snapshot',
  'mutable-alias': 'Provider alias that can change',
};
const statusLabels: Record<string, string> = {
  pending: 'Waiting to send',
  dispatching: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Failed',
  skipped: 'Skipped',
  uncertain: 'Outcome unknown',
  held: 'Amount held',
  settled: 'Settled',
  reconciled: 'Reconciled by an administrator',
  released: 'Released',
};
const destinationLabels: Record<string, string> = {
  fixture: 'Synthetic application fixture',
  'granted-folder': 'Folders on a Mac that the person explicitly granted',
};

const lookup = (table: Record<string, string>) => (id: string) => table[id] ?? id;
export const toolLabel = lookup(toolLabels);
export const scopeLabel = lookup(scopeLabels);
export const provenanceLabel = lookup(provenanceLabels);
export const statusLabel = lookup(statusLabels);
export const destinationLabel = lookup(destinationLabels);

/** "Plain label (id)" for text where markup is not possible; the id is dropped when no label is known. */
export function withId(label: (id: string) => string, id: string) {
  return label(id) === id ? id : `${label(id)} (${id})`;
}
