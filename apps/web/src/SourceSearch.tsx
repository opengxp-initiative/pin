import { useState } from 'react';
import type { PinApi, Source } from './api';
import type { WorkspaceState } from './useWorkspace';
interface Match {
  sourceId: string;
  name: string;
  chunkId: string;
  text: string;
  citation: string;
  page?: number;
  section?: string;
  caution?: string;
}
export function SourceSearch({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Match[]>();
  const [source, setSource] = useState<Source>();
  async function search(event: React.FormEvent) {
    event.preventDefault();
    await state.action(
      async () =>
        setMatches((await api.post<{ matches: Match[] }>(`/runs/${state.detail!.run.id}/search`, { query })).matches),
      'Source search recorded against retained chunks.',
    );
  }
  return (
    <section className="section">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Retained source corpus</span>
          <h3>Find and inspect a citation</h3>
        </div>
      </div>
      <form className="run-lookup" onSubmit={search}>
        <label>
          Search source text
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            minLength={2}
            maxLength={300}
            placeholder="Search a term in retained source revisions"
            required
          />
        </label>
        <button className="secondary" disabled={state.busy || query.trim().length < 2}>
          Search sources
        </button>
      </form>
      {matches &&
        (matches.length ? (
          matches.map(match => (
            <article className="search-match" key={match.chunkId}>
              <strong>{match.name}</strong>
              {(match.page || match.section) && (
                <p className="caption">
                  {match.page ? `Page ${match.page}` : ''}
                  {match.page && match.section ? ' · ' : ''}
                  {match.section}
                </p>
              )}
              {match.caution && <p className="caption warning">{match.caution}</p>}
              <p>{match.text}</p>
              <p className="caption digest">{match.citation}</p>
              <button
                className="text-button"
                onClick={() =>
                  void state.action(
                    async () => setSource(await api.get<Source>(`/sources/${match.sourceId}`)),
                    'Protected source revision inspected.',
                  )
                }
              >
                Open source revision
              </button>
            </article>
          ))
        ) : (
          <p className="caption">No retained chunks contain that term.</p>
        ))}
      {source && (
        <details className="source" open>
          <summary>
            <strong>{source.name}</strong>
          </summary>
          <p className="caption digest">
            Source {source.id} · SHA-256 {source.digest}
          </p>
          <pre className="draft-preview">{source.text}</pre>
        </details>
      )}
    </section>
  );
}
