import type { FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Context } from './context.ts';
import type { RunLifecycle } from './run-lifecycle.ts';
import { McpTools } from './mcp-tools.ts';
import { mcpEnabled } from './mcp-settings.ts';
import { presentedToken } from './session-cookie.ts';
import { requireValue } from './store.ts';

/**
 * Pin as an MCP server, and only that: a fixed tool list over Streamable HTTP, stateless (no session ids, one
 * server per request), bearer tokens only. Pin never connects to other MCP servers.
 */
export function mcpRoutes(c: Context, runs: RunLifecycle) {
  const tools = new McpTools(c, runs);
  c.app.post('/mcp', async (req, reply) => {
    const actor = await authenticate(c, req);
    const server = new McpServer({ name: 'pin', version: '0.1.0' });
    tools.register(server, actor);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await send(reply, await transport.handleRequest(toRequest(req), { parsedBody: req.body }));
    } finally {
      await server.close();
    }
  });
  // No server-initiated stream and no sessions to end.
  for (const method of ['get', 'delete'] as const)
    c.app[method]('/mcp', (_req, reply) => reply.code(405).header('allow', 'POST').send({ error: 'Use POST' }));
}

/** Per-request authority: API key or delegation with mcp:tools, a workspace that enabled MCP, no cookie, no browser origin. */
async function authenticate(c: Context, req: FastifyRequest) {
  requireValue(presentedToken(req).via === 'bearer', 'MCP requires a bearer token', 401);
  requireValue(!req.headers.origin, 'Browser origins are not accepted on /mcp', 403);
  const actor = await c.auth.actor(req, 'mcp:tools');
  requireValue(['api', 'delegated-api'].includes(actor.credentialKind), 'MCP needs an API key or a delegation', 403);
  requireValue(await mcpEnabled(c, actor), 'MCP is not enabled for this workspace', 403);
  return actor;
}

function toRequest(req: FastifyRequest) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
  return new Request(`http://${req.headers.host ?? 'pin'}/mcp`, {
    method: req.method,
    headers,
    body: JSON.stringify(req.body ?? null),
  });
}

async function send(reply: FastifyReply, response: Response) {
  response.headers.forEach((value, name) => reply.header(name, value));
  return reply.code(response.status).send(await response.text());
}
