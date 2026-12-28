# Lintas

Lintas (from the Indonesian word *lintas*, meaning "across") turns public event listings into [OpenAjang](https://openajang.nedpals.xyz) Atom feeds and provides stateless single-event URL resolution. Paste a Luma calendar, a Bevy chapter, a Meetup group, a Facebook Page events tab, an iCalendar URL, or an event listing page. Lintas collects the event links, resolves each event into a validated OpenAjang document, and publishes one Atom feed per source.

Lintas hosts the converted JSON documents linked from each feed entry, so the feed and JSON links stay under one service. For single-event URLs, `/api/resolve` checks SQLite read-only for an existing tracked event before falling back to live stateless resolution without writing orphan rows.

## Sources

| Platform | What Lintas reads | Notes |
| --- | --- | --- |
| `luma` | Public Luma calendar pages and user profiles (`/user/<username>`) on `lu.ma` and `luma.com` | Reads calendar data embedded in the page and follows public `api2.luma.com` pagination up to 5 pages for upcoming calendar events, or up to 5 pages per period (`future` and `past`) for user profiles. Single Luma event URLs are rejected with a message to use the calendar URL. |
| `bevy` | Chapter pages on `gdg.community.dev` and `ace.atlassian.com` | Reads upcoming and past events from the chapter page payload. Event pages resolve through the Bevy provider. |
| `facebook` | A Page's public events tab, such as `https://www.facebook.com/<page>/events` | Best effort. Reads only public event links from the tab and resolves each `/events/<id>`. Facebook post extraction and OpenRouter keys are not used. Login walls and empty tabs return an error while keeping any stored feed. |
| `meetup` | Public Meetup group URLs on `meetup.com` and `www.meetup.com` | Reads `/events/ical/` and merges extra upcoming or past events from `/events/` HTML (`__APOLLO_STATE__`), deduplicating by event ID and filtering to the requested group. Single event URLs are rejected with a message to paste the group URL. RSVP-gated online events emit a `to_be_announced` virtual location with a warning instead of failing. |
| `ics` | Public `.ics` URLs and Google Calendar iCalendar feeds | One entry per `VEVENT`. Lintas hosts each JSON document and derives each Event ID from the calendar source and the `VEVENT` UID. Entries that lack required OpenAjang fields or recur without a single occurrence are skipped with warnings. |
| `website` | HTML event listing pages | Collects schema.org Event data and links to event pages. If the page advertises a same-origin Atom feed at `/events.atom`, Lintas shows a "use theirs" notice and redirects to that feed instead of building a duplicate. |

## Routes

| Route | Description |
| --- | --- |
| `GET /` | Preview page. Paste a source URL to see the feed URL and its events. |
| `GET /api` | JSON API index with links to the API description and feed endpoints. |
| `GET /api/openapi.json` | OpenAPI 3.1 description of the public and admin endpoints. |
| `GET /api/feeds` | Lists stored feeds as JSON. Add `?source=<url>` to build and summarize one source. |
| `POST /api/feeds` | Builds or refreshes a feed from a JSON body `{"sourceUrl":"<url>"}` and returns the JSON summary. |
| `GET /api/feeds/<platform>/<source-id>` | Builds and summarizes a stored feed as JSON. |
| `GET /api/resolve?url=<url>` | Resolves a single public event URL (`ready`, `needs_review`, or `failed` diagnostics). Performs a read-only SQLite lookup first, then falls back to a 60s in-memory cache and live resolution with zero SQLite writes. Add `&fresh=true` to bypass cached entries. |
| `POST /api/resolve` | Same as `GET /api/resolve` with JSON body `{"url":"<url>","fresh"?:boolean}`. |
| `GET /feeds.opml` | All stored feeds as an OPML 2.0 subscription list (`lintas-feeds.opml`). |
| `GET /feed?source=<url>` | Validates the source URL, stores the source mapping, and returns `301` to its canonical feed URL. |
| `GET /feed/<target-url>` | Same as `/feed?source=`, using an appended source URL. Accepts a raw or percent-encoded public URL, preserves its query string, and returns `301` to the canonical feed. Example: `https://lintas.example/feed/https://luma.com/citytech`. |
| `GET`, `HEAD` `/feeds/<platform>/<source-id>.atom` | Canonical Atom feed for a stored source. Supports `ETag`, `Last-Modified`, `If-None-Match`, and `If-Modified-Since`. Returns `302` to the site's own feed when a website source publishes `/events.atom`. |
| `GET`, `HEAD` `/events/<platform>/<key>.json` | Hosted OpenAjang event document referenced by the feed entry's typed `application/vnd.openajang+json` alternate link. Supports the same validators and returns `410 Gone` for retired, superseded identities. |
| `GET /healthz` | Returns `{"status":"ok"}`. Never requires a key. |
| `POST /admin/refresh` | Forces discovery and re-resolution for a source. Pass `?source=<url>`, `?url=<url>`, or a JSON body with `"sourceUrl"`, `"source"`, or `"url"`. Requires `Authorization: Bearer <key>` when `API_KEYS` is set. |
| `POST /admin/refresh-all` | Refreshes stored sources with bounded concurrency (`REFRESH_CONCURRENCY`, default `2`). Refreshes only sources due per the 15-minute listing TTL unless `?force=true` or JSON body `{"force":true}` is passed. Requires `Authorization: Bearer <key>` when `API_KEYS` is set. |
| `GET /admin/sources` | Lists stored sources, counters, and last errors. Same bearer rule as `/admin/refresh`. |

Feeds and JSON documents are public. When `API_KEYS` is set, every `/admin/*` route requires a bearer key from the comma-separated list. Leave `API_KEYS` empty only for local development.

Public routes that trigger discovery, JSON delivery, or preview share a per-IP sliding window rate limit. The default is 120 requests per minute and can be changed with `RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_MS`. A successful build is also cached in memory for 60 seconds; the cache lives per process and does not replace the SQLite store. Public read routes send permissive CORS headers for browser clients.

### API usage

The JSON API shares the same on-demand build pipeline and cache as the Atom feeds. Public read endpoints send `Access-Control-Allow-Origin: *`.

```bash
# Service and API discovery
curl https://lintas.example/healthz
curl https://lintas.example/api
curl https://lintas.example/api/openapi.json

# List stored feeds
curl https://lintas.example/api/feeds

# Build or inspect a source through the API
curl 'https://lintas.example/api/feeds?source=https%3A%2F%2Fluma.com%2Fcitytech'
curl -X POST https://lintas.example/api/feeds \
  -H 'Content-Type: application/json' \
  -d '{"sourceUrl":"https://luma.com/citytech"}'

# Build and summarize an existing stored feed
curl https://lintas.example/api/feeds/luma/citytech-1a2b3c4d

# Resolve a single public event URL without mutating stored feeds
curl 'https://lintas.example/api/resolve?url=https%3A%2F%2Fluma.com%2Fexample-event'
curl -X POST https://lintas.example/api/resolve \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://luma.com/example-event"}'

# Export all stored feeds for an OPML reader
curl -OJ https://lintas.example/feeds.opml

# Resolve a source URL appended directly to the service origin
curl -I 'https://lintas.example/feed/https://luma.com/citytech'
```

The feed summary JSON includes `source`, `feedUrl`, `updated`, `etag`, `lastModified`, `entryCount`, `entries`, and `warnings`. When a website publishes its own `/events.atom`, the response has `kind: "external-feed"` and the external `feedUrl`. Errors use `{"error":{"code":"...","message":"..."}}`.

Single-event resolution responses from `/api/resolve` include metadata under the `bridge` JSON key (`source`, `cached`, `hostedDocumentUrl`, `feedUrl`, `platform`, `sourceId`, and `lastResolvedAt`).

## Freshness, identity, and change detection

Refreshes run on request and can also be driven on a schedule:

- External cron jobs can call `POST /admin/refresh-all` (with `Authorization: Bearer <key>` when `API_KEYS` is set). By default it refreshes only sources whose 15-minute listing TTL has expired; pass `?force=true` or `{"force":true}` to refresh every stored source immediately.
- An optional in-process periodic scheduler can be enabled by setting `REFRESH_INTERVAL_MS` to a positive integer in milliseconds. It runs an unref'd timer with `REFRESH_CONCURRENCY` (default `2`, clamped `1..8`), skips overlapping ticks, and stops cleanly on `SIGTERM` and `SIGINT`. When `REFRESH_INTERVAL_MS` is unset or `0`, the timer stays disabled.
- Concurrent `POST /admin/refresh-all` calls coalesce onto the active sweep so upstream sources are not hammered in parallel. If a `force=true` request arrives while a non-forced sweep is in flight, it waits for the active sweep to finish and then runs one forced sweep.

How change detection behaves:

- A source listing is re-read at most once every 15 minutes. A failed read still records the check time, so Lintas does not retry a failing upstream on every request.
- An event URL is resolved again when it is new, when its listing entry fingerprint changes, or when its last resolve attempt is older than 6 hours. Retained URL events that have left the listing are re-resolved during a due listing refresh once 6 hours have passed since their last resolve, so a cancellation or date change on the event page still reaches the feed. Inline ICS entries are compared on each listing read.
- A failed listing read or event resolve keeps the last valid stored document and renders the last stored feed. The failure appears in the feed build warnings. A brand new source with no stored events returns an error when discovery fails. A source that lists no publishable events returns a valid empty feed, with warnings for entries that failed review.
- `compareEventRevisions` from `@openajang/core` decides whether a new revision is material. Changes to `updated_at` or `$schema` alone are ignored.
- All providers feed one event reconciler with explicit transitions: created, unchanged metadata update, material revision, rejected input, and Event ID conflict. On conflict, the earlier event is detached and retired (`410 Gone` at its JSON URL) and the new event is added.
- A material change advances the entry `updated`, the feed `updated`, and the hosted document's `updated_at` to a later published second. The effective OpenAjang Event ID is preserved. Unchanged rebuilds keep the stored document bytes, produce byte-identical Atom XML, and keep the same `ETag` and `Last-Modified`.
- The entry `id` is the effective Event ID (`id`, or `url` when `id` is absent). The hosted JSON document has that same effective ID, so feed entry IDs and JSON document IDs match.
- Atom entry `updated` is the directory's significant modification instant. The document publisher's `updated_at` is stored inside the JSON document. HTTP retrieval time is recorded separately in `last_resolved_at`.
- The feed ID format is `urn:lintas:feed:<platform>:<source-id>`. The feed author is `lintas`, and the Atom `<subtitle>` identifies the feed as an unofficial conversion of the upstream source URL. JSON feed summaries expose `role: "converter"`, `unofficial: true`, and `converter: "lintas"`. Lintas-hosted event documents set `publisher: { "name": "lintas" }` because Lintas serves the JSON document, and converted documents disclose upstream derivation details via `extensions["openajang:provenance-unstable"]` without volatile retrieval timestamps.

For Meetup sources, each Event ID is `urn:lintas:meetup:event:<id>` using Meetup's event ID (numeric or alphanumeric recurring token). Lintas strips fluctuating `DTSTAMP` lines from iCal responses so unchanged refreshes keep the same fingerprint, XML bytes, and `ETag`.

For ICS sources, each Event ID is `urn:lintas:ics:<32 hex chars>` derived from a SHA-256 hash of the source URL and the `VEVENT` UID. Opaque (non-URI) `VEVENT` UIDs are also recorded under `extensions["xyz.nedpals.lintas:ics-uid-v1"]`. The calendar's `URL` property stays the human Event URL when present; otherwise the event URL falls back to the calendar URL.

## Retention

Retention is bounded per source to keep Atom feeds and the SQLite database from growing without limit. Defaults are `MAX_EVENTS_PER_SOURCE=100` and `PAST_EVENT_RETENTION_DAYS=90`. Entries are ordered by entry `updated`, newest first, with Event ID as a deterministic tie-breaker.

During each due listing refresh, pruning runs in two phases right after reconciling listed and retained events:

1. Age pruning deletes only unlisted past events whose effective end time (preferring `ends_at`, falling back to `starts_at`, treating date-only `YYYY-MM-DD` values conservatively as end of UTC day) and last `entry_updated_at` are both strictly older than `PAST_EVENT_RETENTION_DAYS`.
2. Hard count cap evicts the safest events first when a source still exceeds `MAX_EVENTS_PER_SOURCE`: past before upcoming, ongoing, or postponed, unlisted before listed, oldest first, with deterministic tie-breakers (`entry_updated_at`, `identity`, `key`).

Protection rules prevent churn and preserve subscriber-visible updates:

- Past events still present in the upstream listing are not age-pruned, avoiding delete-and-rediscover churn on every refresh.
- Upcoming, ongoing, postponed, unparseable-date, and same-day date-only events are never age-pruned.
- Cancelled events remain in the feed, and the JSON endpoint returns `200 OK` with `status: "cancelled"`. The Atom title is prefixed with `Cancelled: ` and the summary starts with `CANCELLED.`. Lintas never uses `410 Gone` for a cancellation. Because age pruning checks `entry_updated_at`, recently cancelled or updated events remain in the feed for the full retention window so intermittent subscribers receive them.
- Events that disappear from a later listing stay with their last valid document and previous entry state until eligible for pruning.

Deletions run inside a SQLite transaction that clears `event_lookups` before `events` to satisfy `PRAGMA foreign_keys = ON`. When pruning changes the published entries, the feed's `feed_updated_at`, Atom `<updated>`, and `Last-Modified` advance and the `ETag` changes. An entry discovered and evicted during the same refresh leaves the validators unchanged when the published entries are identical.

## Persistence and deployment

State lives in SQLite through Node's built-in `node:sqlite`. The store keeps sources, the listing fingerprint, per-URL lookup aliases and fingerprints, and per-event state: hosted document JSON, canonical material hash, `published`, entry `updated`, stored document `updated_at`, last resolve attempt, last time seen in a listing, and source provenance (supplied URL, final URL, document URL when known, source host, retrieval time, redirect history, `sourceRelationship`, and native relationship warnings). Tests use `:memory:` SQLite.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm format:check
pnpm dev      # tsx watch src/api/node.ts
pnpm start    # node dist/api/node.js
```

Environment variables:

| Variable | Description |
| --- | --- |
| `PORT` | Listen port. Defaults to `3000`. |
| `PUBLIC_BASE_URL` | Absolute public base URL used in feed self links, JSON links, and redirects. Set this in production. When unset, Lintas derives it from the request host, plus forwarded headers when `TRUST_PROXY` is `true`. |
| `DATABASE_PATH` | SQLite file path. Defaults to `./data/lintas.sqlite`. The Docker image uses `/data/lintas.sqlite`. |
| `API_KEYS` | Comma-separated bearer keys for `/admin/*`. |
| `TRUST_PROXY` | Set to `true` only behind a proxy that appends or overwrites `X-Forwarded-For` and sets `X-Forwarded-Host`/`Proto`. Lintas then uses the rightmost forwarded IP and forwarded origin. Defaults to `false`, using the socket address and request origin. |
| `RATE_LIMIT_MAX` | Requests per IP per window. Defaults to `120`. |
| `RATE_LIMIT_WINDOW_MS` | Rate limit window in milliseconds. Defaults to `60000`. |
| `MAX_EVENTS_PER_SOURCE` | Maximum events retained per source after a due listing refresh. Defaults to `100`. |
| `PAST_EVENT_RETENTION_DAYS` | Retention window in days for unlisted past events and recently updated/cancelled entries. Defaults to `90`. |
| `REFRESH_INTERVAL_MS` | Optional positive integer interval in milliseconds for the in-process periodic refresh scheduler. Unset or `0` disables the timer. |
| `REFRESH_CONCURRENCY` | Maximum concurrent source refreshes for `POST /admin/refresh-all` and the periodic scheduler. Defaults to `2`, clamped to `1..8`. |

The `Dockerfile` builds with `pnpm build`, installs production dependencies in the runtime stage, and runs `node dist/api/node.js`. Its entrypoint (`lintas-entrypoint`) fixes ownership of the SQLite directory, then drops from root to the `node` user so a persistent volume mounted at `/data` is writable.

## Limits and non-goals

- Facebook events tabs are best effort and often sit behind a login wall. A blocked tab is reported as a discovery failure and does not remove stored events.
- Luma discovery reads the public calendar or user profile page and their public pagination endpoints. Calendars stop after 5 API pages of upcoming events, and user profiles stop after 5 API pages per period (`future` and `past`).
- Bevy discovery reads the chapter page payload, including the first page of upcoming and past events. It does not call private Bevy endpoints.
- Meetup discovery reads `/events/ical/` and the group's public `/events/` page. It rejects single event URLs and reserved Meetup paths like `/find` or `/topics`. Online events whose meeting link is hidden behind Meetup RSVP use a `to_be_announced` virtual location with instructions and a warning.
- Website discovery uses schema.org Event nodes and common event link paths. Pages that render events only in client-side JavaScript outside embedded structured data are not supported.
- ICS entries without an organizer, location, start time, or other required OpenAjang field are skipped with a warning. Recurring events are skipped because Lintas does not choose an occurrence.
- A website that advertises a same-origin `/events.atom` gets a notice and a redirect to that feed. Lintas does not mirror or re-host the site's own feed.
- Output is Atom only. Inclusion in a feed does not imply that Lintas verified the organizer.
- `src/resolver/` owns the deterministic event resolution providers (Luma, Meetup, Facebook events, Bevy, ICS, native OpenAjang, and Schema.org/OpenGraph websites). The Facebook parser keeps its upstream MIT notice. Facebook posts and LLM/OpenRouter extraction are intentionally omitted.

## License

[MIT](LICENSE)
