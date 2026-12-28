import { eventId, validateSafe, type OpenAjangEvent } from '@openajang/core';
import {
  ATOM_MEDIA_TYPE,
  ATOM_NAMESPACE,
  escapeXml,
  formatEventSummary,
  renderAtomFeed,
  toUtcSeconds,
  type AtomFeedConfig,
  type FeedEntryInput,
} from '@openajang/feeds/pure';
import type { Platform } from './discover/types.js';
import { authoritativeNativeDocumentUrl, parseEventProvenance } from './events.js';
import { feedIdFor, SERVICE_AUTHOR } from './identity.js';
import { resolveRetentionPolicy, type RetentionPolicy } from './retention.js';
import type {
  ArchiveEntryRow,
  ArchiveEntryWrite,
  ArchiveRow,
  BridgeStore,
  EventRow,
  NewArchiveWrite,
  SourceRow,
} from './store.js';
import { etagFor, httpDate, nextStamp, normalizeBaseUrl } from './util.js';

export const FH_NAMESPACE = 'http://purl.org/syndication/history/1.0';

export interface ArchiveSourceInfo {
  platform: Platform;
  sourceId: string;
  sourceUrl: string;
  title: string;
  htmlUrl: string | null;
  feedId: string;
  feedPath: string;
  feedUrl: string;
}

export interface Rfc5005Options {
  isArchive: boolean;
  currentUrl?: string | null;
  prevArchiveUrl?: string | null;
  nextArchiveUrl?: string | null;
}

export interface RenderBoundedAtomFeedOptions<T extends { entry: FeedEntryInput }> {
  config: AtomFeedConfig;
  entries: readonly T[];
  maxFeedBytes: number;
  rfc5005?: Rfc5005Options;
  validate?: boolean;
}

export interface BoundedAtomFeedResult<T> {
  entries: T[];
  trimmedEntries: T[];
  xml: string;
  updatedAt: string;
  byteLength: number;
  truncatedByBytes: boolean;
}

export interface SyncArchivesOptions {
  store: BridgeStore;
  platform: Platform;
  sourceId: string;
  baseUrl: string;
  sourceTitle: string;
  sourceUrl: string;
  sourceHtmlUrl: string | null;
  currentEntryKeys: ReadonlySet<string>;
  activeRows: readonly EventRow[];
  policy: RetentionPolicy;
  nowIso: string;
}

export interface SyncArchivesResult {
  archives: ArchiveRow[];
  latestArchiveSeq: number | null;
  archiveChanged: boolean;
}

export interface BuiltArchiveEntry {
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

export interface BuiltArchiveResult {
  kind: 'archive';
  source: ArchiveSourceInfo;
  seq: number;
  sealed: boolean;
  archiveUrl: string;
  currentUrl: string;
  prevArchiveUrl: string | null;
  nextArchiveUrl: string | null;
  updated: string;
  entries: BuiltArchiveEntry[];
  xml: string;
  etag: string;
  lastModified: string;
}

export type ArchiveLookupResult = BuiltArchiveResult | { kind: 'not_found' };

export function feedPathFor(platform: Platform, sourceId: string): string {
  return `/feeds/${platform}/${sourceId}.atom`;
}

export function archivePathFor(platform: Platform, sourceId: string, seq: number): string {
  return `/feeds/${platform}/${sourceId}/archive/${seq}.atom`;
}

export function archiveUrlFor(
  baseUrl: string,
  platform: Platform,
  sourceId: string,
  seq: number,
): string {
  return `${baseUrl}${archivePathFor(platform, sourceId, seq)}`;
}

function sourceInfoFromRow(baseUrl: string, source: SourceRow): ArchiveSourceInfo {
  const feedPath = feedPathFor(source.platform, source.sourceId);
  return {
    platform: source.platform,
    sourceId: source.sourceId,
    sourceUrl: source.sourceUrl,
    title: source.title,
    htmlUrl: source.htmlUrl,
    feedId: feedIdFor(source.platform, source.sourceId),
    feedPath,
    feedUrl: `${baseUrl}${feedPath}`,
  };
}

function subtitleFor(sourceUrl: string): string {
  return `Unofficial OpenAjang feed converted from ${sourceUrl} by ${SERVICE_AUTHOR}`;
}

function hostedDocumentUrl(baseUrl: string, platform: Platform, key: string): string {
  return `${baseUrl}/events/${platform}/${key}.json`;
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareMsAsc(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (leftMs === rightMs) return 0;
  return leftMs < rightMs ? -1 : 1;
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function buildLinkElement(rel: string, href: string): string {
  return `  <link rel="${rel}" type="${ATOM_MEDIA_TYPE}" href="${escapeXml(href)}"/>`;
}

/**
 * Injects RFC 5005 §4 Archived Feeds markup into Atom XML produced by
 * `@openajang/feeds/pure` `renderAtomFeed`.
 *
 * Current feeds receive only `<link rel="prev-archive" .../>` when provided
 * (never `xmlns:fh` or `<fh:archive/>`). Archive documents receive `xmlns:fh`,
 * `<fh:archive/>`, and `current` / `prev-archive` / `next-archive` links.
 */
export function injectRfc5005(xml: string, options?: Rfc5005Options): string {
  if (!options) return xml;
  const injectedLines: string[] = [];

  if (options.isArchive) {
    injectedLines.push('  <fh:archive/>');
    if (options.currentUrl) {
      injectedLines.push(buildLinkElement('current', options.currentUrl));
    }
  }
  if (options.prevArchiveUrl) {
    injectedLines.push(buildLinkElement('prev-archive', options.prevArchiveUrl));
  }
  if (options.isArchive && options.nextArchiveUrl) {
    injectedLines.push(buildLinkElement('next-archive', options.nextArchiveUrl));
  }

  let output = xml;
  if (options.isArchive) {
    output = output.replace(
      `<feed xmlns="${ATOM_NAMESPACE}"`,
      `<feed xmlns="${ATOM_NAMESPACE}" xmlns:fh="${FH_NAMESPACE}"`,
    );
  }
  if (injectedLines.length === 0) return output;

  const block = `\n${injectedLines.join('\n')}`;
  const entryMarker = '\n  <entry>';
  const entryIndex = output.indexOf(entryMarker);
  if (entryIndex !== -1) {
    return `${output.slice(0, entryIndex)}${block}${output.slice(entryIndex)}`;
  }
  const closeMarker = '\n</feed>';
  const closeIndex = output.lastIndexOf(closeMarker);
  if (closeIndex !== -1) {
    return `${output.slice(0, closeIndex)}${block}${output.slice(closeIndex)}`;
  }
  return output;
}

/**
 * Renders an Atom feed with optional RFC 5005 links and enforces a strict UTF-8
 * byte budget by trimming the oldest entries from the tail when oversized.
 */
export function renderBoundedAtomFeed<T extends { entry: FeedEntryInput }>(
  options: RenderBoundedAtomFeedOptions<T>,
): BoundedAtomFeedResult<T> {
  const { config, entries, maxFeedBytes, rfc5005, validate } = options;

  const renderCount = (count: number) => {
    const slice = entries.slice(0, count);
    const rendered = renderAtomFeed({
      config,
      entries: slice.map((item) => item.entry),
      ...(validate !== undefined ? { validate } : {}),
    });
    const xml = injectRfc5005(rendered.xml, rfc5005);
    return {
      xml,
      updatedAt: rendered.updatedAt,
      byteLength: utf8ByteLength(xml),
    };
  };

  const full = renderCount(entries.length);
  if (full.byteLength <= maxFeedBytes || entries.length === 0) {
    return {
      entries: [...entries],
      trimmedEntries: [],
      xml: full.xml,
      updatedAt: full.updatedAt,
      byteLength: full.byteLength,
      truncatedByBytes: false,
    };
  }

  let low = 0;
  let high = entries.length - 1;
  let bestCount = 0;
  let bestRender = renderCount(0);

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = renderCount(mid);
    if (candidate.byteLength <= maxFeedBytes) {
      bestCount = mid;
      bestRender = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return {
    entries: entries.slice(0, bestCount),
    trimmedEntries: entries.slice(bestCount),
    xml: bestRender.xml,
    updatedAt: bestRender.updatedAt,
    byteLength: bestRender.byteLength,
    truncatedByBytes: true,
  };
}

export function buildFeedEntryFromRow(
  baseUrl: string,
  platform: Platform,
  row: {
    key: string;
    documentJson: string;
    provenanceJson: string | null;
    entryUpdatedAt: string;
    publishedAt: string;
  },
): { built: BuiltArchiveEntry; input: FeedEntryInput } | null {
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(row.documentJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  const id = eventId(document as unknown as OpenAjangEvent);
  const htmlUrl = typeof document.url === 'string' ? document.url : '';
  if (!id || !htmlUrl) return null;

  let updated: string;
  let published: string;
  try {
    updated = toUtcSeconds(row.entryUpdatedAt);
    published = toUtcSeconds(row.publishedAt);
  } catch {
    return null;
  }

  const rawTitle = typeof document.title === 'string' ? document.title : id;
  const status = typeof document.status === 'string' ? document.status : 'scheduled';
  const provenance = parseEventProvenance(row.provenanceJson);
  const documentUrl =
    authoritativeNativeDocumentUrl(provenance) ?? hostedDocumentUrl(baseUrl, platform, row.key);
  const summary = formatEventSummary(document as unknown as OpenAjangEvent);
  const typedDoc = document as unknown as OpenAjangEvent;

  return {
    built: {
      id,
      key: row.key,
      documentUrl,
      htmlUrl,
      title: status === 'cancelled' ? `Cancelled: ${rawTitle}` : rawTitle,
      updated,
      published,
      summary,
      status,
      document: typedDoc,
    },
    input: {
      event: typedDoc,
      documentUrl,
      updatedAt: updated,
      publishedAt: published,
      summary,
    },
  };
}

function archiveConfigFor(
  baseUrl: string,
  platform: Platform,
  sourceId: string,
  sourceTitle: string,
  sourceUrl: string,
  sourceHtmlUrl: string | null,
  seq: number,
  updatedAt: string,
): { config: AtomFeedConfig; archiveUrl: string; currentUrl: string } {
  const archiveUrl = archiveUrlFor(baseUrl, platform, sourceId, seq);
  const currentUrl = `${baseUrl}${feedPathFor(platform, sourceId)}`;
  return {
    archiveUrl,
    currentUrl,
    config: {
      id: feedIdFor(platform, sourceId),
      title: sourceTitle,
      subtitle: subtitleFor(sourceUrl),
      updatedAt: toUtcSeconds(updatedAt),
      selfUrl: archiveUrl,
      ...(sourceHtmlUrl ? { alternateUrl: sourceHtmlUrl } : {}),
      author: { name: SERVICE_AUTHOR },
    },
  };
}

interface TipState {
  existingSeq: number | null;
  sealed: boolean;
  updatedAt: string;
  entriesByKey: Map<string, ArchiveEntryWrite>;
  entryBytesByKey: Map<string, number>;
  totalEntryBytes: number;
  newArchiveRef?: NewArchiveWrite;
}

/**
 * Synchronizes persisted RFC 5005 archive pages for a single source.
 *
 * - Cleans up entries for retired/missing events and drops empty archives.
 * - Preserves immutability of sealed archives (late revisions surface in the
 *   current feed and are only appended to the open tip archive if they later
 *   overflow again).
 * - Updates in place if an event is revised and re-overflows into the same open
 *   tip archive so no single archive document ever contains duplicate Event IDs.
 * - Enforces both `archivePageSize` and `maxFeedBytes` (reserving worst-case
 *   space for future `prev-archive` / `next-archive` links).
 */
export function syncArchivesForSource(options: SyncArchivesOptions): SyncArchivesResult {
  const {
    store,
    platform,
    sourceId,
    baseUrl,
    sourceTitle,
    sourceUrl,
    sourceHtmlUrl,
    currentEntryKeys,
    activeRows,
    policy,
    nowIso,
  } = options;

  const existingArchives = store.listArchivesForSource(platform, sourceId);
  const existingEntries = store.getArchiveEntriesForSource(platform, sourceId);
  const activeByKey = new Map(activeRows.map((row) => [row.key, row]));

  const removeEventKeysSet = new Set<string>();
  const entriesBySeq = new Map<number, ArchiveEntryRow[]>();
  for (const entry of existingEntries) {
    if (!activeByKey.has(entry.eventKey)) {
      removeEventKeysSet.add(entry.eventKey);
      continue;
    }
    const list = entriesBySeq.get(entry.archiveSeq);
    if (list) list.push(entry);
    else entriesBySeq.set(entry.archiveSeq, [entry]);
  }

  const liveArchives = existingArchives.filter(
    (archive) => (entriesBySeq.get(archive.seq)?.length ?? 0) > 0,
  );
  const seenVersions = new Set<string>();
  for (const archive of liveArchives) {
    const entries = entriesBySeq.get(archive.seq) ?? [];
    for (const entry of entries) {
      seenVersions.add(`${entry.eventKey}\0${entry.entryUpdatedAt}`);
    }
  }

  // Reserve worst-case RFC 5005 link overhead so adding a future next-archive link
  // never pushes an already-sealed archive past maxFeedBytes.
  const reservedLinkUrl = archiveUrlFor(baseUrl, platform, sourceId, 999999);
  const currentUrl = `${baseUrl}${feedPathFor(platform, sourceId)}`;
  const worstCaseRfc5005: Rfc5005Options = {
    isArchive: true,
    currentUrl,
    prevArchiveUrl: reservedLinkUrl,
    nextArchiveUrl: reservedLinkUrl,
  };
  const baseConfig: AtomFeedConfig = {
    id: feedIdFor(platform, sourceId),
    title: sourceTitle,
    subtitle: subtitleFor(sourceUrl),
    updatedAt: toUtcSeconds(nowIso),
    selfUrl: reservedLinkUrl,
    ...(sourceHtmlUrl ? { alternateUrl: sourceHtmlUrl } : {}),
    author: { name: SERVICE_AUTHOR },
  };
  const baseOverheadBytes = utf8ByteLength(
    injectRfc5005(
      renderAtomFeed({ config: baseConfig, entries: [], validate: false }).xml,
      worstCaseRfc5005,
    ),
  );
  const singleEntryBytes = (entry: ArchiveEntryWrite): number => {
    const parsed = buildFeedEntryFromRow(baseUrl, platform, {
      key: entry.eventKey,
      documentJson: entry.documentJson,
      provenanceJson: entry.provenanceJson,
      entryUpdatedAt: entry.entryUpdatedAt,
      publishedAt: entry.publishedAt,
    });
    if (!parsed) return Number.POSITIVE_INFINITY;
    const withOne = utf8ByteLength(
      injectRfc5005(
        renderAtomFeed({ config: baseConfig, entries: [parsed.input], validate: false }).xml,
        worstCaseRfc5005,
      ),
    );
    return Math.max(0, withOne - baseOverheadBytes);
  };
  const exactArchiveBytes = (entries: Iterable<ArchiveEntryWrite>): number => {
    const inputs: FeedEntryInput[] = [];
    for (const entry of entries) {
      const parsed = buildFeedEntryFromRow(baseUrl, platform, {
        key: entry.eventKey,
        documentJson: entry.documentJson,
        provenanceJson: entry.provenanceJson,
        entryUpdatedAt: entry.entryUpdatedAt,
        publishedAt: entry.publishedAt,
      });
      if (parsed) inputs.push(parsed.input);
    }
    return utf8ByteLength(
      injectRfc5005(
        renderAtomFeed({ config: baseConfig, entries: inputs, validate: false }).xml,
        worstCaseRfc5005,
      ),
    );
  };

  const toWrite = (row: EventRow, id: string): ArchiveEntryWrite => ({
    eventKey: row.key,
    eventId: id,
    entryUpdatedAt: row.entryUpdatedAt,
    publishedAt: row.publishedAt,
    documentJson: row.documentJson,
    provenanceJson: row.provenanceJson,
    archivedAt: nowIso,
  });

  const overflowRows = activeRows
    .filter((row) => !currentEntryKeys.has(row.key))
    .sort((left, right) => {
      const updatedDelta = compareMsAsc(left.entryUpdatedAt, right.entryUpdatedAt);
      if (updatedDelta !== 0) return updatedDelta;
      const identityDelta = compareStrings(left.identity, right.identity);
      if (identityDelta !== 0) return identityDelta;
      return compareStrings(left.key, right.key);
    });

  const sealSeqs = new Set<number>();
  const upsertMap = new Map<string, ArchiveEntryWrite & { archiveSeq: number }>();
  const touchMap = new Map<number, string>();
  const newArchives: NewArchiveWrite[] = [];

  const lastLive = liveArchives.at(-1);
  let tip: TipState | null = null;
  if (lastLive && !lastLive.sealed) {
    const entriesByKey = new Map<string, ArchiveEntryWrite>();
    const entryBytesByKey = new Map<string, number>();
    let totalEntryBytes = 0;
    for (const row of entriesBySeq.get(lastLive.seq) ?? []) {
      const write: ArchiveEntryWrite = {
        eventKey: row.eventKey,
        eventId: row.eventId,
        entryUpdatedAt: row.entryUpdatedAt,
        publishedAt: row.publishedAt,
        documentJson: row.documentJson,
        provenanceJson: row.provenanceJson,
        archivedAt: row.archivedAt,
      };
      const bytes = singleEntryBytes(write);
      entriesByKey.set(write.eventKey, write);
      entryBytesByKey.set(write.eventKey, bytes);
      totalEntryBytes += bytes;
    }
    tip = {
      existingSeq: lastLive.seq,
      sealed: false,
      updatedAt: lastLive.updatedAt,
      entriesByKey,
      entryBytesByKey,
      totalEntryBytes,
    };
  }

  const sealTip = (): void => {
    if (!tip || tip.sealed) return;
    tip.sealed = true;
    if (tip.existingSeq !== null) {
      sealSeqs.add(tip.existingSeq);
    } else if (tip.newArchiveRef) {
      tip.newArchiveRef.sealed = true;
    }
  };

  const advanceTipUpdatedAt = (
    state: TipState,
    entryUpdatedAt: string,
    isReplace: boolean,
  ): void => {
    const currentMs = Date.parse(state.updatedAt);
    const entryMs = Date.parse(entryUpdatedAt);
    let nextUpdated = state.updatedAt;
    if (isReplace) {
      const baseMs = Math.max(
        Number.isFinite(currentMs) ? currentMs : 0,
        Number.isFinite(entryMs) ? entryMs : 0,
      );
      nextUpdated = nextStamp(state.updatedAt, new Date(baseMs));
    } else if (Number.isFinite(entryMs) && (!Number.isFinite(currentMs) || entryMs > currentMs)) {
      nextUpdated = entryUpdatedAt;
    }
    state.updatedAt = nextUpdated;
    if (state.existingSeq !== null) {
      touchMap.set(state.existingSeq, nextUpdated);
    } else if (state.newArchiveRef) {
      state.newArchiveRef.updatedAt = nextUpdated;
    }
  };

  const startNewArchive = (entry: ArchiveEntryWrite, entryBytes: number): void => {
    const archiveWrite: NewArchiveWrite = {
      sealed: 1 >= policy.archivePageSize,
      updatedAt: entry.entryUpdatedAt,
      createdAt: nowIso,
      entries: [entry],
    };
    newArchives.push(archiveWrite);
    tip = {
      existingSeq: null,
      sealed: archiveWrite.sealed,
      updatedAt: archiveWrite.updatedAt,
      entriesByKey: new Map([[entry.eventKey, entry]]),
      entryBytesByKey: new Map([[entry.eventKey, entryBytes]]),
      totalEntryBytes: entryBytes,
      newArchiveRef: archiveWrite,
    };
  };

  const recordTipEntry = (
    state: TipState,
    entry: ArchiveEntryWrite,
    entryBytes: number,
    isReplace: boolean,
  ): void => {
    const prevBytes = state.entryBytesByKey.get(entry.eventKey) ?? 0;
    state.entriesByKey.set(entry.eventKey, entry);
    state.entryBytesByKey.set(entry.eventKey, entryBytes);
    state.totalEntryBytes += entryBytes - prevBytes;
    advanceTipUpdatedAt(state, entry.entryUpdatedAt, isReplace);

    if (state.existingSeq !== null) {
      upsertMap.set(`${state.existingSeq}\0${entry.eventKey}`, {
        ...entry,
        archiveSeq: state.existingSeq,
      });
    } else if (state.newArchiveRef) {
      const target = state.newArchiveRef.entries as ArchiveEntryWrite[];
      const existingIndex = target.findIndex((item) => item.eventKey === entry.eventKey);
      if (existingIndex !== -1) target[existingIndex] = entry;
      else target.push(entry);
    }

    if (state.entriesByKey.size >= policy.archivePageSize) {
      sealTip();
    }
  };

  for (const row of overflowRows) {
    const built = buildFeedEntryFromRow(baseUrl, platform, row);
    if (!built) continue;
    const versionKey = `${row.key}\0${row.entryUpdatedAt}`;
    if (seenVersions.has(versionKey)) continue;

    const entry = toWrite(row, built.built.id);
    const entryBytes = singleEntryBytes(entry);
    if (!Number.isFinite(entryBytes)) continue;

    if (tip && !tip.sealed) {
      const existingInTip = tip.entriesByKey.has(entry.eventKey);
      if (existingInTip) {
        const prevBytes = tip.entryBytesByKey.get(entry.eventKey) ?? 0;
        const estimated = baseOverheadBytes + tip.totalEntryBytes - prevBytes + entryBytes;
        let fits = estimated <= policy.maxFeedBytes || tip.entriesByKey.size === 1;
        if (!fits && estimated <= policy.maxFeedBytes + 128) {
          const candidateMap = new Map(tip.entriesByKey);
          candidateMap.set(entry.eventKey, entry);
          fits = exactArchiveBytes(candidateMap.values()) <= policy.maxFeedBytes;
        }
        if (fits) {
          recordTipEntry(tip, entry, entryBytes, true);
          seenVersions.add(versionKey);
          continue;
        }
        sealTip();
        startNewArchive(entry, entryBytes);
        seenVersions.add(versionKey);
        continue;
      }

      if (tip.entriesByKey.size < policy.archivePageSize) {
        const estimated = baseOverheadBytes + tip.totalEntryBytes + entryBytes;
        let fits = estimated < policy.maxFeedBytes - 128;
        if (!fits && estimated <= policy.maxFeedBytes + 128) {
          const candidateEntries = [...tip.entriesByKey.values(), entry];
          fits = exactArchiveBytes(candidateEntries) <= policy.maxFeedBytes;
        }
        if (fits) {
          recordTipEntry(tip, entry, entryBytes, false);
          seenVersions.add(versionKey);
          continue;
        }
      }
      sealTip();
    }

    startNewArchive(entry, entryBytes);
    seenVersions.add(versionKey);
  }

  const removeEventKeys = [...removeEventKeysSet];
  const upsertEntries = [...upsertMap.values()];
  const sealSeqList = [...sealSeqs];
  const touchArchives = [...touchMap.entries()].map(([seq, updatedAt]) => ({ seq, updatedAt }));

  const archiveChanged =
    removeEventKeys.length > 0 ||
    upsertEntries.length > 0 ||
    newArchives.length > 0 ||
    sealSeqList.length > 0;

  const archives = store.syncSourceArchives(platform, sourceId, {
    removeEventKeys,
    upsertEntries,
    newArchives,
    sealSeqs: sealSeqList,
    touchArchives,
    nowIso,
  });

  return {
    archives,
    latestArchiveSeq: archives.at(-1)?.seq ?? null,
    archiveChanged,
  };
}

/**
 * Pure-ish read path for serving `/feeds/:platform/:sourceId/archive/:seq.atom`.
 *
 * Returns `{ kind: 'not_found' }` when archiving is disabled, the source is
 * missing or uses an external native feed, or the requested archive sequence
 * does not exist or has no valid entries.
 */
export function buildArchiveFeed(
  store: BridgeStore,
  platform: string,
  sourceId: string,
  seq: number,
  publicBaseUrl: string,
  retention?: Partial<RetentionPolicy>,
): ArchiveLookupResult {
  const policy = resolveRetentionPolicy(retention);
  if (!policy.archiveEnabled) return { kind: 'not_found' };
  if (!Number.isInteger(seq) || seq < 1) return { kind: 'not_found' };

  const source = store.getSource(platform, sourceId);
  if (!source || source.externalFeedUrl !== null) return { kind: 'not_found' };

  const archive = store.getArchive(platform, sourceId, seq);
  if (!archive) return { kind: 'not_found' };

  const baseUrl = normalizeBaseUrl(publicBaseUrl);
  const rows = store.getArchiveEntries(platform, sourceId, seq);
  const builtPairs: Array<{ built: BuiltArchiveEntry; input: FeedEntryInput }> = [];
  for (const row of rows) {
    const pair = buildFeedEntryFromRow(baseUrl, source.platform, {
      key: row.eventKey,
      documentJson: row.documentJson,
      provenanceJson: row.provenanceJson,
      entryUpdatedAt: row.entryUpdatedAt,
      publishedAt: row.publishedAt,
    });
    if (pair && validateSafe(pair.built.document).valid) builtPairs.push(pair);
  }
  if (builtPairs.length === 0) return { kind: 'not_found' };

  builtPairs.sort((left, right) => {
    const delta = Date.parse(right.built.updated) - Date.parse(left.built.updated);
    if (delta !== 0) return delta;
    const idDelta = compareStrings(left.built.id, right.built.id);
    if (idDelta !== 0) return idDelta;
    return compareStrings(left.built.key, right.built.key);
  });

  const liveArchives = store.listArchivesForSource(platform, sourceId);
  const currentIndex = liveArchives.findIndex((item) => item.seq === seq);
  const prevArchive = currentIndex > 0 ? liveArchives[currentIndex - 1] : null;
  const nextArchive =
    currentIndex !== -1 && currentIndex < liveArchives.length - 1
      ? liveArchives[currentIndex + 1]
      : null;

  const prevArchiveUrl = prevArchive
    ? archiveUrlFor(baseUrl, source.platform, source.sourceId, prevArchive.seq)
    : null;
  const nextArchiveUrl = nextArchive
    ? archiveUrlFor(baseUrl, source.platform, source.sourceId, nextArchive.seq)
    : null;

  let latestMs = Date.parse(archive.updatedAt);
  if (!Number.isFinite(latestMs)) latestMs = 0;
  for (const pair of builtPairs) {
    const ms = Date.parse(pair.built.updated);
    if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
  }
  const updatedStamp = new Date(latestMs).toISOString();
  const { config, archiveUrl, currentUrl } = archiveConfigFor(
    baseUrl,
    source.platform,
    source.sourceId,
    source.title,
    source.sourceUrl,
    source.htmlUrl,
    seq,
    updatedStamp,
  );
  const rendered = renderAtomFeed({
    config,
    entries: builtPairs.map((pair) => pair.input),
    validate: false,
  });
  const xml = injectRfc5005(rendered.xml, {
    isArchive: true,
    currentUrl,
    prevArchiveUrl,
    nextArchiveUrl,
  });

  return {
    kind: 'archive',
    source: sourceInfoFromRow(baseUrl, source),
    seq,
    sealed: archive.sealed,
    archiveUrl,
    currentUrl,
    prevArchiveUrl,
    nextArchiveUrl,
    updated: rendered.updatedAt,
    entries: builtPairs.map((pair) => pair.built),
    xml,
    etag: etagFor(xml),
    lastModified: httpDate(updatedStamp),
  };
}
