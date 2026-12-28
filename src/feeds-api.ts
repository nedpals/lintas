import { escapeXml } from '@openajang/feeds/pure';
import type { BuildFeedResult, FeedSourceInfo } from './build.js';
import type { Platform } from './discover/types.js';
import { feedIdFor, OPML_TITLE, SERVICE_AUTHOR } from './identity.js';
import type { BridgeStore, SourceRow } from './store.js';

export interface PublicFeedSummary {
  id: string;
  platform: Platform;
  sourceId: string;
  title: string;
  websiteUrl: string | null;
  sourceUrl: string;
  feedUrl: string;
  feedId: string;
  role: 'converter';
  unofficial: true;
  converter: string;
  entryCount: number;
  updatedAt: string;
}

export interface ApiFeedEntry {
  id: string;
  key: string;
  title: string;
  status: string;
  updated: string;
  published: string;
  documentUrl: string;
  htmlUrl: string;
  summary: string;
}

export interface ApiFeedResult {
  kind: 'feed';
  source: FeedSourceInfo;
  feedUrl: string;
  role: 'converter';
  unofficial: true;
  converter: string;
  updated: string;
  etag: string;
  lastModified: string;
  entryCount: number;
  entries: ApiFeedEntry[];
  warnings: string[];
}

export interface ApiExternalFeedResult {
  kind: 'external-feed';
  source: FeedSourceInfo;
  feedUrl: string;
  title: string;
  htmlUrl: string | null;
}

export type ApiFeedResponse = ApiFeedResult | ApiExternalFeedResult;

function safeHttpUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function feedUrlFor(source: SourceRow, baseUrl: string): string {
  return `${baseUrl}/feeds/${source.platform}/${source.sourceId}.atom`;
}

function sortSources(sources: readonly SourceRow[]): SourceRow[] {
  return [...sources].sort((left, right) => {
    const titleOrder = left.title.localeCompare(right.title);
    if (titleOrder !== 0) return titleOrder;
    const platformOrder = left.platform.localeCompare(right.platform);
    if (platformOrder !== 0) return platformOrder;
    return left.sourceId.localeCompare(right.sourceId);
  });
}

function hasExternalFeed(source: SourceRow): boolean {
  return source.externalFeedUrl !== null && source.externalFeedUrl.trim() !== '';
}

export function listPublicFeeds(store: BridgeStore, baseUrl: string): PublicFeedSummary[] {
  return sortSources(store.listSources().filter((source) => !hasExternalFeed(source))).map(
    (source) => ({
      id: `${source.platform}/${source.sourceId}`,
      platform: source.platform,
      sourceId: source.sourceId,
      title: source.title,
      websiteUrl: safeHttpUrl(source.htmlUrl),
      sourceUrl: source.sourceUrl,
      feedUrl: feedUrlFor(source, baseUrl),
      feedId: feedIdFor(source.platform, source.sourceId),
      role: 'converter',
      unofficial: true,
      converter: SERVICE_AUTHOR,
      entryCount: store.getEventsForSource(source.platform, source.sourceId).length,
      updatedAt: source.feedUpdatedAt ?? source.updatedAt,
    }),
  );
}

export function renderFeedsOpml(feeds: readonly PublicFeedSummary[], title = OPML_TITLE): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    '  </head>',
    '  <body>',
  ];
  for (const feed of feeds) {
    const attrs = [
      `text="${escapeXml(feed.title)}"`,
      `title="${escapeXml(feed.title)}"`,
      'type="rss"',
      `xmlUrl="${escapeXml(feed.feedUrl)}"`,
    ];
    if (feed.websiteUrl) attrs.push(`htmlUrl="${escapeXml(feed.websiteUrl)}"`);
    lines.push(`    <outline ${attrs.join(' ')} />`);
  }
  lines.push('  </body>', '</opml>', '');
  return lines.join('\n');
}

export function summarizeFeedResult(result: BuildFeedResult): ApiFeedResponse {
  if (result.kind === 'external-feed') {
    return {
      kind: 'external-feed',
      source: result.source,
      feedUrl: result.feedUrl,
      title: result.title,
      htmlUrl: result.htmlUrl,
    };
  }
  return {
    kind: 'feed',
    source: result.source,
    feedUrl: result.source.feedUrl,
    role: 'converter',
    unofficial: true,
    converter: SERVICE_AUTHOR,
    updated: result.updated,
    etag: result.etag,
    lastModified: result.lastModified,
    entryCount: result.entries.length,
    entries: result.entries.map((entry) => ({
      id: entry.id,
      key: entry.key,
      title: entry.title,
      status: entry.status,
      updated: entry.updated,
      published: entry.published,
      documentUrl: entry.documentUrl,
      htmlUrl: entry.htmlUrl,
      summary: entry.summary,
    })),
    warnings: result.warnings,
  };
}
