import type { RetrievedPage } from '../resolver/types.js';

export const PLATFORMS = ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website'] as const;
export type Platform = (typeof PLATFORMS)[number];

export type ListingRedirectPolicy = 'same-platform' | 'any';

export interface SourceRef {
  platform: Platform;
  sourceUrl: string;
  sourceId: string;
  redirectPolicy: ListingRedirectPolicy;
}

export interface DiscoveredUrlItem {
  kind: 'url';
  url: string;
  fingerprint: string;
}

export interface DiscoveredDocumentItem {
  kind: 'document';
  identity: string;
  fingerprint: string;
  document: Record<string, unknown>;
  upstreamModifiedAt?: string;
}

export type DiscoveredItem = DiscoveredUrlItem | DiscoveredDocumentItem;

export interface DiscoveredListing {
  kind: 'events';
  title: string;
  htmlUrl: string | null;
  items: DiscoveredItem[];
  warnings?: string[];
}

export interface ExternalFeedNotice {
  kind: 'external-feed';
  title: string;
  feedUrl: string;
  htmlUrl: string | null;
}

export type DiscoverResult = DiscoveredListing | ExternalFeedNotice;

export interface DiscoverContext {
  fetchPage: DiscoverFetch;
  now: () => Date;
  source: SourceRef;
}

export type DiscoverFetch = (
  url: string,
  options?: { maxBytes?: number },
) => Promise<RetrievedPage>;

export interface Discoverer {
  readonly platform: Platform;
  match(url: URL): SourceRef | null;
  discover(context: DiscoverContext): Promise<DiscoverResult>;
}
