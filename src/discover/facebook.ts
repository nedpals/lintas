import * as cheerio from 'cheerio';
import { BridgeError } from '../errors.js';
import { fingerprint, nonEmptyString } from '../util.js';
import { makeSourceRef } from './source.js';
import type { DiscoverContext, Discoverer, DiscoverResult, DiscoveredUrlItem } from './types.js';
import { isFacebookHostname, normalizeHostname } from './url-rules.js';

const FACEBOOK_RESERVED_PAGE_NAMES = new Set([
  'events',
  'groups',
  'pages',
  'share',
  'sharer',
  'login',
  'help',
  'settings',
  'marketplace',
  'watch',
  'reel',
  'stories',
  'friends',
  'messages',
  'notifications',
  'hashtag',
  'search',
]);

function canonicalFacebookSource(url: URL): string | null {
  const host = normalizeHostname(url.hostname);
  if (!isFacebookHostname(host)) return null;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (pathname === '/profile.php') {
    const id = nonEmptyString(url.searchParams.get('id'));
    const tab = url.searchParams.get('sk')?.toLowerCase();
    if (id && tab === 'events') {
      return `https://www.facebook.com/profile.php?id=${encodeURIComponent(id)}&sk=events`;
    }
    return null;
  }

  const pageTab = pathname.match(/^\/([^/]+)\/events$/);
  if (pageTab) {
    const page = pageTab[1];
    if (!page || FACEBOOK_RESERVED_PAGE_NAMES.has(page.toLowerCase())) return null;
    return `https://www.facebook.com/${page}/events`;
  }

  const legacyPageTab = pathname.match(/^\/pages\/[^/]+\/\d+\/events$/);
  if (legacyPageTab) {
    return `https://www.facebook.com${pathname}`;
  }

  return null;
}

function canonicalEventUrl(id: string, occurrence: string | undefined): string {
  return occurrence
    ? `https://www.facebook.com/events/${id}/${occurrence}/`
    : `https://www.facebook.com/events/${id}/`;
}

function extractEventUrls(html: string, baseUrl: string): Map<string, string> {
  const found = new Map<string, string>();
  const add = (id: string | undefined, occurrence: string | undefined) => {
    if (!id) return;
    const url = canonicalEventUrl(id, occurrence);
    if (!found.has(url)) found.set(url, url);
  };

  const patterns = [
    /(?:https?:)?\/\/(?:www\.|m\.|web\.)?facebook\.com\/events\/(\d+)(?:\/(\d+))?/gi,
    /\/events\/(\d+)(?:\/(\d+))?/gi,
    /\\\/events\\\/(\d+)(?:\\\/(\d+))?/gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      add(match[1], match[2]);
    }
  }

  const $ = cheerio.load(html);
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const url = new URL(href, baseUrl);
      const match = url.pathname.match(/^\/events\/(\d+)(?:\/(\d+))?\/?$/);
      if (match) add(match[1], match[2]);
    } catch {
      // Ignore malformed anchors.
    }
  });

  return found;
}

export const facebookDiscoverer: Discoverer = {
  platform: 'facebook',

  match(url: URL) {
    const canonical = canonicalFacebookSource(url);
    if (!canonical) return null;
    return makeSourceRef('facebook', canonical, 'same-platform');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const page = await context.fetchPage(context.source.sourceUrl);
    const finalUrl = page.finalUrl || context.source.sourceUrl;
    const eventUrls = extractEventUrls(page.html, finalUrl);

    if (eventUrls.size === 0) {
      const blocked =
        /<input[^>]+type=["']password["']/i.test(page.html) ||
        /<title[^>]*>\s*Error\s*<\/title>/i.test(page.html) ||
        /log in to continue|you must log in/i.test(page.html);
      throw new BridgeError(
        'ERR_DISCOVERY_FAILED',
        blocked
          ? 'Facebook returned a login wall or error page. The Page events tab is only readable when Facebook serves it publicly.'
          : 'No public events were found on this Facebook Page events tab.',
        502,
      );
    }

    const $ = cheerio.load(page.html);
    const rawTitle =
      nonEmptyString($('meta[property="og:title"]').attr('content')) ??
      nonEmptyString($('title').first().text()) ??
      'Facebook Page events';
    const title = rawTitle.replace(/\s*\|\s*Facebook\s*$/i, '').trim() || 'Facebook Page events';

    const items: DiscoveredUrlItem[] = [...eventUrls.keys()].map((url) => ({
      kind: 'url',
      url,
      fingerprint: fingerprint({ url }),
    }));

    return {
      kind: 'events',
      title,
      htmlUrl: finalUrl,
      items,
    };
  },
};
