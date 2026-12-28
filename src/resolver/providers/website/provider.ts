import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import type { Extraction, Issue } from '../../types.js';
import { parseIcs } from '../ics/parser.js';
import { resolveCalendarPage } from '../ics/provider.js';
import { findLinkedCalendars, parseWebsite } from './parser.js';

/** A page with no JSON-LD event: nothing found, or only an OpenGraph review draft. */
function lacksStructuredEvent(extraction: Extraction): boolean {
  if (extraction.issues.some((issue) => issue.code === 'multiple_events')) return false;
  return (
    extraction.eventCount === 0 ||
    extraction.issues.some((issue) => issue.code === 'opengraph_only')
  );
}

/**
 * Follow the first linked iCalendar file through the resolver's transport. Returns the
 * calendar's event when it holds exactly one, otherwise the page's own extraction plus a warning.
 */
async function resolveLinkedCalendar(
  context: ProviderContext,
  extraction: Extraction,
): Promise<ProviderResult> {
  const [link, ...others] = findLinkedCalendars(context.page.html, context.page.finalUrl);
  if (!link) return toProviderResult(extraction);

  const fallback = (code: string, message: string): ProviderResult => {
    const issue: Issue = {
      code: 'linked_calendar_failed',
      path: '',
      message: `Linked calendar ${link} was not used: ${message}`,
      severity: 'warning',
      params: { url: link, reason: code },
    };
    return toProviderResult({ ...extraction, issues: [...extraction.issues, issue] });
  };

  let calendar: Extraction;
  let calendarUrl: string;
  try {
    const page = await context.fetchLinked(link);
    calendarUrl = page.finalUrl;
    calendar = parseIcs(page.html, calendarUrl, { pageUrl: context.page.finalUrl });
  } catch (err: any) {
    return fallback(
      typeof err?.code === 'string' ? err.code : 'ERR_FETCH_FAILED',
      err instanceof Error ? err.message : 'fetch failed',
    );
  }

  if (calendar.eventCount !== 1) {
    return fallback(
      calendar.eventCount === 0 ? 'ERR_NO_EVENT_FOUND' : 'multiple_events',
      calendar.eventCount === 0
        ? 'it holds no event'
        : `it holds ${calendar.eventCount} events, expected one`,
    );
  }

  const note: Issue = {
    code: 'linked_calendar_used',
    path: '',
    message: `The event comes from the linked calendar ${calendarUrl}, not from structured data on the page`,
    severity: 'warning',
    params: { url: calendarUrl, ...(others.length ? { ignoredLinks: others } : {}) },
  };
  return toProviderResult({ ...calendar, issues: [note, ...calendar.issues] });
}

/**
 * Extract Schema.org JSON-LD or OpenGraph metadata from a public page. A page with neither
 * JSON-LD nor a native document can still hand off to a linked iCalendar file.
 * Native OpenAjang documents are handled earlier by the native provider.
 */
export function createWebsiteProvider(): ResolverProvider {
  return {
    id: 'website',
    match(url: URL): ProviderMatch {
      return {
        kind: 'event',
        canonicalUrl: url.toString(),
        redirectPolicy: 'any-provider',
      };
    },

    async resolve(context: ProviderContext): Promise<ProviderResult> {
      const calendar = resolveCalendarPage(context.page);
      if (calendar) return calendar;

      const extraction = parseWebsite(context.page.html, context.page.finalUrl);
      if (!lacksStructuredEvent(extraction)) return toProviderResult(extraction);
      return resolveLinkedCalendar(context, extraction);
    },
  };
}

export const websiteProvider: ResolverProvider = createWebsiteProvider();
