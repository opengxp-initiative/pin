import { useState } from 'react';
import type { AdminChange } from '../../adminChange';

/** Adds a person whose account lives in another workspace of the organization. Needs a confirmation like any change. */
export function AddMember({ busy, onAsk }: { busy: boolean; onAsk: (change: AdminChange) => void }) {
  const [username, setUsername] = useState('');
  const [role, setRole] = useState('employee');
  const name = username.trim();
  const add = () =>
    onAsk({
      method: 'POST',
      path: '/admin/members',
      label: `Add ${name} as ${role}`,
      body: { username: name, role },
      notice: 'Member added and recorded in the Trail.',
      onSaved: () => setUsername(''),
    });
  return (
    <section className="section admin-form" aria-label="Add a person">
      <div className="section-heading">
        <h3>Add a person from another workspace</h3>
      </div>
      <div className="member-add">
        <input
          value={username}
          onChange={e => setUsername(e.target.value)}
          placeholder="Username in their home workspace"
          aria-label="Username"
        />
        <select value={role} onChange={e => setRole(e.target.value)} aria-label="Role here">
          <option value="employee">Employee</option>
          <option value="reviewer">Reviewer</option>
          <option value="admin">Administrator</option>
        </select>
        <button
          type="button"
          className="secondary"
          disabled={busy || !name}
          title={name ? undefined : 'Type their username first'}
          onClick={add}
        >
          Add member
        </button>
      </div>
      <p className="caption">
        They keep signing in with their own account and switch to this workspace from the account menu. Role, duty
        roles, teams and budgets here are separate from their other workspaces.
      </p>
    </section>
  );
}
