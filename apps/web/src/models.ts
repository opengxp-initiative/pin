import { privateModel, type PrivateChatInfo } from './privateChat.ts';

// Structural types keep this file free of DOM-only imports so the node tests can load it.
type Mode = 'chat' | 'documents' | 'apps';
interface ModelRouteSummary {
  route: string;
  modelId: string;
  label?: string;
  location: string;
}
interface Profile {
  models: string[];
  modelRoutes?: ModelRouteSummary[];
  defaultModels?: Partial<Record<Mode, string>>;
  privateChat?: PrivateChatInfo;
}

export interface RouteOption {
  route: string;
  label: string;
  location: string;
  // Short visible mark: private routes stay inside the company, hosted ones are paid.
  mark: string;
}

const locationMark: Record<string, string> = {
  'company-private': 'private',
  hosted: 'hosted · paid',
  test: 'synthetic test',
};

export function routeOption(route: string, summaries?: ModelRouteSummary[]): RouteOption {
  const summary = summaries?.find(item => item.route === route);
  const location = summary?.location ?? 'unknown';
  return {
    route,
    label: summary?.label || (summary ? `${route} · ${summary.modelId}` : route),
    location,
    mark: locationMark[location] ?? location,
  };
}

export function routeOptions(profile?: Profile): RouteOption[] {
  return (profile?.models ?? []).map(route => routeOption(route, profile?.modelRoutes));
}

export function describeRoute(option: RouteOption): string {
  // The server's label already names hosted (paid) and synthetic test routes; say it once.
  if (/ · (hosted, paid|synthetic test)$/.test(option.label)) return option.label;
  return `${option.label} · ${option.mark}`;
}

// The workspace default for a section; a private route wins whenever the server names none.
export function defaultRoute(profile: Profile | undefined, section: Mode): RouteOption | undefined {
  const options = routeOptions(profile);
  const named = profile?.defaultModels?.[section];
  return (
    options.find(option => option.route === named) ??
    options.find(option => option.location === 'company-private') ??
    options[0]
  );
}

// For run records: the route's label, or the raw key when the route is no longer approved.
export function modelLabel(value: string, routes?: ModelRouteSummary[]) {
  const option = routeOption(value, routes);
  return routes?.some(item => item.route === value) ? describeRoute(option) : value;
}

/** Use the same route as the screening preview and the chat settings when the choice is automatic. */
export function chatRoute(profile: Profile | undefined, choice: string, isPrivate: boolean): RouteOption | undefined {
  if (!isPrivate) return choice ? routeOption(choice, profile?.modelRoutes) : defaultRoute(profile, 'chat');
  const route = privateModel(profile?.privateChat, choice) ?? profile?.privateChat?.routes[0];
  return route ? routeOption(route, profile?.modelRoutes) : undefined;
}

const modePresets: Record<Mode, string> = { chat: 'general', documents: 'completeness', apps: 'application' };

export function assistantPreset(mode: Mode, approved: string[], choice?: string): string {
  if (choice && approved.includes(choice)) return choice;
  const preferred = modePresets[mode];
  return approved.includes(preferred) ? preferred : (approved[0] ?? '');
}

export function presetLabel(value: string) {
  return (
    (
      {
        general: 'General assistant',
        completeness: 'Document completeness',
        application: 'Application copilot',
      } as Record<string, string>
    )[value] || value
  );
}
