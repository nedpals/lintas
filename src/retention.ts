import type { EventRow } from './store.js';

export const DEFAULT_MAX_EVENTS_PER_SOURCE = 100;
export const DEFAULT_PAST_EVENT_RETENTION_DAYS: number | null = null;
export const DEFAULT_ARCHIVE_ENABLED = false;
export const DEFAULT_ARCHIVE_MAX_EVENTS_PER_SOURCE = 1000;
export const DEFAULT_MAX_FEED_BYTES = 2 * 1024 * 1024;

const MS_PER_DAY = 86_400_000;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface RetentionPolicy {
  maxEventsPerSource: number;
  pastEventRetentionDays: number | null;
  archiveEnabled: boolean;
  maxStoredEventsPerSource: number;
  archivePageSize: number;
  maxFeedBytes: number;
}

interface EventCandidate {
  row: EventRow;
  effectiveEndMs: number;
  entryUpdatedMs: number;
  isPast: boolean;
  listed: boolean;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return isPositiveInteger(value) ? value : fallback;
}

function normalizeOptionalPositiveInteger(value: number | null | undefined): number | null {
  return isPositiveInteger(value) ? value : null;
}

/**
 * Resolves a partial retention policy, keeping only positive integers
 * and falling back to safe defaults for missing or invalid values.
 * Age pruning (`pastEventRetentionDays`) is opt-in and defaults to `null` (disabled).
 */
export function resolveRetentionPolicy(partial?: Partial<RetentionPolicy>): RetentionPolicy {
  const maxEventsPerSource = normalizePositiveInteger(
    partial?.maxEventsPerSource,
    DEFAULT_MAX_EVENTS_PER_SOURCE,
  );
  const pastEventRetentionDays = normalizeOptionalPositiveInteger(partial?.pastEventRetentionDays);
  const archiveEnabled = partial?.archiveEnabled === true;
  const archivePageSize = normalizePositiveInteger(partial?.archivePageSize, maxEventsPerSource);
  const maxStoredEventsPerSource = isPositiveInteger(partial?.maxStoredEventsPerSource)
    ? Math.max(maxEventsPerSource, partial.maxStoredEventsPerSource)
    : archiveEnabled
      ? Math.max(maxEventsPerSource, DEFAULT_ARCHIVE_MAX_EVENTS_PER_SOURCE)
      : maxEventsPerSource;
  const maxFeedBytes = normalizePositiveInteger(partial?.maxFeedBytes, DEFAULT_MAX_FEED_BYTES);

  return {
    maxEventsPerSource,
    pastEventRetentionDays,
    archiveEnabled,
    maxStoredEventsPerSource,
    archivePageSize,
    maxFeedBytes,
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (DATE_ONLY_RE.test(trimmed)) {
    const endOfDayIso = `${trimmed}T23:59:59.999Z`;
    const ms = Date.parse(endOfDayIso);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString().startsWith(trimmed) ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function parseDocumentMeta(documentJson: string): {
  effectiveEndMs: number;
  status: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentJson);
  } catch {
    return { effectiveEndMs: Number.POSITIVE_INFINITY, status: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { effectiveEndMs: Number.POSITIVE_INFINITY, status: null };
  }
  const doc = parsed as Record<string, unknown>;
  const endMs = parseTimestampMs(doc.ends_at);
  const startMs = parseTimestampMs(doc.starts_at);
  const effectiveEndMs = endMs ?? startMs ?? Number.POSITIVE_INFINITY;
  const status = typeof doc.status === 'string' ? doc.status : null;
  return { effectiveEndMs, status };
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareNumbersAsc(left: number, right: number): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareEvictionOrder(left: EventCandidate, right: EventCandidate): number {
  // Evict past events before upcoming, ongoing, or postponed events.
  if (left.isPast !== right.isPast) return left.isPast ? -1 : 1;
  // Evict unlisted events before events still present in the upstream listing.
  if (left.listed !== right.listed) return left.listed ? 1 : -1;
  // Oldest effective end for past events; oldest entry update for non-past events.
  const primaryDelta = left.isPast
    ? compareNumbersAsc(left.effectiveEndMs, right.effectiveEndMs)
    : compareNumbersAsc(left.entryUpdatedMs, right.entryUpdatedMs);
  if (primaryDelta !== 0) return primaryDelta;
  const updatedDelta = compareStrings(left.row.entryUpdatedAt, right.row.entryUpdatedAt);
  if (updatedDelta !== 0) return updatedDelta;
  const identityDelta = compareStrings(left.row.identity, right.row.identity);
  if (identityDelta !== 0) return identityDelta;
  return compareStrings(left.row.key, right.row.key);
}

/**
 * Selects events to prune from a single source in two phases:
 *
 * Phase 1 (opt-in age pruning): runs only when `pastEventRetentionDays` is a
 * positive integer. Removes only unlisted past events whose effective end
 * timestamp AND last entry update are both strictly older than the retention cutoff.
 *
 * Phase 2 (persisted history hard count cap): if remaining events still exceed
 * `maxStoredEventsPerSource`, evicts the safest events first (past before non-past,
 * unlisted before listed, oldest first, deterministic tie-breakers).
 */
export function selectEventsToPrune(
  rows: readonly EventRow[],
  nowDate: Date,
  policy: Partial<RetentionPolicy> = {},
  listedKeys?: ReadonlySet<string>,
): EventRow[] {
  const resolved = resolveRetentionPolicy(policy);
  const nowMs = nowDate.getTime();
  const cutoffMs =
    resolved.pastEventRetentionDays !== null
      ? nowMs - resolved.pastEventRetentionDays * MS_PER_DAY
      : null;

  const candidates: EventCandidate[] = rows.map((row) => {
    const meta = parseDocumentMeta(row.documentJson);
    const parsedUpdatedMs = Date.parse(row.entryUpdatedAt);
    const entryUpdatedMs = Number.isFinite(parsedUpdatedMs)
      ? parsedUpdatedMs
      : Number.POSITIVE_INFINITY;
    const isPast = meta.effectiveEndMs < nowMs && meta.status !== 'postponed';
    return {
      row,
      effectiveEndMs: meta.effectiveEndMs,
      entryUpdatedMs,
      isPast,
      listed: listedKeys?.has(row.key) ?? false,
    };
  });

  const phase1: EventCandidate[] = [];
  const remaining: EventCandidate[] = [];

  for (const candidate of candidates) {
    const staleByAge =
      cutoffMs !== null &&
      !candidate.listed &&
      candidate.isPast &&
      candidate.effectiveEndMs < cutoffMs &&
      candidate.entryUpdatedMs < cutoffMs;
    if (staleByAge) {
      phase1.push(candidate);
    } else {
      remaining.push(candidate);
    }
  }

  phase1.sort(compareEvictionOrder);

  const selected: EventRow[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (row: EventRow): void => {
    if (seenKeys.has(row.key)) return;
    seenKeys.add(row.key);
    selected.push(row);
  };

  for (const candidate of phase1) {
    pushUnique(candidate.row);
  }

  if (remaining.length > resolved.maxStoredEventsPerSource) {
    const excess = remaining.length - resolved.maxStoredEventsPerSource;
    remaining.sort(compareEvictionOrder);
    for (let index = 0; index < excess; index += 1) {
      const target = remaining[index];
      if (target) pushUnique(target.row);
    }
  }

  return selected;
}
