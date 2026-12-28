import { raw } from 'hono/html';
import type { BuildFeedResult, BuiltFeedEntry } from './build.js';
import { SERVICE_DISPLAY_NAME, SERVICE_NAME } from './identity.js';

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #fff;
  --fg: #333;
  --heading: #2b2a47;
  --muted: #626262;
  --line: #ddd;
  --accent: #9b401f;
  --panel: #f5f5f5;
  --bad: #a32222;
  --good: #23633b;
  --header: #2b2a47;
  --header-ink: #dddce8;
  --focus: #d36138;
  --input-line: #888;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1d1c26;
    --fg: #eeeaf0;
    --heading: #f2edf6;
    --muted: #c1bac5;
    --line: #514c58;
    --accent: #ffae8f;
    --panel: #292731;
    --bad: #ffaaa3;
    --good: #a4ddb3;
    --header: #2b2a47;
    --header-ink: #dddce8;
    --focus: #d36138;
    --input-line: #888;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--fg);
  font: 350 15px/1.65 "Merriweather Sans", "Segoe UI", system-ui, sans-serif;
}
a { color: var(--accent); text-underline-offset: 0.18em; overflow-wrap: anywhere; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.skip-link {
  position: fixed;
  top: 0.5rem;
  left: 0.5rem;
  z-index: 20;
  padding: 0.65rem 1rem;
  background: var(--bg);
  transform: translateY(calc(-100% - 1rem));
}
.skip-link:focus { transform: translateY(0); }
header { background: var(--header); }
.navbar-inner, main, footer .footer-inner {
  width: 100%;
  max-width: 48rem;
  margin: 0 auto;
  padding: 1rem 1.25rem;
}
.navbar-inner {
  min-height: 3.5rem;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 1.5rem;
  padding-top: 0.5rem;
  padding-bottom: 0.5rem;
}
header nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; }
header a {
  display: inline-flex;
  align-items: center;
  min-height: 2.5rem;
  color: var(--header-ink);
  padding: 0.35rem 0;
  font-weight: 400;
  text-decoration: none;
  white-space: nowrap;
}
header a:hover, header a:focus-visible { color: #fff; text-decoration: underline; }
.brand { color: #fff !important; font-size: 1.15rem; font-weight: 700; }
main { flex: 1; padding-top: 2rem; padding-bottom: 3rem; }
h1, h2, h3, h4 { color: var(--heading); line-height: 1.25; letter-spacing: -0.02em; text-wrap: balance; }
h1 { margin: 0 0 0.75rem; font-size: clamp(1.7rem, 4vw, 2.1rem); }
h2 { margin: 0 0 0.5rem; font-size: 1.35rem; }
h3 { margin: 1.75rem 0 0.5rem; font-size: 1.05rem; }
h4 { margin: 0; font-size: 1rem; letter-spacing: -0.01em; }
.lede { max-width: 40rem; margin: 0 0 1.75rem; font-size: 1.05rem; color: var(--fg); }
.hint { margin: 0.5rem 0 0; color: var(--muted); font-size: 0.85rem; }
label { display: block; margin-bottom: 0.35rem; color: var(--heading); font-weight: 600; font-size: 0.9rem; }
input, select, textarea {
  width: 100%;
  min-width: 0;
  padding: 0.55rem 0.65rem;
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--input-line);
  border-radius: 4px;
  font: inherit;
}
input::placeholder { color: var(--muted); opacity: 1; }
input[readonly], textarea[readonly] { background: var(--panel); }
#feed-url, #external-feed-url {
  font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  font-size: 0.82rem;
  line-height: 1.45;
  resize: none;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  padding: 0.55rem 0.9rem;
  color: #fff;
  background: linear-gradient(#444360, #2b2a47);
  border: 1px solid #25243e;
  border-radius: 4px;
  cursor: pointer;
  font: 400 0.95rem/1.4 "Merriweather Sans", "Segoe UI", system-ui, sans-serif;
  white-space: nowrap;
}
button:hover { background: #393853; }
button:active { background: #25243e; }
.source-form { margin-bottom: 2rem; }
.form-row, .copy-row { display: flex; gap: 0.5rem; align-items: stretch; }
.form-row input, .copy-row input { flex: 1; }
.result {
  padding-top: 1.75rem;
  border-top: 1px solid var(--line);
}
.result-meta { margin: 0 0 1rem; color: var(--muted); font-size: 0.9rem; font-variant-numeric: tabular-nums; }
.panel {
  margin: 1rem 0;
  padding: 1rem;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 4px;
}
.panel h3 { margin-top: 0; }
.panel p { margin: 0 0 0.75rem; }
.panel p:last-child { margin-bottom: 0; }
.feed-meta { margin-top: 0.75rem; }
.event-list { margin: 0.75rem 0 0; padding: 0; list-style: none; border-top: 1px solid var(--line); }
.event-item { padding: 1rem 0; border-bottom: 1px solid var(--line); }
.event-item:last-child { border-bottom: 0; }
.event-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.35rem 0.75rem; }
.event-summary { margin: 0.35rem 0 0; }
.event-links { margin: 0.4rem 0 0; font-size: 0.85rem; }
.status {
  display: inline-block;
  padding: 0.05rem 0.45rem;
  border: 1px solid currentColor;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.5;
  text-transform: capitalize;
}
.status-cancelled { color: var(--bad); }
.status-scheduled, .status-rescheduled { color: var(--good); }
.status-postponed, .status-completed { color: var(--muted); }
.notice h2 { margin-bottom: 0.35rem; }
.error-panel { border-left: 4px solid var(--bad); }
.error-panel h2 { color: var(--bad); }
ul.warnings { margin: 0; padding-left: 1.25rem; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
footer { border-top: 1px solid var(--line); color: var(--muted); font-size: 0.85rem; }
footer .footer-inner { padding-top: 1rem; padding-bottom: 1.5rem; }
footer p { margin: 0; }
@media (max-width: 560px) {
  .form-row, .copy-row { flex-direction: column; }
  button { width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  * { scroll-behavior: auto !important; }
}
`;

const COPY_SCRIPT = `
(() => {
  const status = document.getElementById('copy-status');
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.getAttribute('data-copy') || '');
      if (!target) return;
      const original = button.textContent;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(target.value);
        } else {
          target.focus();
          target.select();
          document.execCommand('copy');
        }
        button.textContent = 'Copied';
        if (status) status.textContent = 'Feed URL copied to clipboard.';
      } catch {
        target.focus();
        target.select();
        if (status) status.textContent = 'Select the feed URL and copy it.';
      }
      window.setTimeout(() => {
        button.textContent = original;
        if (status) status.textContent = '';
      }, 2000);
    });
  }
})();
`;

function displayTimestamp(stamp: string): string {
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return stamp;
  return `${new Date(parsed).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function eventCount(count: number): string {
  return count === 1 ? '1 event' : `${count} events`;
}

function StatusLabel({ status }: { status: string }) {
  const safeClass = status.replace(/[^a-z-]/gi, '').toLowerCase() || 'unknown';
  const label = status.length > 0 ? status[0]!.toUpperCase() + status.slice(1) : status;
  return <span class={`status status-${safeClass}`}>{label}</span>;
}

function EntryItem({ entry }: { entry: BuiltFeedEntry }) {
  return (
    <li class="event-item">
      <div class="event-head">
        <h4>
          <a href={entry.htmlUrl}>{entry.title}</a>
        </h4>
        <StatusLabel status={entry.status} />
      </div>
      <p class="event-summary">{entry.summary}</p>
      <p class="event-links">
        <a href={entry.htmlUrl}>Event page</a> · <a href={entry.documentUrl}>OpenAjang JSON</a>
      </p>
    </li>
  );
}

function FeedResult({ result }: { result: Extract<BuildFeedResult, { kind: 'feed' }> }) {
  return (
    <section class="result" aria-labelledby="feed-heading">
      <h2 id="feed-heading">{result.source.title}</h2>
      <p class="result-meta">
        {eventCount(result.entries.length)} · Updated {displayTimestamp(result.updated)}
      </p>

      <div class="panel">
        <p class="hint">
          <strong>Unofficial third-party conversion</strong> by <code>{SERVICE_NAME}</code> from{' '}
          <a href={result.source.sourceUrl}>{result.source.sourceUrl}</a>. If the organizer
          publishes a native <code>/events.atom</code> feed, subscribe to that feed instead.
        </p>
        <label for="feed-url">Atom feed URL</label>
        <div class="copy-row">
          <textarea
            id="feed-url"
            readonly
            rows={2}
            spellcheck={false}
            title={result.source.feedUrl}
          >
            {result.source.feedUrl}
          </textarea>
          <button type="button" data-copy="feed-url">
            Copy feed URL
          </button>
        </div>
        <p class="hint feed-meta">
          <a href={result.source.feedUrl}>Open the feed</a>. Subscribe in any OpenAjang or Atom
          reader.
        </p>
      </div>

      {result.warnings.length > 0 && (
        <div class="panel" role="status">
          <h3>Notes</h3>
          <ul class="warnings">
            {result.warnings.map((warning) => (
              <li>{warning}</li>
            ))}
          </ul>
        </div>
      )}

      <h3>Events</h3>
      {result.entries.length === 0 ? (
        <p>This source currently lists no publishable events.</p>
      ) : (
        <ul class="event-list">
          {result.entries.map((entry) => (
            <EntryItem entry={entry} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ExternalFeedNoticeResult({
  result,
}: {
  result: Extract<BuildFeedResult, { kind: 'external-feed' }>;
}) {
  return (
    <section class="result" aria-labelledby="external-heading">
      <div class="panel notice">
        <h2 id="external-heading">Use theirs instead</h2>
        <p>
          {result.title} already publishes a native OpenAjang feed. Native organizer{' '}
          <code>/events.atom</code> feeds take precedence over unofficial third-party conversions,
          so subscribe to theirs directly.
        </p>
        <label for="external-feed-url">Their feed URL</label>
        <div class="copy-row">
          <textarea
            id="external-feed-url"
            readonly
            rows={2}
            spellcheck={false}
            title={result.feedUrl}
          >
            {result.feedUrl}
          </textarea>
          <button type="button" data-copy="external-feed-url">
            Copy feed URL
          </button>
        </div>
        <p class="hint feed-meta">
          <a href={result.feedUrl}>Open their feed</a>
        </p>
      </div>
    </section>
  );
}

export interface PageProps {
  inputUrl?: string;
  result?: BuildFeedResult;
  error?: string;
}

export function BridgePage({ inputUrl = '', result, error }: PageProps) {
  return (
    <>
      {raw('<!DOCTYPE html>')}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta
            name="description"
            content="Turn a public event listing into an OpenAjang Atom feed."
          />
          <title>{SERVICE_DISPLAY_NAME}</title>
          <style dangerouslySetInnerHTML={{ __html: CSS }} />
        </head>
        <body>
          <a class="skip-link" href="#main">
            Skip to content
          </a>
          <header>
            <div class="navbar-inner">
              <a class="brand" href="/">
                {SERVICE_DISPLAY_NAME}
              </a>
              <nav aria-label="Primary">
                <a href="/api">API</a>
                <a href="/api/openapi.json">OpenAPI</a>
                <a href="/feeds.opml">OPML</a>
                <a href="https://openajang.nedpals.xyz/spec/">OpenAjang Spec</a>
                <a href="https://github.com/nedpals/lintas">GitHub</a>
              </nav>
            </div>
          </header>
          <main id="main">
            <h1>Turn an event listing into an OpenAjang Atom feed</h1>
            <p class="lede">
              Paste a public Luma calendar, Bevy chapter, Meetup group, Facebook Page events tab,
              iCalendar URL, or event listing page. {SERVICE_DISPLAY_NAME} resolves each event into
              an OpenAjang document and publishes an Atom feed you can subscribe to.
            </p>

            <form class="source-form" method="get" action="/">
              <label for="url">Source URL</label>
              <div class="form-row">
                <input
                  id="url"
                  name="url"
                  type="url"
                  inputmode="url"
                  autocomplete="url"
                  spellcheck={false}
                  required
                  placeholder="https://luma.com/your-calendar"
                  value={inputUrl}
                  aria-describedby="url-hint"
                />
                <button type="submit">Preview feed</button>
              </div>
              <p class="hint" id="url-hint">
                Public HTTPS URLs only. {SERVICE_DISPLAY_NAME} refreshes a listing at most every 15
                minutes and re-resolves events every 6 hours.
              </p>
            </form>

            {error && (
              <section class="panel error-panel" role="alert" aria-labelledby="error-heading">
                <h2 id="error-heading">Could not build a feed</h2>
                <p>{error}</p>
                <p class="hint">Check the URL and try again.</p>
              </section>
            )}

            {result?.kind === 'feed' && <FeedResult result={result} />}
            {result?.kind === 'external-feed' && <ExternalFeedNoticeResult result={result} />}
            <span id="copy-status" class="sr-only" role="status" aria-live="polite" />
          </main>
          <footer>
            <div class="footer-inner">
              <p>
                {SERVICE_DISPLAY_NAME} publishes unofficial third-party conversions in the{' '}
                <a href="https://openajang.nedpals.xyz/spec/">OpenAjang Atom profile</a>. Native
                organizer <code>/events.atom</code> feeds take precedence when available, and event
                documents are the authority for dates, places, and registration.
              </p>
            </div>
          </footer>
          <script dangerouslySetInnerHTML={{ __html: COPY_SCRIPT }} />
        </body>
      </html>
    </>
  );
}
