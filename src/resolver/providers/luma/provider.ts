import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
  toProviderResult,
} from '../../provider.js';
import { ClassificationError } from '../../registry.js';
import { parseLuma } from './parser.js';

const LUMA_HOSTNAMES = new Set(['lu.ma', 'www.lu.ma', 'luma.com', 'www.luma.com']);

const LUMA_RESERVED_PATHS = new Set([
  '',
  '/',
  '/create',
  '/pricing',
  '/login',
  '/signin',
  '/signup',
  '/register',
  '/settings',
  '/calendar',
  '/discover',
  '/explore',
  '/about',
  '/legal',
  '/terms',
  '/privacy',
  '/home',
  '/download',
  '/ios',
  '/android',
]);

/**
 * Match and extract Luma event pages.
 */
export const lumaProvider: ResolverProvider = {
  id: 'luma',
  match(url: URL): ProviderMatch | null {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!LUMA_HOSTNAMES.has(host)) {
      return null;
    }

    const pathname = url.pathname;
    const normalizedPath = pathname.replace(/\/+$/, '');
    if (LUMA_RESERVED_PATHS.has(normalizedPath)) {
      throw new ClassificationError(
        'ERR_DISALLOWED_PAGE',
        `Luma page "${pathname}" is not an event page.`,
      );
    }

    const match = normalizedPath.match(/^\/(?:e\/|event\/)?([a-zA-Z0-9_-]+)$/);
    if (!match) {
      throw new ClassificationError(
        'ERR_INVALID_URL_KIND',
        `Unrecognized Luma event URL structure: "${pathname}"`,
      );
    }

    return {
      kind: 'event',
      canonicalUrl: `https://${host}${pathname}${url.search}`,
      id: match[1],
      redirectPolicy: 'same-provider',
    };
  },
  resolve(context: ProviderContext): ProviderResult {
    return toProviderResult(parseLuma(context.page.html, context.page.finalUrl));
  },
};
