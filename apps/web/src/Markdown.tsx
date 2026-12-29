import React from 'react'; // classic JSX in the node test runner needs it
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

export const citationScheme = 'pin-source:';

export interface Citation {
  sourceId: string;
  digest?: string;
}

// Only http(s) and Pin citations survive; everything else (javascript:, data:, file:) becomes empty.
export function safeUrl(url: string): string {
  return /^https?:\/\//i.test(url) || url.startsWith(citationScheme) ? url : '';
}

// pin-source:<id>#chunk=<chunk>&sha256=<digest>
export function parseCitation(url: string): Citation | undefined {
  if (!url.startsWith(citationScheme)) return undefined;
  const [id, fragment = ''] = url.slice(citationScheme.length).split('#');
  if (!id) return undefined;
  return { sourceId: id, digest: new URLSearchParams(fragment).get('sha256') ?? undefined };
}

export function Markdown({ children, onCite }: { children: string; onCite?: (citation: Citation) => void }) {
  const components: Components = {
    a({ href = '', children }) {
      const citation = parseCitation(href);
      if (citation)
        return onCite ? (
          <button type="button" className="citation" onClick={() => onCite(citation)}>
            {children}
          </button>
        ) : (
          <span className="citation inert">{children}</span>
        );
      if (!href) return <span>{children}</span>;
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
  };
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        disallowedElements={['img']}
        urlTransform={safeUrl}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
