import { obj, str } from '@earendil-works/pi-schema';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Context } from './context.ts';
import { requireValue } from './store.ts';
import { SourceIndex } from './source-index.ts';
import { requireFixtureAccess } from './fixture.ts';
export function brokerTools(c: Context, actor: any, run: any): ToolDefinition[] {
  if (run.mode === 'chat') return [];
  if (run.mode === 'documents')
    return [
      {
        name: 'source_search',
        label: 'Retained source search',
        description:
          'Read retained synthetic source chunks for this run. Cite sourceId and chunkId; does not authorize writes.',
        parameters: obj({ query: str({ minLength: 2, maxLength: 300 }) }),
        execute: async (_id, args: any) => {
          await c.auth.authorize(actor, run, 'documents.read');
          const sources = (await c.store.list('source', actor)).filter(
            s =>
              s.runId === run.id &&
              run.sourceSnapshot?.some(
                (a: any) => a.id === s.id && a.digest === s.digest && a.extractionDigest === s.extractionDigest,
              ),
          );
          const matches = new SourceIndex(sources).search(args.query, 6);
          await c.store.event(actor, 'tool.receipt', { tool: 'source_search', query: args.query, matches }, run.id);
          return { content: [{ type: 'text', text: JSON.stringify(matches) }], details: { count: matches.length } };
        },
      },
    ];
  const fixture = c.fixture.connector;
  return [
    {
      name: 'fixture_lookup',
      label: 'Synthetic fixture lookup',
      description: 'Read synthetic fixture record from the approved API. Reading never authorizes a write.',
      parameters: obj({ recordId: str({ pattern: '^SYN-[0-9]{3}$' }) }),
      execute: async (_id, args: any) => {
        const policy = await c.auth.authorize(actor, run, 'apps.lookup');
        requireFixtureAccess(actor);
        requireValue(policy.destinations.includes('fixture'), 'Fixture revoked', 403);
        await c.store.event(actor, 'tool.attempt', { tool: 'fixture_lookup', recordId: args.recordId }, run.id);
        const result = await fixture.lookup(args.recordId);
        await c.store.event(actor, 'tool.receipt', { tool: 'fixture_lookup', result }, run.id);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: { destination: 'fixture' } };
      },
    },
  ];
}
