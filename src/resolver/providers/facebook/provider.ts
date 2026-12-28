// Event pages only: post matching, login-wall post checks, and OpenRouter extraction are removed.
import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import { ClassificationError } from '../../registry.js';
import { parseFacebook } from './parser.js';

const FACEBOOK_HOSTNAMES = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
]);

const FACEBOOK_DISALLOWED_PREFIXES = [
  '/events/calendar',
  '/events/birthdays',
  '/events/hosting',
  '/events/top',
  '/events/category',
  '/events/going',
  '/events/saved',
  '/events/discovery',
];

/**
 * Match and extract Facebook event pages. The bridge never resolves Facebook posts.
 */
export function createFacebookProvider(): ResolverProvider {
  return {
    id: 'facebook',
    match(url: URL): ProviderMatch | null {
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      if (!FACEBOOK_HOSTNAMES.has(host)) {
        return null;
      }

      const pathname = url.pathname;

      for (const prefix of FACEBOOK_DISALLOWED_PREFIXES) {
        if (pathname === prefix || pathname.startsWith(prefix + '/')) {
          throw new ClassificationError(
            'ERR_DISALLOWED_PAGE',
            `Facebook calendar and directory pages are not single events: "${pathname}"`,
          );
        }
      }

      const eventMatch = pathname.match(/^\/events\/(\d+)(?:\/(\d+))?\/?$/);
      if (eventMatch) {
        const queryOccurrence = url.searchParams.get('event_time_id');
        if (queryOccurrence && !/^\d+$/.test(queryOccurrence)) {
          throw new ClassificationError(
            'ERR_INVALID_EVENT_ID',
            'Facebook occurrence IDs must be numeric.',
          );
        }
        if (eventMatch[2] && queryOccurrence && eventMatch[2] !== queryOccurrence) {
          throw new ClassificationError(
            'ERR_INVALID_EVENT_ID',
            'Conflicting Facebook occurrence IDs.',
          );
        }
        const occurrenceId = eventMatch[2] ?? queryOccurrence;
        const occurrenceSuffix = occurrenceId ? `/${occurrenceId}/` : '';
        return {
          kind: 'event',
          canonicalUrl: `https://${host}/events/${eventMatch[1]}${occurrenceSuffix}`,
          id: occurrenceId ?? eventMatch[1],
          redirectPolicy: 'same-resource',
        };
      }

      if (pathname.startsWith('/events/')) {
        throw new ClassificationError(
          'ERR_INVALID_EVENT_ID',
          `Facebook event URLs must have a numeric event ID: "${pathname}"`,
        );
      }

      throw new ClassificationError(
        'ERR_DISALLOWED_PAGE',
        `Only Facebook event pages are supported by the bridge: "${pathname}"`,
      );
    },

    resolve(context: ProviderContext): ProviderResult {
      const extraction = parseFacebook(context.page.html, context.page.finalUrl);
      return toProviderResult(extraction, {
        isBlocked: (issue) =>
          issue.code === 'facebook_blocked' || issue.code === 'ERR_LOGIN_REQUIRED',
      });
    },
  };
}

export const facebookProvider: ResolverProvider = createFacebookProvider();
