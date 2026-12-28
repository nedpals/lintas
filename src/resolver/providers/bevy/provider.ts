import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import { isBevyEventPath, isBevyPage, parseBevy } from './parser.js';

/**
 * Extract Bevy-hosted event pages (gdg.community.dev, ace.atlassian.com, custom domains).
 * Any HTTPS URL shaped like `/events/details/<slug>` is a provisional match; the fetched page
 * must be a Bevy page, otherwise the provider declines so native and website can read it.
 */
export function createBevyProvider(): ResolverProvider {
  return {
    id: 'bevy',
    match(url: URL): ProviderMatch | null {
      if (!isBevyEventPath(url.pathname)) return null;
      return {
        kind: 'event',
        canonicalUrl: url.toString(),
        redirectPolicy: 'any-provider',
      };
    },

    resolve(context: ProviderContext): ProviderResult {
      if (!isBevyPage(context.page.html)) return { outcome: 'declined' };
      const extraction = parseBevy(context.page.html, context.page.finalUrl);
      if (extraction.eventCount === 0) return { outcome: 'declined' };
      return toProviderResult(extraction, {
        isBlocked: (issue) => issue.code === 'event_hidden',
      });
    },
  };
}

export const bevyProvider: ResolverProvider = createBevyProvider();
