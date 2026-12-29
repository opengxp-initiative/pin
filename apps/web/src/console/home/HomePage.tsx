import type { PageProps } from '../pages';
import { pages } from '../catalog';
import { useOverview, type AttentionItem, type Overview } from './useOverview';
import './home.css';

// What needs attention in the pages this person can open, then the counts behind it.
export function HomePage({ api, openPage }: PageProps) {
  const { overview, failed } = useOverview(api);
  if (failed && !overview)
    return <p className="error">The overview could not be loaded. Reload the page to try again.</p>;
  if (!overview) return <p className="caption">Loading…</p>;
  return (
    <>
      <Attention items={overview.attention} openPage={openPage} />
      <Facts overview={overview} />
    </>
  );
}

function Attention({ items, openPage }: { items: AttentionItem[]; openPage: (id: string) => void }) {
  if (!items.length) return <p className="home-clear">Nothing needs your attention right now.</p>;
  return (
    <section className="home-attention" aria-label="Needs attention">
      <h2>Needs attention</h2>
      <ul>
        {items.map(item => (
          <li key={item.id} data-severity={item.severity}>
            <span className="home-mark" aria-label={item.severity === 'action' ? 'Action needed' : 'For information'} />
            <div className="home-text">
              <strong>{item.title}</strong>
              <span>{item.detail}</span>
            </div>
            <button className="secondary" onClick={() => openPage(item.page)}>
              Open
              <span className="visually-hidden"> {pages.find(p => p.id === item.page)?.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const facts: { key: string; label: string }[] = [
  { key: 'people', label: 'Active people' },
  { key: 'usecasesWaiting', label: 'Use cases waiting' },
  { key: 'modelsWaiting', label: 'Model routes waiting' },
  { key: 'budgetsNearLimit', label: 'Budgets near limit' },
  { key: 'uncertainReservations', label: 'Uncertain reservations' },
  { key: 'uncertainEmails', label: 'Uncertain emails' },
  { key: 'keysExpiring', label: 'API keys expiring' },
];

function Facts({ overview }: { overview: Overview }) {
  const shown = facts.filter(f => f.key in overview.counts);
  if (!shown.length) return null;
  return (
    <section aria-label="Counts">
      <dl className="home-counts">
        {shown.map(f => (
          <div key={f.key}>
            <dd>{overview.counts[f.key]}</dd>
            <dt>{f.label}</dt>
          </div>
        ))}
      </dl>
    </section>
  );
}
