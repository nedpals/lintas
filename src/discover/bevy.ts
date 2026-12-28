import * as cheerio from 'cheerio';
import { BridgeError } from '../errors.js';
import { fingerprint, isRecord, nonEmptyString } from '../util.js';
import { publicHttpsUrl } from '../resolver/url-policy.js';
import { readNextData } from './next-data.js';
import { makeSourceRef } from './source.js';
import type { DiscoverContext, Discoverer, DiscoverResult, DiscoveredUrlItem } from './types.js';

const BEVY_HOSTNAMES = new Set([
  'gdg.community.dev',
  'www.gdg.community.dev',
  'ace.atlassian.com',
  'www.ace.atlassian.com',
]);

const BEVY_RESERVED_PATHS = new Set([
  '',
  '/',
  '/events',
  '/e',
  '/login',
  '/signin',
  '/signup',
  '/discover',
  '/about',
  '/privacy',
  '/terms',
  '/api',
  '/user',
  '/search',
]);

function canonicalBevySource(url: URL): string | null {
  const host = url.hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
  if (!BEVY_HOSTNAMES.has(url.hostname.toLowerCase().replace(/\.$/, ''))) return null;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (BEVY_RESERVED_PATHS.has(pathname)) return null;
  if (!/^\/[A-Za-z0-9_-]+$/.test(pathname)) return null;
  return `https://${host}${pathname}`;
}

function resultArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export const bevyDiscoverer: Discoverer = {
  platform: 'bevy',

  match(url: URL) {
    const canonical = canonicalBevySource(url);
    if (!canonical) return null;
    return makeSourceRef('bevy', canonical, 'same-platform');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const page = await context.fetchPage(context.source.sourceUrl);
    const nextData = readNextData(page.html);
    const pageProps =
      nextData && isRecord(nextData.props) && isRecord(nextData.props.pageProps)
        ? nextData.props.pageProps
        : null;
    const chapterData = pageProps && isRecord(pageProps.chapterData) ? pageProps.chapterData : null;
    const prerenderData =
      pageProps && isRecord(pageProps.prerenderData) ? pageProps.prerenderData : null;

    if (!nextData || !chapterData || !prerenderData) {
      throw new BridgeError(
        'ERR_NOT_A_LISTING',
        'This Bevy URL is not a recognizable chapter page. Paste the chapter URL instead.',
        422,
      );
    }

    const $ = cheerio.load(page.html);
    const title =
      nonEmptyString(chapterData.title) ??
      nonEmptyString(chapterData.name) ??
      nonEmptyString($('title').first().text()) ??
      'Bevy chapter';

    const rawHtmlUrl = nonEmptyString(chapterData.url);
    let htmlUrl: string | null = null;
    if (rawHtmlUrl) {
      try {
        htmlUrl = publicHttpsUrl(rawHtmlUrl).toString();
      } catch {
        htmlUrl = null;
      }
    }
    if (!htmlUrl) htmlUrl = page.finalUrl || context.source.sourceUrl;

    const items = new Map<string, DiscoveredUrlItem>();
    const results = [
      ...resultArray(
        isRecord(prerenderData.upcomingEvents) ? prerenderData.upcomingEvents.results : undefined,
      ),
      ...resultArray(
        isRecord(prerenderData.pastEvents) ? prerenderData.pastEvents.results : undefined,
      ),
    ];

    for (const raw of results) {
      if (!isRecord(raw)) continue;
      const rawUrl = nonEmptyString(raw.url);
      if (!rawUrl) continue;
      let eventUrl: string;
      try {
        const resolved = new URL(rawUrl, page.finalUrl || context.source.sourceUrl);
        if (resolved.protocol !== 'https:') continue;
        eventUrl = publicHttpsUrl(resolved.toString()).toString();
      } catch {
        continue;
      }
      if (items.has(eventUrl)) continue;
      items.set(eventUrl, {
        kind: 'url',
        url: eventUrl,
        fingerprint: fingerprint({
          title: raw.title ?? null,
          start_date: raw.start_date ?? null,
          end_date: raw.end_date ?? null,
          status: raw.status ?? null,
          is_cancelled: raw.is_cancelled ?? null,
          is_hidden: raw.is_hidden ?? null,
        }),
      });
    }

    return {
      kind: 'events',
      title,
      htmlUrl,
      items: [...items.values()],
    };
  },
};
