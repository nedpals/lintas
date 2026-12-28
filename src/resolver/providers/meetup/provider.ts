import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import { ClassificationError } from '../../registry.js';
import { parseMeetup } from './parser.js';
import { isMeetupHostname, parseMeetupEventPath } from './url.js';

/**
 * Create a provider that matches and extracts public Meetup event pages.
 */
export function createMeetupProvider(): ResolverProvider {
  return {
    id: 'meetup',
    match(url: URL): ProviderMatch | null {
      if (!isMeetupHostname(url.hostname)) {
        return null;
      }

      const event = parseMeetupEventPath(url.pathname);
      if (!event) {
        throw new ClassificationError(
          'ERR_DISALLOWED_PAGE',
          `Meetup page "${url.pathname}" is not an event page.`,
        );
      }

      return {
        kind: 'event',
        canonicalUrl: `https://www.meetup.com/${event.group}/events/${event.id}/`,
        id: event.id,
        redirectPolicy: 'same-provider',
      };
    },
    resolve(context: ProviderContext): ProviderResult {
      return toProviderResult(parseMeetup(context.page.html, context.page.finalUrl), {
        isBlocked: (issue) => issue.code === 'event_hidden',
      });
    },
  };
}

export const meetupProvider: ResolverProvider = createMeetupProvider();
