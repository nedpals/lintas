import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import type { RetrievedPage } from '../../types.js';
import { isCalendarFeedUrl, looksLikeCalendar, type ParseIcsOptions, parseIcs } from './parser.js';

/** Parse a fetched page as iCalendar, or return null when it is not a calendar document. */
export function resolveCalendarPage(
  page: RetrievedPage,
  options?: ParseIcsOptions,
): ProviderResult | null {
  const mime = page.contentType?.split(';')[0].trim().toLowerCase();
  if (mime !== 'text/calendar' && !looksLikeCalendar(page.html)) return null;
  return toProviderResult(parseIcs(page.html, page.finalUrl, options));
}

/** A response that is not a calendar declines so the page providers can read it. */
export function createIcsProvider(): ResolverProvider {
  return {
    id: 'ics',
    match(url: URL): ProviderMatch | null {
      if (!isCalendarFeedUrl(url)) return null;
      return {
        kind: 'event',
        canonicalUrl: url.toString(),
        redirectPolicy: 'any-provider',
      };
    },

    resolve(context: ProviderContext): ProviderResult {
      return resolveCalendarPage(context.page) ?? { outcome: 'declined' };
    },
  };
}

export const icsProvider: ResolverProvider = createIcsProvider();
