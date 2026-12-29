import { canOpenRun } from './access.ts';
import { visibleConversations, conversationRuns } from './run-queries.ts';
import { z } from 'zod';
import { Context } from './context.ts';
import { id, requireValue } from './store.ts';

export class Conversations {
  constructor(private c: Context) {}

  routes() {
    const app = this.c.app;
    app.get('/api/v1/conversations', req => this.list(req));
    app.post('/api/v1/conversations', req => this.create(req));
    app.get('/api/v1/conversations/:id', req => this.detail(req));
  }

  private async list(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:read');
    return visibleConversations(c.store, a);
  }

  private async create(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:write');
    const title = z
      .string()
      .max(200)
      .parse(c.body(req).title ?? 'New conversation');
    const conversation = {
      id: id(),
      actorId: a.id,
      workspace: a.workspace,
      title,
      createdAt: new Date().toISOString(),
    };
    await c.store.put('conversation', conversation, a);
    return conversation;
  }

  private async detail(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:read');
    const [conversation] = await visibleConversations(c.store, a, c.params(req).id);
    requireValue(conversation && conversation.workspace === a.workspace, 'Conversation not found', 404);
    const runs = await conversationRuns(c.store, a, conversation.id);
    return {
      conversation,
      runs: await c.store.openMany(
        'run',
        runs.filter(run => canOpenRun(a, run)),
        a.workspace,
      ),
    };
  }
}
