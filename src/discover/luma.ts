import * as cheerio from 'cheerio';
import { BridgeError } from '../errors.js';
import { fingerprint, isRecord, nonEmptyString } from '../util.js';
import { publicHttpsUrl } from '../resolver/url-policy.js';
import { readNextData } from './next-data.js';
import { makeSourceRef } from './source.js';
import type { DiscoverContext, Discoverer, DiscoverResult, DiscoveredUrlItem } from './types.js';
import { isLumaHostname, LUMA_RESERVED_PATHS } from './url-rules.js';

const MAX_API_PAGES = 5;
const API_PAGE_LIMIT = 50;

function canonicalLumaSource(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!isLumaHostname(host)) return null;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (/^\/(?:e|event)\/[A-Za-z0-9_-]+$/.test(pathname)) return `https://luma.com${pathname}`;
  if (/^\/user\/[A-Za-z0-9_-]+$/.test(pathname)) return `https://luma.com${pathname}`;
  if (LUMA_RESERVED_PATHS.has(pathname)) return null;
  if (!/^\/[A-Za-z0-9_-]+$/.test(pathname)) return null;
  return `https://luma.com${pathname}`;
}

function canonicalLumaEventUrl(raw: unknown): string | null {
  const value = nonEmptyString(raw);
  if (!value) return null;
  try {
    const parsed = /^https?:\/\//i.test(value)
      ? new URL(value)
      : new URL(`/${value.replace(/^\/+/, '')}`, 'https://luma.com');
    const checked = publicHttpsUrl(parsed.toString());
    if (!isLumaHostname(checked.hostname)) return null;
    const path = checked.pathname.replace(/\/+$/, '');
    if (!/^\/(?:e\/|event\/)?[A-Za-z0-9_-]+$/.test(path)) return null;
    return `https://luma.com${path}${checked.search}`;
  } catch {
    return null;
  }
}

function recordEntry(entry: unknown, items: Map<string, DiscoveredUrlItem>): void {
  if (!isRecord(entry)) return;
  const event = isRecord(entry.event) ? entry.event : entry;
  const eventUrl = canonicalLumaEventUrl(event.url);
  if (!eventUrl) return;
  const apiId = nonEmptyString(event.api_id) ?? nonEmptyString(entry.api_id);
  const key = apiId ?? eventUrl;
  if (items.has(key) || [...items.values()].some((item) => item.url === eventUrl)) return;
  items.set(key, {
    kind: 'url',
    url: eventUrl,
    fingerprint: fingerprint({
      api_id: apiId ?? null,
      name: event.name ?? entry.name ?? null,
      start_at: event.start_at ?? entry.start_at ?? null,
      end_at: event.end_at ?? entry.end_at ?? null,
      timezone: event.timezone ?? null,
      status: event.status ?? entry.status ?? null,
      location_type: event.location_type ?? null,
    }),
  });
}

function recordEntries(entries: unknown, items: Map<string, DiscoveredUrlItem>): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) recordEntry(entry, items);
}

export const lumaDiscoverer: Discoverer = {
  platform: 'luma',

  match(url: URL) {
    const canonical = canonicalLumaSource(url);
    if (!canonical) return null;
    return makeSourceRef('luma', canonical, 'same-platform');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const page = await context.fetchPage(context.source.sourceUrl);
    const nextData = readNextData(page.html);
    if (!nextData) {
      throw new BridgeError(
        'ERR_DISCOVERY_FAILED',
        'This Luma page did not include recognizable calendar data. Check that the URL points to a public Luma calendar.',
        502,
      );
    }

    const pageProps =
      isRecord(nextData.props) && isRecord(nextData.props.pageProps)
        ? nextData.props.pageProps
        : null;
    const initialData = pageProps && isRecord(pageProps.initialData) ? pageProps.initialData : null;
    const data = initialData && isRecord(initialData.data) ? initialData.data : null;

    const user = initialData && isRecord(initialData.user) ? initialData.user : null;
    const userApiId = nonEmptyString(user?.api_id);
    if (user && userApiId) {
      const $ = cheerio.load(page.html);
      const title =
        nonEmptyString(user.name) ??
        nonEmptyString(user.username) ??
        nonEmptyString(
          $('title')
            .first()
            .text()
            .replace(/\s*[·|]\s*Luma\s*$/i, ''),
        ) ??
        'Luma profile';
      const username = nonEmptyString(user.username);
      const htmlUrl = username
        ? `https://luma.com/user/${encodeURIComponent(username)}`
        : page.finalUrl || context.source.sourceUrl;
      const items = new Map<string, DiscoveredUrlItem>();
      const warnings: string[] = [];
      if (initialData && isRecord(initialData.upcoming)) {
        recordEntries(initialData.upcoming.entries, items);
      }
      if (initialData && Array.isArray(initialData.featured_items)) {
        recordEntries(initialData.featured_items, items);
      }

      for (const period of ['future', 'past'] as const) {
        let cursor: string | undefined;
        let pageCount = 0;
        while (pageCount < MAX_API_PAGES) {
          pageCount += 1;
          const endpoint = new URL('https://api2.luma.com/user/profile/events-hosting');
          endpoint.searchParams.set('user_api_id', userApiId);
          endpoint.searchParams.set('pagination_limit', String(API_PAGE_LIMIT));
          endpoint.searchParams.set('period', period);
          if (cursor) endpoint.searchParams.set('pagination_cursor', cursor);
          try {
            const apiPage = await context.fetchPage(endpoint.toString());
            const payload: unknown = JSON.parse(apiPage.html);
            if (!isRecord(payload)) {
              warnings.push(`Luma profile ${period} events returned an unexpected response.`);
              break;
            }
            recordEntries(payload.entries, items);
            if (payload.has_more !== true) break;
            const nextCursor = nonEmptyString(payload.next_cursor);
            if (!nextCursor) {
              warnings.push(`Luma profile ${period} events pagination was missing a next cursor.`);
              break;
            }
            cursor = nextCursor;
          } catch (error) {
            warnings.push(
              `Luma profile ${period} events stopped early: ${error instanceof Error ? error.message : 'request failed'}`,
            );
            break;
          }
        }
      }

      return {
        kind: 'events',
        title,
        htmlUrl,
        items: [...items.values()],
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    if (!data) {
      throw new BridgeError(
        'ERR_DISCOVERY_FAILED',
        'This Luma page has no calendar listing data.',
        502,
      );
    }

    const kind = nonEmptyString(initialData?.kind);
    if (kind === 'event' || (isRecord(data.event) && !isRecord(data.calendar))) {
      throw new BridgeError(
        'ERR_NOT_A_LISTING',
        'This Luma URL is an event page, not a calendar. Paste the calendar URL instead.',
        422,
      );
    }

    const calendar = isRecord(data.calendar) ? data.calendar : null;
    if (!calendar && !Array.isArray(data.featured_items) && !isRecord(data.upcoming)) {
      throw new BridgeError(
        'ERR_NOT_A_LISTING',
        'This Luma URL is not a recognizable calendar page.',
        422,
      );
    }

    const $ = cheerio.load(page.html);
    const title =
      nonEmptyString(calendar?.name) ??
      nonEmptyString(
        $('title')
          .first()
          .text()
          .replace(/\s*[·|]\s*Luma\s*$/i, ''),
      ) ??
      'Luma calendar';

    const items = new Map<string, DiscoveredUrlItem>();
    const warnings: string[] = [];

    const upcoming = isRecord(data.upcoming) ? data.upcoming : null;
    recordEntries(upcoming?.entries, items);
    recordEntries(data.featured_items, items);

    const calendarApiId = nonEmptyString(calendar?.api_id);
    let cursor = nonEmptyString(upcoming?.next_cursor);
    let hasMore = upcoming?.has_more === true;
    let pageCount = 0;

    while (calendarApiId && hasMore && cursor && pageCount < MAX_API_PAGES) {
      pageCount += 1;
      const endpoint = new URL('https://api2.luma.com/calendar/get-items');
      endpoint.searchParams.set('calendar_api_id', calendarApiId);
      endpoint.searchParams.set('period', 'future');
      endpoint.searchParams.set('pagination_limit', String(API_PAGE_LIMIT));
      endpoint.searchParams.set('pagination_cursor', cursor);
      try {
        const apiPage = await context.fetchPage(endpoint.toString());
        const payload: unknown = JSON.parse(apiPage.html);
        if (!isRecord(payload)) {
          warnings.push('Luma calendar pagination returned an unexpected response.');
          break;
        }
        recordEntries(payload.entries, items);
        hasMore = payload.has_more === true;
        cursor = nonEmptyString(payload.next_cursor);
      } catch (error) {
        warnings.push(
          `Luma calendar pagination stopped early: ${error instanceof Error ? error.message : 'request failed'}`,
        );
        break;
      }
    }

    const slug = nonEmptyString(calendar?.slug);
    const htmlUrl = slug
      ? `https://luma.com/${encodeURIComponent(slug)}`
      : page.finalUrl || context.source.sourceUrl;

    return {
      kind: 'events',
      title,
      htmlUrl,
      items: [...items.values()],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};
