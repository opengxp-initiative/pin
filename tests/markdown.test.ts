import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, parseCitation } from '../apps/web/src/Markdown.tsx';

const render = (text: string, onCite?: () => void) =>
  renderToStaticMarkup(createElement(Markdown, { onCite, children: text }));

// @req FR-26
test('renders emphasis, ordered lists and tables instead of raw markup', () => {
  const html = render('**Bold** text\n\n1. one\n2. two\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.match(html, /<strong>Bold<\/strong>/);
  assert.match(html, /<ol>/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /\*\*/);
});

// @req INV-10
test('raw HTML is dropped, not rendered or escaped into the page', () => {
  const html = render('Hello <script>alert(1)</script><img src=x onerror=alert(1)> <b>there</b>');
  assert.doesNotMatch(html, /<script|<img|onerror|<b>/);
});

// @req INV-10
test('images are never rendered', () => {
  assert.doesNotMatch(render('![tracker](https://example.com/p.png)'), /<img/);
});

// @req INV-10
test('only http(s) links become anchors, opened with noopener noreferrer', () => {
  const ok = render('[site](https://example.com/a)');
  assert.match(ok, /<a href="https:\/\/example.com\/a" target="_blank" rel="noopener noreferrer">site<\/a>/);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://example.com']) {
    const html = render(`[x](${bad})`);
    assert.doesNotMatch(html, /<a /);
    assert.doesNotMatch(html, /javascript:|data:|file:/);
  }
});

// @req INV-10 M2-1
test('pin-source links are in-app citation buttons, inert without a handler', () => {
  const link = '[source](pin-source:abc#chunk=1&sha256=ff00)';
  const html = render(link, () => {});
  assert.match(html, /<button[^>]*class="citation"[^>]*>source<\/button>/);
  assert.doesNotMatch(html, /<a /);
  assert.doesNotMatch(render(link), /<button|<a /);
  assert.deepEqual(parseCitation('pin-source:abc#chunk=1&sha256=ff00'), { sourceId: 'abc', digest: 'ff00' });
  assert.equal(parseCitation('https://example.com'), undefined);
});
