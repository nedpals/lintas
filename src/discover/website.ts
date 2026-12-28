import { discoverAtomFeeds } from '@openajang/feeds';
import * as cheerio from 'cheerio';
import { BridgeError } from '../errors.js';
import { validateAndResolveUrl } from '../resolver/schema-org.js';
import { discoverSchemaOrgEvents } from '../resolver/schema-org.js';
import { isCalendarFeedUrl } from '../resolver/providers/ics/parser.js';
import { fingerprint, nonEmptyString } from '../util.js';
import { makeSourceRef } from './source.js';
import type { DiscoverContext, Discoverer, DiscoverResult, DiscoveredUrlItem } from './types.js';
import {
  isFacebookHostname,
  isLumaHostname,
  LUMA_RESERVED_PATHS,
  normalizeHostname,
} from './url-rules.js';

const NON_EVENT_EXTENSION =
  /\.(?:ics|pdf|jpe?g|png|gif|webp|svg|xml|atom|rss|html?|zip|mp4|webm)$/i;

function stripHash(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.toString();
}

function pageTitle($: cheerio.CheerioAPI, fallback: string): string {
  const title =
    nonEmptyString($('title').first().text()) ??
    nonEmptyString($('meta[property="og:site_name"]').attr('content')) ??
    nonEmptyString($('h1').first().text()) ??
    fallback;
  return title.replace(/\s+/g, ' ').trim().slice(0, 200) || fallback;
}

function isCandidateEventLink(url: URL, pageUrl: string): boolean {
  if (url.toString() === pageUrl) return false;
  if (isCalendarFeedUrl(url)) return false;
  if (NON_EVENT_EXTENSION.test(url.pathname)) return false;
  const host = normalizeHostname(url.hostname);
  const path = url.pathname;

  if (isLumaHostname(host)) {
    const normalized = path.replace(/\/+$/, '') || '/';
    return (
      !LUMA_RESERVED_PATHS.has(normalized) && /^\/(?:e\/|event\/)?[A-Za-z0-9_-]+$/.test(normalized)
    );
  }
  if (isFacebookHostname(host)) {
    return /^\/events\/\d+(?:\/\d+)?\/?$/.test(path);
  }
  if (/^\/events\/details\/[^/]+\/?$/.test(path)) return true;
  return (
    /\/(?:events?|eventos?)\/[^/]+/i.test(path) &&
    !/\/(?:calendar|feed|rss|atom)(?:\/|$)/i.test(path)
  );
}

function externalFeedUrl(html: string, pageUrl: string): string | null {
  let pageOrigin: string;
  try {
    pageOrigin = new URL(pageUrl).origin;
  } catch {
    return null;
  }
  for (const feed of discoverAtomFeeds(html, pageUrl)) {
    try {
      const resolved = new URL(feed.url);
      if (
        resolved.origin === pageOrigin &&
        resolved.pathname.toLowerCase().endsWith('/events.atom')
      ) {
        return stripHash(resolved.toString());
      }
    } catch {
      // Ignore malformed advertised feeds.
    }
  }
  return null;
}

export const websiteDiscoverer: Discoverer = {
  platform: 'website',

  match(url: URL) {
    if (url.protocol !== 'https:') return null;
    const canonical = new URL(url.toString());
    canonical.hash = '';
    return makeSourceRef('website', canonical.toString(), 'any');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const page = await context.fetchPage(context.source.sourceUrl);
    const finalUrl = page.finalUrl || context.source.sourceUrl;
    const mime = page.contentType?.split(';')[0].trim().toLowerCase();
    if (mime && mime !== 'text/html' && mime !== 'application/xhtml+xml') {
      throw new BridgeError(
        'ERR_DISCOVERY_FAILED',
        `The URL returned "${mime}" instead of an HTML page.`,
        502,
      );
    }

    const $ = cheerio.load(page.html);
    const title = pageTitle($, new URL(finalUrl).hostname);

    const advertisedFeed = externalFeedUrl(page.html, finalUrl);
    if (advertisedFeed) {
      return {
        kind: 'external-feed',
        title,
        feedUrl: advertisedFeed,
        htmlUrl: stripHash(finalUrl),
      };
    }

    const items = new Map<string, DiscoveredUrlItem>();
    const warnings: string[] = [];
    const addItem = (url: string, value: unknown) => {
      if (items.has(url)) return;
      items.set(url, {
        kind: 'url',
        url,
        fingerprint: fingerprint({ url, source: value }),
      });
    };

    const discovery = discoverSchemaOrgEvents(page.html, finalUrl);
    const schemaEvents = discovery.events;
    let skippedSchemaEvents = 0;
    for (const rawEvent of schemaEvents) {
      const rawUrl = nonEmptyString(rawEvent.node.url);
      let eventUrl: string | null = null;
      if (rawUrl) {
        const check = validateAndResolveUrl(rawUrl, finalUrl);
        if (check.valid) eventUrl = stripHash(check.url);
      }
      if (!eventUrl && schemaEvents.length === 1) {
        eventUrl = stripHash(finalUrl);
      }
      if (eventUrl) {
        addItem(eventUrl, { schema: rawEvent.node, pointer: rawEvent.jsonPointer });
      } else {
        skippedSchemaEvents += 1;
      }
    }
    if (skippedSchemaEvents > 0) {
      warnings.push(
        `Skipped ${skippedSchemaEvents} schema.org Event${skippedSchemaEvents === 1 ? '' : 's'} without a usable URL on this page.`,
      );
    }

    $('a[href]').each((_, element) => {
      const href = $(element).attr('href');
      if (!href) return;
      const check = validateAndResolveUrl(href, finalUrl);
      if (!check.valid) return;
      let resolved: URL;
      try {
        resolved = new URL(check.url);
      } catch {
        return;
      }
      if (resolved.protocol !== 'https:') return;
      resolved.hash = '';
      if (!isCandidateEventLink(resolved, stripHash(finalUrl))) return;
      const text = $(element).text().replace(/\s+/g, ' ').trim().slice(0, 200);
      addItem(resolved.toString(), { link: true, text });
    });

    if (items.size === 0) {
      throw new BridgeError(
        'ERR_NO_EVENTS_FOUND',
        'No events were found on this page. The page needs schema.org Event data or links to event pages.',
        422,
      );
    }

    return {
      kind: 'events',
      title,
      htmlUrl: stripHash(finalUrl),
      items: [...items.values()],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};
