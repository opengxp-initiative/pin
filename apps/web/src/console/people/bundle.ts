import type { Spend } from '../../BudgetRows';
import type { AdminChange } from '../../adminChange';
import type { GroupRules } from '../groups/rules';

interface Grants {
  roles: string[];
  adminAreas: string[];
}

/** What GET /admin/people/:userId answers. */
export interface Bundle {
  person: {
    id: string;
    name: string;
    role: string;
    roles: string[];
    adminAreas: string[];
    active: boolean;
    scimManaged: boolean;
    linked: boolean;
    homeWorkspace: string | null;
  };
  teams: { id: string; name: string }[];
  primaryTeamId: string | null;
  budget: Spend & { capUsd: number | null; periodStart: string; periodEnd: string };
  devices: { id: string; name: string; createdAt: string }[];
  delegations: { id: string; clientName: string; scopes: string[]; expiresAt: number }[];
  groups: { id: string; name: string; source: string; grants: Grants; policy: GroupRules | null }[];
  effective: Grants;
  events: { seq: number; at: string; actorName: string; summary: string; reason?: string }[];
}

/** Props every part of the detail view receives. */
export interface PartProps {
  bundle: Bundle;
  busy: boolean;
  onAsk: (change: AdminChange) => void;
}
