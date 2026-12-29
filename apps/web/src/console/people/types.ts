import type { Spend } from '../../BudgetRows';

export interface PersonRow {
  id: string;
  name: string;
  role: string;
  roles: string[];
  adminAreas: string[];
  active: boolean;
  scimManaged: boolean;
  linked: boolean;
  budget?: Spend & { capUsd: number | null };
}
export interface Directory {
  items: PersonRow[];
  next?: string;
  total: number;
}
export interface Filters {
  query: string;
  role: string;
  duty: string;
  area: string;
  team: string;
  status: 'active' | 'inactive' | 'all';
}
export interface Team {
  id: string;
  name: string;
}
export interface BulkResults {
  results: { id: string; ok: boolean; error?: string }[];
}

export const emptyFilters: Filters = { query: '', role: '', duty: '', area: '', team: '', status: 'active' };

export const duties = [
  { id: 'privacy', label: 'Privacy', note: 'Handles data subject requests and retention settings.' },
  { id: 'legal', label: 'Legal', note: 'Sets and lifts legal holds.' },
  { id: 'qa', label: 'QA reviewer', note: 'Reviews the audit trail by period and signs it off.' },
];
export const areaLabels: Record<string, string> = {
  people: 'People',
  security: 'Security',
  models: 'Models',
  budgets: 'Budgets',
  quality: 'Quality',
  integrations: 'Integrations',
};
export const dutyLabel = (id: string) => duties.find(d => d.id === id)?.label ?? id;
export const roleLabel = (role: string) =>
  role === 'admin' ? 'Administrator' : role === 'reviewer' ? 'Reviewer' : 'Employee';
