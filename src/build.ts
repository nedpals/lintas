import { eventId, type OpenAjangEvent } from '@openajang/core';
import {
  formatEventSummary,
  renderAtomFeed,
  toUtcSeconds,
  type FeedEntryInput,
} from '@openajang/feeds/pure';
import type { MemoryCache } from './cache.js';
import { DEFAULT_DISCOVERERS, matchSource } from './discover/index.js';
import { createDiscoverFetch } from './discover/fetch.js';
import type {
  DiscoverFetch,
  Discoverer,
  DiscoveredListing,
  DiscoveredUrlItem,
  ExternalFeedNotice,
  Platform,
  SourceRef,
} from './discover/types.js';
import { asBridgeError, BridgeError } from './errors.js';
import {
  authoritativeNativeDocumentUrl,
  EventReconciler,
  parseEventProvenance,
  type EventProvenance,
} from './events.js';
import { feedIdFor, SERVICE_AUTHOR } from './identity.js';
import { buildConversionProvenanceFromResult, buildConvertedProvenance } from './provenance.js';
import { resolveUrl as defaultResolveUrl } from './resolver/resolver.js';
import type { ConversionResult } from './resolver/types.js';
import { resolveRetentionPolicy, selectEventsToPrune, type RetentionPolicy } from './retention.js';
import {
  decideItemRefresh,
  EVENT_TTL_MS,
  LISTING_TTL_MS,
  scheduleSourceRefresh,
  transitionSourceAfterDiscovery,
  type DiscoveryOutcome,
} from './source-state.js';
import type { BridgeStore, EventRow, SourceRow } from './store.js';
import { etagFor, fingerprint, httpDate, normalizeBaseUrl } from './util.js';

export { EVENT_TTL_MS, LISTING_TTL_MS };

export interface BuildFeedDeps {
  store: BridgeStore;
  publicBaseUrl: string;
  now?: () => Date;
  discoverers?: readonly Discoverer[];
  fetchPage?: DiscoverFetch;
  resolve?: (url: string) => Promise<ConversionResult>;
  cache?: MemoryCache<BuildFeedResult>;
  retention?: Partial<RetentionPolicy>;
  force?: boolean;
}

export interface FeedSourceInfo {
  platform: Platform;
  sourceId: string;
  sourceUrl: string;
  title: string;
  htmlUrl: string | null;
  feedId: string;
  feedPath: string;
  feedUrl: string;
}

export interface BuiltFeedEntry {
  id: string;
  key: string;
  documentUrl: string;
  htmlUrl: string;
  title: string;
  updated: string;
  published: string;
  summary: string;
  status: string;
  document: OpenAjangEvent;
}

export interface BuiltFeedResult {
  kind: 'feed';
  source: FeedSourceInfo;
  updated: string;
  entries: BuiltFeedEntry[];
  xml: string;
  etag: string;
  lastModified: string;
  warnings: string[];
}

export interface ExternalFeedResult {
  kind: 'external-feed';
  source: FeedSourceInfo;
  feedUrl: string;
  title: string;
  htmlUrl: string | null;
}

export type BuildFeedResult = BuiltFeedResult | ExternalFeedResult;

function feedPathFor(platform: Platform, sourceId: string): string {
  return `/feeds/${platform}/${sourceId}.atom`;
}

function sourceInfo(baseUrl: string, ref: SourceRef, source: SourceRow): FeedSourceInfo {
  const feedPath = feedPathFor(ref.platform, ref.sourceId);
  return {
    platform: ref.platform,
    sourceId: ref.sourceId,
    sourceUrl: ref.sourceUrl,
    title: source.title,
    htmlUrl: source.htmlUrl,
    feedId: feedIdFor(ref.platform, ref.sourceId),
    feedPath,
    feedUrl: `${baseUrl}${feedPath}`,
  };
}

function failureMessage(result: ConversionResult): string {
  if (result.outcome === 'failed') return result.error.message;
  if (result.outcome === 'needs_review') {
    return (
      result.issues.find((issue) => issue.severity === 'blocking')?.message ??
      'Event needs review before it can be published'
    );
  }
  return 'No valid event returned';
}

function sourceHostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function resolutionProvenance(
  result: ConversionResult,
  suppliedUrl: string,
  fallbackRetrievedAt: string,
): EventProvenance {
  const source = result.sources[0];
  const native = result.nativeProvenance;
  const finalUrl = native?.finalFetchedUrl ?? source?.finalUrl ?? null;
  const resolvedSuppliedUrl = native?.suppliedUrl ?? source?.suppliedUrl ?? suppliedUrl;
  return {
    suppliedUrl: resolvedSuppliedUrl,
    finalUrl,
    documentUrl: native?.documentUrl ?? null,
    sourceHost: native?.sourceHost ?? sourceHostOf(finalUrl ?? resolvedSuppliedUrl),
    retrievedAt: native?.retrievedAt ?? source?.retrievedAt ?? fallbackRetrievedAt,
    platform: source?.platform ?? null,
    kind: source?.kind ?? null,
    outcome: source?.outcome ?? null,
    redirectHistory: native?.redirectHistory ?? [],
    viaDiscovery: native?.viaDiscovery ?? null,
    sourceRelationship: result.sourceRelationship ?? 'unverified',
    relationshipWarnings: result.issues
      .filter((issue) => issue.code === 'native_relationship_warning')
      .map((issue) => issue.message),
  };
}

function documentProvenance(
  sourceUrl: string,
  retrievedAt: string,
  platform: Platform,
): EventProvenance {
  return {
    suppliedUrl: sourceUrl,
    finalUrl: sourceUrl,
    documentUrl: null,
    sourceHost: sourceHostOf(sourceUrl),
    retrievedAt,
    platform,
    kind: 'calendar',
    outcome: 'retrieved',
    redirectHistory: [],
    viaDiscovery: false,
    sourceRelationship: 'unverified',
    relationshipWarnings: [],
  };
}

function listingFingerprint(listing: DiscoveredListing): string {
  const parts: Array<{ identity: string; fingerprint: string }> = listing.items
    .map((item) =>
      item.kind === 'url'
        ? { identity: item.url, fingerprint: item.fingerprint }
        : { identity: item.identity, fingerprint: item.fingerprint },
    )
    .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
  return fingerprint(parts);
}

export async function buildFeed(
  rawSourceUrl: unknown,
  deps: BuildFeedDeps,
): Promise<BuildFeedResult> {
  const discoverers = deps.discoverers ?? DEFAULT_DISCOVERERS;
  const now = deps.now ?? (() => new Date());
  const baseUrl = normalizeBaseUrl(deps.publicBaseUrl);
  const ref = matchSource(rawSourceUrl, discoverers);
  const cacheKey = `${baseUrl}|${ref.platform}|${ref.sourceId}`;
  const cache = deps.cache;
  if (!deps.force && cache) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }

  const nowDate = now();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const store = deps.store;
  const discoverFetch = deps.fetchPage ?? createDiscoverFetch(discoverers);
  const resolveEvent =
    deps.resolve ?? ((url: string) => defaultResolveUrl(url, { fetchPage: deps.fetchPage, now }));
  let source = store.ensureSource(ref, nowIso);
  const warnings: string[] = [];
  const listedKeys = new Set<string>();
  let entriesChanged = false;
  const reconciler = new EventReconciler({
    store,
    source: ref,
    baseUrl,
    nowDate,
    nowIso,
  });

  const storedBefore = store.getEventsForSource(ref.platform, ref.sourceId);
  const schedule = scheduleSourceRefresh(
    source,
    storedBefore.length > 0,
    nowMs,
    deps.force === true,
  );

  if (schedule.kind === 'serve_external_feed') {
    const result: ExternalFeedResult = {
      kind: 'external-feed',
      source: sourceInfo(baseUrl, ref, source),
      feedUrl: schedule.feedUrl,
      title: source.title,
      htmlUrl: source.htmlUrl,
    };
    if (cache) cache.set(cacheKey, result);
    return result;
  }

  if (schedule.kind === 'serve_cached_error') {
    throw new BridgeError('ERR_DISCOVERY_FAILED', schedule.message, 502);
  }

  const transitionChangesFeed = (
    transition: Exclude<ReturnType<EventReconciler['observe']>, { kind: 'rejected' }>,
    seenInListing: boolean,
  ): boolean => {
    const revived = transition.kind !== 'created' && transition.revived === true;
    if (seenInListing) {
      return (
        transition.kind === 'created' ||
        transition.kind === 'revised' ||
        transition.previousLookupKey !== undefined ||
        revived
      );
    }
    return transition.kind === 'revised' || revived;
  };

  const applyTransitionWarning = (url: string, previousLookupKey?: string): void => {
    if (!previousLookupKey) return;
    listedKeys.delete(previousLookupKey);
    warnings.push(
      `Event URL ${url} now resolves to a different Event ID; retired the superseded event and published the new one.`,
    );
  };

  const resolveAndReconcileUrl = async (options: {
    url: string;
    existing: EventRow | null;
    lookup?: { url: string; fingerprint: string };
    seenInListing: boolean;
    expectedIdentity?: string;
    errorPrefix: string;
  }): Promise<void> => {
    const recordFailure = (): void => {
      if (!options.existing) return;
      reconciler.recordFailedAttempt(options.existing, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
        seenInListing: options.seenInListing,
      });
    };

    let result: ConversionResult;
    try {
      result = await resolveEvent(options.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`${options.errorPrefix} ${options.url}: ${message}`);
      recordFailure();
      return;
    }

    if (result.outcome !== 'ready' || !result.event) {
      warnings.push(`${options.errorPrefix} ${options.url}: ${failureMessage(result)}`);
      recordFailure();
      return;
    }

    const transition = reconciler.observe({
      document: result.event as unknown as Record<string, unknown>,
      provenance: resolutionProvenance(result, options.url, nowIso),
      provenanceExtension: buildConversionProvenanceFromResult(result, options.url),
      ...(options.lookup ? { lookup: options.lookup } : {}),
      seenInListing: options.seenInListing,
      label: options.url,
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
    });
    if (transition.kind === 'rejected') {
      const rejectPrefix = options.seenInListing ? 'Could not publish' : options.errorPrefix;
      warnings.push(`${rejectPrefix} ${options.url}: ${transition.message}`);
      recordFailure();
      return;
    }
    if (options.seenInListing) {
      listedKeys.add(transition.key);
      if (transitionChangesFeed(transition, true)) entriesChanged = true;
      applyTransitionWarning(options.url, transition.previousLookupKey);
    } else if (transitionChangesFeed(transition, false)) {
      entriesChanged = true;
    }
  };

  const applyUrlItem = async (item: DiscoveredUrlItem): Promise<void> => {
    const lookup = store.getEventLookup(ref.platform, ref.sourceId, item.url);
    const existing = lookup?.event ?? null;
    if (existing) listedKeys.add(existing.key);

    const decision = decideItemRefresh({
      force: deps.force === true,
      exists: existing !== null,
      lastResolvedAt: existing?.lastResolvedAt ?? null,
      nowMs,
      ttlMs: EVENT_TTL_MS,
      previousFingerprint: lookup?.listingFingerprint ?? null,
      nextFingerprint: item.fingerprint,
    });

    if (decision.kind === 'skip_fresh' && existing) {
      store.updateEvent(existing.platform, existing.key, existing.sourceId, {
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      });
      return;
    }

    await resolveAndReconcileUrl({
      url: item.url,
      existing,
      lookup: { url: item.url, fingerprint: item.fingerprint },
      seenInListing: true,
      errorPrefix: 'Could not resolve',
    });
  };

  const applyDocumentItem = (item: {
    kind: 'document';
    identity: string;
    document: Record<string, unknown>;
    upstreamModifiedAt?: string;
  }): void => {
    const provenanceExtension = buildConvertedProvenance({
      sources: [
        {
          url: ref.sourceUrl,
          role: 'primary',
          format: 'icalendar',
          upstreamModifiedAt: item.upstreamModifiedAt,
        },
      ],
    });
    const transition = reconciler.observe({
      document: item.document,
      provenance: documentProvenance(ref.sourceUrl, nowIso, ref.platform),
      provenanceExtension,
      seenInListing: true,
      label: 'calendar entry',
      expectedIdentity: item.identity,
    });
    if (transition.kind === 'rejected') {
      warnings.push(`Could not publish calendar entry: ${transition.message}`);
      return;
    }
    listedKeys.add(transition.key);
    if (transitionChangesFeed(transition, true)) entriesChanged = true;
    applyTransitionWarning(item.identity, transition.previousLookupKey);
  };

  if (schedule.kind === 'due') {
    const discoverer = discoverers.find((candidate) => candidate.platform === ref.platform);
    if (!discoverer) {
      throw new BridgeError('ERR_UNSUPPORTED_SOURCE', 'No discoverer supports this URL.', 422);
    }

    let outcome: DiscoveryOutcome;
    try {
      const discovered = await discoverer.discover({ source: ref, fetchPage: discoverFetch, now });
      if (discovered.kind === 'external-feed') {
        const notice: ExternalFeedNotice = discovered;
        outcome = {
          kind: 'external-feed',
          title: notice.title,
          htmlUrl: notice.htmlUrl,
          feedUrl: notice.feedUrl,
        };
      } else {
        const listing = discovered as DiscoveredListing;
        warnings.push(...(listing.warnings ?? []));
        for (const item of listing.items) {
          if (item.kind === 'url') await applyUrlItem(item);
          else applyDocumentItem(item);
        }
        const storedAfterListing = store.getEventsForSource(ref.platform, ref.sourceId);
        for (const row of storedAfterListing) {
          if (listedKeys.has(row.key) || !row.lookupUrl) continue;
          const decision = decideItemRefresh({
            force: deps.force === true,
            exists: true,
            lastResolvedAt: row.lastResolvedAt,
            nowMs,
            ttlMs: EVENT_TTL_MS,
          });
          if (decision.kind === 'skip_fresh') continue;
          await resolveAndReconcileUrl({
            url: row.lookupUrl,
            existing: row,
            seenInListing: false,
            expectedIdentity: row.identity,
            errorPrefix: 'Could not refresh retained event',
          });
        }
        const retentionPolicy = resolveRetentionPolicy(deps.retention);
        const allRowsAfter = store.getEventsForSource(ref.platform, ref.sourceId);
        const toPrune = selectEventsToPrune(allRowsAfter, nowDate, retentionPolicy, listedKeys);
        if (toPrune.length > 0) {
          const prunedKeys = new Set(toPrune.map((row) => row.key));
          store.pruneEvents(ref.platform, ref.sourceId, [...prunedKeys]);
          const previousUpdates = new Map(storedBefore.map((row) => [row.key, row.entryUpdatedAt]));
          const kept = allRowsAfter.filter((row) => !prunedKeys.has(row.key));
          entriesChanged =
            kept.length !== storedBefore.length ||
            kept.some((row) => previousUpdates.get(row.key) !== row.entryUpdatedAt);
        }
        outcome = {
          kind: 'listing',
          title: listing.title,
          htmlUrl: listing.htmlUrl,
          listingFingerprint: listingFingerprint(listing),
        };
      }
    } catch (error) {
      outcome = {
        kind: 'error',
        error: asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502),
      };
    }

    const hasStoredEvents = store.getEventsForSource(ref.platform, ref.sourceId).length > 0;
    const transition = transitionSourceAfterDiscovery(
      source,
      outcome,
      hasStoredEvents,
      entriesChanged,
      nowDate,
    );
    store.updateSource(ref.platform, ref.sourceId, transition.sourceUpdate);
    source = store.getSource(ref.platform, ref.sourceId) ?? source;

    switch (transition.kind) {
      case 'fail':
        cache?.delete(cacheKey);
        throw transition.error;
      case 'serve_external_feed':
      case 'serve_stale_external_feed': {
        const result: ExternalFeedResult = {
          kind: 'external-feed',
          source: sourceInfo(baseUrl, ref, source),
          feedUrl: transition.feedUrl,
          title: source.title,
          htmlUrl: source.htmlUrl,
        };
        if (cache) cache.set(cacheKey, result);
        return result;
      }
      case 'serve_stale_feed':
        warnings.push(transition.warning);
        break;
      case 'serve_feed':
        break;
      default: {
        const exhaustive: never = transition;
        throw new Error(`Unhandled post-discovery transition: ${String(exhaustive)}`);
      }
    }
  }

  const sourceDetails = sourceInfo(baseUrl, ref, source);
  const rows =
    schedule.kind === 'due' ? store.getEventsForSource(ref.platform, ref.sourceId) : storedBefore;
  const entries: BuiltFeedEntry[] = [];
  for (const row of rows) {
    let document: Record<string, unknown>;
    try {
      document = JSON.parse(row.documentJson) as Record<string, unknown>;
    } catch {
      continue;
    }
    const id = eventId(document as unknown as OpenAjangEvent);
    const htmlUrl = typeof document.url === 'string' ? document.url : '';
    if (!id || !htmlUrl) continue;
    const rawTitle = typeof document.title === 'string' ? document.title : id;
    const status = typeof document.status === 'string' ? document.status : 'scheduled';
    const provenance = parseEventProvenance(row.provenanceJson);
    const documentUrl =
      authoritativeNativeDocumentUrl(provenance) ??
      `${baseUrl}/events/${ref.platform}/${row.key}.json`;
    entries.push({
      id,
      key: row.key,
      documentUrl,
      htmlUrl,
      title: status === 'cancelled' ? `Cancelled: ${rawTitle}` : rawTitle,
      updated: toUtcSeconds(row.entryUpdatedAt),
      published: toUtcSeconds(row.publishedAt),
      summary: formatEventSummary(document as unknown as OpenAjangEvent),
      status,
      document: document as unknown as OpenAjangEvent,
    });
  }
  entries.sort((left, right) => {
    const delta = Date.parse(right.updated) - Date.parse(left.updated);
    if (delta !== 0) return delta;
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  let latestMs = source.feedUpdatedAt ? Date.parse(source.feedUpdatedAt) : 0;
  if (!Number.isFinite(latestMs)) latestMs = 0;
  for (const entry of entries) {
    const ms = Date.parse(entry.updated);
    if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
  }
  const feedUpdatedStamp = new Date(latestMs).toISOString();
  const atomEntries: FeedEntryInput[] = entries.map((entry) => ({
    event: entry.document,
    documentUrl: entry.documentUrl,
    updatedAt: entry.updated,
    publishedAt: entry.published,
    summary: entry.summary,
  }));
  const converterSubtitle = `Unofficial OpenAjang feed converted from ${sourceDetails.sourceUrl} by ${SERVICE_AUTHOR}`;
  const rendered = renderAtomFeed({
    config: {
      id: sourceDetails.feedId,
      title: sourceDetails.title,
      subtitle: converterSubtitle,
      updatedAt: feedUpdatedStamp,
      selfUrl: sourceDetails.feedUrl,
      ...(sourceDetails.htmlUrl ? { alternateUrl: sourceDetails.htmlUrl } : {}),
      author: { name: SERVICE_AUTHOR },
    },
    entries: atomEntries,
  });
  const xml = rendered.xml;
  const feedUpdated = rendered.updatedAt;

  const result: BuiltFeedResult = {
    kind: 'feed',
    source: sourceDetails,
    updated: feedUpdated,
    entries,
    xml,
    etag: etagFor(xml),
    lastModified: httpDate(feedUpdatedStamp),
    warnings,
  };
  if (cache) cache.set(cacheKey, result);
  return result;
}

export type EventJsonLookup =
  | {
      kind: 'found';
      documentJson: string;
      etag: string;
      lastModified: string;
      document: Record<string, unknown>;
    }
  | {
      kind: 'gone';
      retiredAt: string;
    }
  | {
      kind: 'not_found';
    };

export function eventJsonFor(store: BridgeStore, platform: string, key: string): EventJsonLookup {
  const row = store.getEventByKey(platform, key);
  if (!row) return { kind: 'not_found' };
  if (row.retiredAt !== null) return { kind: 'gone', retiredAt: row.retiredAt };
  const documentJson = row.documentJson;
  return {
    kind: 'found',
    documentJson,
    etag: etagFor(documentJson),
    lastModified: httpDate(row.docUpdatedAt),
    document: JSON.parse(documentJson) as Record<string, unknown>,
  };
}
