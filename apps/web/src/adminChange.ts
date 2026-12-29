import { adminBodyDigest, purposes } from '@pin/core';

/** One administrator write waiting for its reason and confirmation. */
export interface AdminChange {
  method: 'PUT' | 'POST' | 'DELETE';
  /** Path under /api/v1, as passed to the API client (no query string). */
  path: string;
  /** Names the action in the confirmation panel. */
  label: string;
  body: Record<string, unknown>;
  notice: string;
  /** Routes that bind their confirmation to their own purpose (such as SCIM tokens) name it here. */
  purpose?: string;
  /** Runs once the server accepted it, with its response, for example to clear the form that asked. */
  onSaved?: (result: unknown) => void;
}

/** The server binds an SSO ticket to the method, the full request path and the body, so build it the same way. */
export async function adminPurpose(
  change: Pick<AdminChange, 'method' | 'path' | 'purpose'> & { body?: AdminChange['body'] },
) {
  return (
    change.purpose ?? purposes.adminChange(change.method, `/api/v1${change.path}`, await adminBodyDigest(change.body))
  );
}
