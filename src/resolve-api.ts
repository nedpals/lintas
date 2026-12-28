import type { OpenAjangEvent } from '@openajang/core';
import type { SourceRelationship } from '@openajang/resolver';
import { EVENT_TTL_MS } from './build.js';
import type { MemoryCache } from './cache.js';
import type { Platform } from './discover/types.js';
import { isLumaHostname } from './discover/url-rules.js';
import { BridgeError } from './errors.js';
import {
  authoritativeNativeDocumentUrl,
  parseEventProvenance,
  type EventProvenance,
} from './events.js';
import { defaultRegistry } from './resolver/defaults.js';
import { resolveUrl as defaultResolveUrl } from './resolver/resolver.js';
import type { ConversionResult, PageFetcher, Source } from './resolver/types.js';
import type { BridgeStore, EventRow } from './store.js';
import { isRecord, MAX_SOURCE_URL_LENGTH, normalizeBaseUrl } from './util.js';

export const RESOLVE_CACHE_TTL_MS = 60_000;

export interface BridgeResolutionMeta {
  source: 'store' | 'live';
  cached: boolean;
  hostedDocumentUrl: string | null;
  feedUrl: string | null;
  platform: Platform | null;
  sourceId: string | null;
  lastResolvedAt: string | null;
}

export type ResolveApiResponse = ConversionResult & {
  bridge: BridgeResolutionMeta;
};

export type SingleEventResolutionPlan =
  | { kind: 'store_hit_fresh'; row: EventRow }
  | { kind: 'store_hit_stale'; row: EventRow }
  | { kind: 'memory_cache_hit'; response: ResolveApiResponse }
  | { kind: 'live_resolve'; storedRow: EventRow | null };

export interface DecideSingleEventResolutionInput {
  storedRow: EventRow | null;
  cachedResponse?: ResolveApiResponse;
  fresh: boolean;
  nowMs: number;
  ttlMs?: number;
}

export interface ResolveSingleEventDeps {
  store: BridgeStore;
  publicBaseUrl: string;
  now?: () => Date;
  fetchPage?: PageFetcher;
  resolve?: (url: string) => Promise<ConversionResult>;
  cache?: MemoryCache<ResolveApiResponse>;
  fresh?: boolean;
}

interface LookupInfo {
  candidates: string[];
  cacheKeyUrl: string;
}

const EMPTY_LIVE_BRIDGE_META: BridgeResolutionMeta = {
  source: 'live',
  cached: false,
  hostedDocumentUrl: null,
  feedUrl: null,
  platform: null,
  sourceId: null,
  lastResolvedAt: null,
};

function collectLookupInfo(rawUrl: string): LookupInfo {
  const seen = new Set<string>();
  const add = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    seen.add(trimmed);
    return trimmed;
  };

  const addSlashVariants = (value: string): void => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (parsed.pathname === '/') return;
      const stripped = parsed.pathname.replace(/\/+$/, '');
      if (stripped.length === 0) return;
      add(`${parsed.origin}${stripped}${parsed.search}${parsed.hash}`);
      add(`${parsed.origin}${stripped}/${parsed.search}${parsed.hash}`);
    } catch {
      // Ignore unparseable URL variants.
    }
  };

  const trimmed = add(rawUrl) ?? rawUrl;
  let normalizedUrl: string | undefined;
  let lumaCanonicalUrl: string | undefined;
  try {
    const parsed = new URL(trimmed);
    normalizedUrl = add(parsed.toString());
    if (normalizedUrl) addSlashVariants(normalizedUrl);
    if (isLumaHostname(parsed.hostname)) {
      const strippedPath = parsed.pathname.replace(/\/+$/, '');
      if (/^\/(?:e\/|event\/)?[A-Za-z0-9_-]+$/.test(strippedPath)) {
        lumaCanonicalUrl = add(`https://luma.com${strippedPath}${parsed.search}`);
        add(`https://luma.com${strippedPath}/${parsed.search}`);
        add(`https://lu.ma${strippedPath}${parsed.search}`);
        add(`https://lu.ma${strippedPath}/${parsed.search}`);
      }
    }
  } catch {
    // Keep the raw input only; invalid URLs are surfaced by the resolver.
  }

  let canonicalUrl: string | undefined;
  try {
    const selection = defaultRegistry.select(trimmed);
    canonicalUrl = add(selection.match.canonicalUrl);
    if (canonicalUrl) addSlashVariants(canonicalUrl);
    if ('id' in selection.match) {
      add(selection.match.id);
    }
  } catch {
    // Unsupported or policy-rejected URLs skip registry canonicalization.
  }

  return {
    candidates: Array.from(seen),
    cacheKeyUrl: lumaCanonicalUrl ?? canonicalUrl ?? normalizedUrl ?? trimmed,
  };
}

export function collectLookupCandidates(rawUrl: string): string[] {
  return collectLookupInfo(rawUrl).candidates;
}

export function decideSingleEventResolution(
  input: DecideSingleEventResolutionInput,
): SingleEventResolutionPlan {
  const ttlMs = input.ttlMs ?? EVENT_TTL_MS;
  if (input.storedRow) {
    if (!input.fresh) {
      const lastResolvedMs = Date.parse(input.storedRow.lastResolvedAt);
      if (Number.isFinite(lastResolvedMs) && input.nowMs - lastResolvedMs < ttlMs) {
        return { kind: 'store_hit_fresh', row: input.storedRow };
      }
    }
    return { kind: 'store_hit_stale', row: input.storedRow };
  }
  if (!input.fresh && input.cachedResponse) {
    return { kind: 'memory_cache_hit', response: input.cachedResponse };
  }
  return { kind: 'live_resolve', storedRow: null };
}

function bridgeMetaForRow(
  baseUrl: string,
  row: EventRow,
  source: 'store' | 'live',
  cached: boolean,
  hideHostedDocumentUrl = false,
): BridgeResolutionMeta {
  return {
    source,
    cached,
    hostedDocumentUrl: hideHostedDocumentUrl
      ? null
      : `${baseUrl}/events/${row.platform}/${row.key}.json`,
    feedUrl: `${baseUrl}/feeds/${row.platform}/${row.sourceId}.atom`,
    platform: row.platform,
    sourceId: row.sourceId,
    lastResolvedAt: row.lastResolvedAt,
  };
}

function normalizeSourceOutcome(value: unknown): Source['outcome'] {
  if (value === 'blocked' || value === 'failed' || value === 'retrieved') return value;
  return 'retrieved';
}

function normalizeSourceRelationship(value: unknown): SourceRelationship | undefined {
  if (value === 'source-linked' || value === 'unverified') return value;
  return undefined;
}

function buildStoredSource(row: EventRow, provenance: Partial<EventProvenance> | null): Source {
  const suppliedUrl =
    typeof provenance?.suppliedUrl === 'string' && provenance.suppliedUrl.length > 0
      ? provenance.suppliedUrl
      : (row.lookupUrl ?? row.identity);
  const finalUrl =
    typeof provenance?.finalUrl === 'string'
      ? provenance.finalUrl
      : provenance?.finalUrl === null
        ? null
        : (row.lookupUrl ?? row.identity);
  const platform =
    typeof provenance?.platform === 'string' && provenance.platform.length > 0
      ? provenance.platform
      : row.platform;
  const kind =
    typeof provenance?.kind === 'string' && provenance.kind.length > 0 ? provenance.kind : 'event';
  const retrievedAt =
    typeof provenance?.retrievedAt === 'string' && provenance.retrievedAt.length > 0
      ? provenance.retrievedAt
      : row.lastResolvedAt;

  return {
    suppliedUrl,
    finalUrl,
    platform,
    kind,
    retrievedAt,
    outcome: normalizeSourceOutcome(provenance?.outcome),
  };
}

function buildStoredResponse(row: EventRow, baseUrl: string): ResolveApiResponse | null {
  let document: unknown;
  try {
    document = JSON.parse(row.documentJson);
  } catch {
    return null;
  }
  if (!isRecord(document)) return null;
  const provenance = parseEventProvenance(row.provenanceJson);
  if (authoritativeNativeDocumentUrl(provenance)) {
    return null;
  }
  const sourceRelationship = normalizeSourceRelationship(provenance?.sourceRelationship);
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event: document as unknown as OpenAjangEvent,
    sources: [buildStoredSource(row, provenance)],
    evidence: [],
    issues: [],
    modelRuns: [],
    ...(sourceRelationship ? { sourceRelationship } : {}),
    bridge: bridgeMetaForRow(baseUrl, row, 'store', true),
  };
}

function validateInputUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new BridgeError('ERR_INVALID_REQUEST', 'A "url" string is required.', 400);
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_SOURCE_URL_LENGTH) {
    throw new BridgeError(
      'ERR_INVALID_REQUEST',
      `The URL must be at most ${MAX_SOURCE_URL_LENGTH} characters.`,
      400,
    );
  }
  return trimmed;
}

/**
 * Stateless single-event resolver: checks SQLite read-only first, then a short-lived
 * in-memory cache, and falls back to live resolution without writing to SQLite.
 */
export async function resolveSingleEvent(
  rawUrl: unknown,
  deps: ResolveSingleEventDeps,
): Promise<ResolveApiResponse> {
  const trimmedUrl = validateInputUrl(rawUrl);
  const baseUrl = normalizeBaseUrl(deps.publicBaseUrl);
  const now = deps.now ?? (() => new Date());
  const nowMs = now().getTime();
  const fresh = deps.fresh === true;
  const cache = deps.cache;

  const { candidates, cacheKeyUrl } = collectLookupInfo(trimmedUrl);
  const cacheKey = `${baseUrl}|${cacheKeyUrl}`;
  const storedRow = deps.store.findEventByUrl(candidates);
  const cachedResponse = !fresh && cache ? cache.get(cacheKey) : undefined;

  const plan = decideSingleEventResolution({
    storedRow,
    cachedResponse,
    fresh,
    nowMs,
  });

  let resolvedStoredRow: EventRow | null = null;
  let shouldCache = false;
  switch (plan.kind) {
    case 'store_hit_fresh': {
      const storedResponse = buildStoredResponse(plan.row, baseUrl);
      if (storedResponse) return storedResponse;
      resolvedStoredRow = plan.row;
      break;
    }
    case 'memory_cache_hit':
      return {
        ...plan.response,
        bridge: {
          ...plan.response.bridge,
          cached: true,
        },
      };
    case 'store_hit_stale':
      resolvedStoredRow = plan.row;
      break;
    case 'live_resolve':
      resolvedStoredRow = plan.storedRow;
      shouldCache = true;
      break;
    default: {
      const exhaustive: never = plan;
      throw new Error(`Unhandled resolution plan: ${String(exhaustive)}`);
    }
  }

  const resolveFn =
    deps.resolve ?? ((url: string) => defaultResolveUrl(url, { fetchPage: deps.fetchPage, now }));
  const result = await resolveFn(trimmedUrl);
  const isNativePassThrough =
    resolvedStoredRow !== null &&
    (authoritativeNativeDocumentUrl(parseEventProvenance(resolvedStoredRow.provenanceJson)) !==
      null ||
      (result.outcome === 'ready' &&
        result.sourceRelationship === 'source-linked' &&
        result.sources[0]?.platform === 'native'));
  const response: ResolveApiResponse = {
    ...result,
    bridge: resolvedStoredRow
      ? bridgeMetaForRow(baseUrl, resolvedStoredRow, 'live', false, isNativePassThrough)
      : { ...EMPTY_LIVE_BRIDGE_META },
  };
  if (cache && shouldCache && result.outcome !== 'failed') {
    cache.set(cacheKey, {
      ...response,
      bridge: { ...response.bridge },
    });
  }
  return response;
}
