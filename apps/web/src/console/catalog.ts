// Pure page data: no React, DOM or CSS, so it runs under node tests.
import type { Actor, AdminArea } from '@pin/core';

// One entry per console page. `keywords` feed the console search, so list what an administrator would type.
export interface ConsolePage {
  id: string;
  group: string;
  label: string;
  summary: string;
  keywords: string[];
  // The administration areas whose holders may open the page; full administrators open every page.
  areas?: AdminArea[];
  // Duty roles that may open the page besides administrators. The server checks every change again.
  duties?: NonNullable<Actor['roles']>;
  // The page's one panel has a heading that only repeats the page name; the console hides it.
  repeatsTitle?: boolean;
}

export const groups = [
  { id: 'Overview', icon: 'apps' },
  { id: 'Directory', icon: 'users' },
  { id: 'AI & models', icon: 'spark' },
  { id: 'Governance', icon: 'admin' },
  { id: 'Data & privacy', icon: 'lock' },
  { id: 'Integrations', icon: 'plug' },
];

export const pages: ConsolePage[] = [
  {
    id: 'home',
    group: 'Overview',
    label: 'Home',
    summary: 'What needs your attention in this workspace, and how it is set up.',
    keywords: ['overview', 'dashboard', 'attention', 'alerts', 'status', 'to do'],
  },
  {
    id: 'people',
    // Budget administrators open People too: assigning teams moved here from Budgets.
    areas: ['people', 'budgets'],
    group: 'Directory',
    label: 'People',
    summary: 'Everyone in this workspace: find a person, see their access, and change several people at once.',
    keywords: [
      'users',
      'members',
      'invite',
      'add member',
      'deactivate',
      'duty roles',
      'privacy officer',
      'legal',
      'qa',
      'devices',
      'delegations',
      'administration areas',
      'bulk',
    ],
  },
  {
    id: 'groups',
    // Models administrators open Groups to set a group's model and tool rules.
    areas: ['people', 'models'],
    group: 'Directory',
    label: 'Groups',
    summary: 'Groups of people, from your identity provider or made here, and the roles each group grants.',
    keywords: ['groups', 'scim groups', 'entra groups', 'role mapping', 'departments', 'organisational units'],
  },
  {
    id: 'sign-in',
    areas: ['security'],
    group: 'Directory',
    label: 'Sign-in & sessions',
    summary: 'Manage single sign-on providers, session lifetime and inactivity locks.',
    keywords: [
      'session lifetime',
      'idle',
      'timeout',
      'lock',
      'inactivity',
      'sso',
      'oidc',
      'entra',
      'google',
      'identity provider',
    ],
  },
  {
    id: 'provisioning',
    areas: ['security'],
    group: 'Directory',
    label: 'Provisioning',
    summary: 'Let your identity provider add and remove people automatically, using SCIM tokens.',
    keywords: [
      'scim',
      'scim tokens',
      'automatic',
      'tokens',
      'entra',
      'azure ad',
      'okta',
      'google workspace',
      'identity provider',
    ],
  },
  {
    id: 'model-access',
    areas: ['models'],
    group: 'AI & models',
    label: 'Model access',
    summary:
      'Which approved models people may use, the assistant presets, and whether work must stay on company models.',
    keywords: ['local only', 'company only', 'routes', 'assistant presets', 'default model', 'policy'],
  },
  {
    id: 'tools',
    areas: ['models'],
    group: 'AI & models',
    label: 'Tools & destinations',
    summary: 'What assistants may do beyond answering: read and write documents, look up and change applications.',
    keywords: ['tools', 'actions', 'capabilities', 'documents', 'applications', 'destinations', 'folders', 'policy'],
  },
  {
    id: 'private-chat',
    areas: ['models'],
    group: 'AI & models',
    label: 'Private chat',
    summary: 'Whether people may hold chats that are never kept, and when an idle private chat is erased.',
    keywords: ['private chat', 'incognito', 'erase', 'idle', 'policy'],
  },
  {
    id: 'models',
    areas: ['models'],
    group: 'AI & models',
    label: 'Model registry',
    summary: 'Model routes, their recorded identity and who approved each one.',
    keywords: ['approve model', 'route', 'model card', 'deepseek', 'spark', 'hosted', 'local inference', 'limits'],
  },
  {
    id: 'budgets',
    areas: ['budgets'],
    group: 'AI & models',
    label: 'Budgets',
    summary: 'Spending limits for hosted inference by workspace, team and person.',
    keywords: ['cost', 'spend', 'usd', 'teams', 'hosted inference', 'reconcile', 'admission'],
  },
  {
    id: 'usecases',
    areas: ['quality'],
    group: 'Governance',
    label: 'Use cases',
    summary: 'The use-case register, frozen test sets and review outcomes behind each approved use.',
    keywords: ['register', 'classification', 'annex 22', 'qualification', 'test sets', 'pq', 'review outcomes'],
  },
  {
    id: 'qualification-reports',
    areas: ['quality'],
    group: 'Governance',
    label: 'IQ/OQ reports',
    summary: 'Inspect qualification results, download evidence and retry witness signing.',
    keywords: ['installation', 'operational qualification', 'iq', 'oq', 'signature', 'ink'],
  },
  {
    id: 'audit-review',
    areas: ['quality'],
    group: 'Governance',
    label: 'Audit trail review',
    summary: 'Periodic review of the audit trail by quality assurance.',
    keywords: ['qa', 'periodic review', 'trail', 'overdue', 'data integrity'],
    duties: ['qa'],
  },
  {
    id: 'activity',
    areas: ['security'],
    group: 'Governance',
    label: 'Admin activity',
    summary: 'Every administration change in this workspace: who changed what, when and why.',
    keywords: ['audit log', 'admin log', 'changes', 'history', 'who changed', 'trail'],
  },
  {
    id: 'retention',
    group: 'Data & privacy',
    label: 'Retention & legal holds',
    summary: 'How long records are kept, and holds that stop deletion. No chat content is shown here.',
    keywords: ['retention period', 'delete', 'erase', 'legal hold', 'litigation', 'records'],
    duties: ['privacy', 'legal'],
  },
  {
    id: 'privacy',
    group: 'Data & privacy',
    label: 'Privacy screening',
    summary: 'Personal data and confidential terms Pin screens before text reaches a model.',
    keywords: [
      'personal data',
      'pii',
      'gdpr',
      'confidential terms',
      'redaction',
      'screening',
      'gliner',
      'auto-mask',
      'separate company server',
    ],
    duties: ['privacy'],
  },
  {
    id: 'api-keys',
    areas: ['integrations'],
    group: 'Integrations',
    label: 'API keys',
    summary: 'Keys for scripts and other systems that call Pin: create them, see when they expire, revoke them.',
    keywords: ['revoke key', 'expiry', 'integration', 'integrations', 'token', 'scopes', 'api identity', 'client'],
  },
  {
    id: 'mcp',
    areas: ['integrations'],
    group: 'Integrations',
    label: 'MCP server',
    summary: 'Lets AI apps that support MCP use four fixed Pin tools. Off unless you turn it on.',
    keywords: ['model context protocol', 'tools', 'endpoint'],
  },
  {
    id: 'email',
    areas: ['integrations'],
    group: 'Integrations',
    label: 'Email',
    summary: 'Send notifications by email, and check deliveries whose outcome is unknown.',
    keywords: ['smtp', 'notifications', 'delivery', 'resend', 'uncertain', 'test message'],
  },
];

/** The pages this person may open: everything for full administrators, otherwise their areas' and duties' pages. */
export function pagesFor(actor: Actor | undefined): ConsolePage[] {
  if (actor?.role === 'admin') return pages;
  const open = pages.filter(
    page =>
      page.areas?.some(area => actor?.adminAreas?.includes(area)) ||
      page.duties?.some(duty => actor?.roles?.includes(duty)),
  );
  // Home summarises the pages a person can open, so it appears only with at least one of them.
  return open.length ? [pages.find(page => page.id === 'home')!, ...open] : [];
}

/** Pages whose name, group or keywords contain every word typed. */
export function searchPages(available: ConsolePage[], query: string): ConsolePage[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return available.filter(page => {
    const text = [page.label, page.group, page.summary, ...page.keywords].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

// The `view` the console loads under (?view=admin), and the section name links and notifications use for it.
export const consoleView = 'admin';

/** `admin` or `admin/usecases` in a link or notification: the console and the page to show. */
export function consolePageOf(target: string): string | undefined {
  const [section, page = ''] = target.split('/');
  return section === consoleView ? page : undefined;
}
