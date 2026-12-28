import { isValidUrl } from '@openajang/core';
import { normalizeDiscoveryUrl } from '@openajang/resolver';
import { SERVICE_CONVERSION_NOTE, SERVICE_CONVERTED_BY } from './identity.js';
import type { ConversionResult } from './resolver/types.js';
import { isRecord } from './util.js';

export const PROVENANCE_EXTENSION_KEY = 'openajang:provenance-unstable' as const;
export const BRIDGE_CONVERTED_BY = SERVICE_CONVERTED_BY;
export const BRIDGE_CONVERSION_NOTE = SERVICE_CONVERSION_NOTE;

export type ProvenanceMethod = 'converted' | 'editorial' | 'merged';
export type ProvenanceSourceRole = 'primary' | 'supplemental' | 'conflicting';

export interface ProvenanceSource {
  url: string;
  role?: ProvenanceSourceRole;
  format?: string;
  upstream_modified_at?: string;
}

export interface ProvenanceExtension {
  method: ProvenanceMethod;
  sources?: ProvenanceSource[];
  conflicted_fields?: string[];
  converted_by?: string;
  note?: string;
}

const VALID_METHODS = new Set<string>(['converted', 'editorial', 'merged']);
const VALID_ROLES = new Set<string>(['primary', 'supplemental', 'conflicting']);
const BLANK_TEXT_RE = /^[\p{White_Space}\uFEFF\u001C-\u001F]*$/u;
const STAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

export function hasNonBlankText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !BLANK_TEXT_RE.test(value);
}

function isFullDate(value: string): boolean {
  const parts = value.split('-').map(Number);
  if (parts.length !== 3) return false;
  const [y, m, d] = parts;
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y === 0 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Validates core RFC 3339 known-offset timestamps per SPEC.md §4.1:
 * uppercase T/Z, up to 6 fractional digits, valid calendar date/time,
 * rejects unknown -00:00 offset and leap second :60.
 */
export function isValidKnownOffsetStamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = STAMP_RE.exec(value);
  if (!match) return false;
  const base = match[1];
  const offset = match[3];
  if (offset === '-00:00') return false;
  if (offset !== 'Z') {
    const offH = Number(offset.slice(1, 3));
    const offM = Number(offset.slice(4, 6));
    if (offH > 23 || offM > 59) return false;
  }
  const [datePart, timePart] = base.split('T');
  if (!isFullDate(datePart)) return false;
  const [hh, mm, ss] = timePart.split(':').map(Number);
  if (hh > 23 || mm > 59 || ss > 59) return false;
  const isoStr = base + (offset === 'Z' ? '+00:00' : offset);
  return !Number.isNaN(Date.parse(isoStr));
}

function safeNormalizeDiscoveryUrl(rawUrl: string): string | null {
  if (!isValidUrl(rawUrl)) return null;
  try {
    return normalizeDiscoveryUrl(rawUrl);
  } catch {
    return null;
  }
}

/**
 * Validates a value against both schema.json and all procedural rules in
 * extensions/openajang-provenance-unstable/PROFILE.md.
 */
export function validateProvenanceExtension(value: unknown): value is ProvenanceExtension {
  if (!isRecord(value)) return false;

  const { method, sources, conflicted_fields, converted_by, note } = value;
  if (typeof method !== 'string' || !VALID_METHODS.has(method)) return false;

  if (converted_by !== undefined && !hasNonBlankText(converted_by)) return false;
  if (note !== undefined && !hasNonBlankText(note)) return false;

  let primaryCount = 0;
  let hasConflicting = false;
  const seenNormalizedUrls = new Set<string>();

  if (sources !== undefined) {
    if (!Array.isArray(sources) || sources.length === 0) return false;
    for (const item of sources) {
      if (!isRecord(item)) return false;
      if (typeof item.url !== 'string' || item.url.length === 0) return false;
      const normalizedUrl = safeNormalizeDiscoveryUrl(item.url);
      if (normalizedUrl === null || seenNormalizedUrls.has(normalizedUrl)) return false;
      seenNormalizedUrls.add(normalizedUrl);

      if (item.role !== undefined) {
        if (typeof item.role !== 'string' || !VALID_ROLES.has(item.role)) return false;
        if (item.role === 'primary') primaryCount += 1;
        if (item.role === 'conflicting') hasConflicting = true;
      }

      if (item.format !== undefined && !hasNonBlankText(item.format)) return false;
      if (
        item.upstream_modified_at !== undefined &&
        !isValidKnownOffsetStamp(item.upstream_modified_at)
      ) {
        return false;
      }
    }
  }

  const sourceCount = Array.isArray(sources) ? sources.length : 0;
  if (method === 'converted' && sourceCount < 1) return false;
  if (method === 'merged' && sourceCount < 2) return false;
  if (primaryCount > 1) return false;

  if (conflicted_fields !== undefined) {
    if (!hasConflicting) return false;
    if (!Array.isArray(conflicted_fields) || conflicted_fields.length === 0) return false;
    const seenFields = new Set<string>();
    for (const field of conflicted_fields) {
      if (!hasNonBlankText(field)) return false;
      if (seenFields.has(field)) return false;
      seenFields.add(field);
    }
  }

  return true;
}

export interface BuildConvertedProvenanceInput {
  sources: ReadonlyArray<{
    url: string | null | undefined;
    role?: ProvenanceSourceRole;
    format?: string;
    upstreamModifiedAt?: string | null;
  }>;
  merged?: boolean;
  convertedBy?: string;
  note?: string;
}

/**
 * Builds a strictly compliant `openajang:provenance-unstable` object for converted
 * (or genuinely multi-source merged) bridge-hosted documents. Returns null if no
 * valid public HTTP(S) upstream source URL is available.
 */
export function buildConvertedProvenance(
  input: BuildConvertedProvenanceInput,
): ProvenanceExtension | null {
  const seenNormalizedUrls = new Set<string>();
  const normalizedSources: ProvenanceSource[] = [];
  let hasPrimary = false;

  for (const raw of input.sources) {
    if (typeof raw.url !== 'string') continue;
    const trimmedUrl = raw.url.trim();
    const normalized = safeNormalizeDiscoveryUrl(trimmedUrl);
    if (!normalized || seenNormalizedUrls.has(normalized)) continue;
    seenNormalizedUrls.add(normalized);

    let role = raw.role;
    if (role === 'primary') {
      if (hasPrimary) {
        role = 'supplemental';
      } else {
        hasPrimary = true;
      }
    }

    const entry: ProvenanceSource = { url: trimmedUrl };
    if (role) entry.role = role;
    if (hasNonBlankText(raw.format)) entry.format = raw.format.trim();
    if (isValidKnownOffsetStamp(raw.upstreamModifiedAt)) {
      entry.upstream_modified_at = raw.upstreamModifiedAt;
    }
    normalizedSources.push(entry);
  }

  if (normalizedSources.length === 0) return null;

  const method: ProvenanceMethod =
    input.merged === true && normalizedSources.length >= 2 ? 'merged' : 'converted';

  const extension: ProvenanceExtension = {
    method,
    sources: normalizedSources,
    converted_by: hasNonBlankText(input.convertedBy) ? input.convertedBy : BRIDGE_CONVERTED_BY,
    note: hasNonBlankText(input.note) ? input.note : BRIDGE_CONVERSION_NOTE,
  };

  return validateProvenanceExtension(extension) ? extension : null;
}

function inferFormatFromResult(result: ConversionResult): string {
  const source = result.sources[0];
  if (
    source?.platform === 'ics' ||
    source?.kind === 'calendar' ||
    result.issues.some((issue) => issue.code === 'linked_calendar_used')
  ) {
    return 'icalendar';
  }
  if (
    source?.platform === 'website' &&
    result.evidence.some((item) => item.locator.includes('application/ld+json'))
  ) {
    return 'schema.org';
  }
  return 'html';
}

/**
 * Extracts `openajang:provenance-unstable` metadata from a ready ConversionResult.
 * Returns null for native OpenAjang documents (which must never emit method: "native").
 * Copies `upstream_modified_at` ONLY when `/updated_at` came from genuine upstream
 * evidence — never from a `retrievedAt` fallback.
 */
export function buildConversionProvenanceFromResult(
  result: Extract<ConversionResult, { outcome: 'ready' }>,
  fallbackUrl: string,
): ProvenanceExtension | null {
  const source = result.sources[0];
  if (source?.platform === 'native' || result.nativeProvenance) {
    return null;
  }

  const linkedCalendarIssue = result.issues.find((issue) => issue.code === 'linked_calendar_used');
  const linkedCalendarUrl =
    typeof linkedCalendarIssue?.params?.url === 'string'
      ? linkedCalendarIssue.params.url
      : undefined;

  const primaryUrl = linkedCalendarUrl ?? source?.finalUrl ?? source?.suppliedUrl ?? fallbackUrl;
  const format = inferFormatFromResult(result);

  const hasUpstreamUpdatedAt = result.evidence.some((item) => item.path === '/updated_at');
  const upstreamModifiedAt =
    hasUpstreamUpdatedAt && isValidKnownOffsetStamp(result.event.updated_at)
      ? result.event.updated_at
      : undefined;

  return buildConvertedProvenance({
    sources: [
      {
        url: primaryUrl,
        role: 'primary',
        format,
        upstreamModifiedAt,
      },
    ],
  });
}

/**
 * Returns a clone of an event document with provenance fields that must stay
 * frozen across unchanged rebuilds (`converted_by` and `sources[].upstream_modified_at`)
 * stripped for materiality comparisons, per PROFILE.md ("Freeze converted_by and
 * upstream_modified_at across unchanged rebuilds and update them only alongside
 * material revisions").
 */
export function stripFrozenProvenanceFields(
  document: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(document.extensions)) return document;
  const rawProv = document.extensions[PROVENANCE_EXTENSION_KEY];
  if (!isRecord(rawProv)) return document;

  const clone = structuredClone(document);
  const prov = (clone.extensions as Record<string, unknown>)[PROVENANCE_EXTENSION_KEY] as Record<
    string,
    unknown
  >;
  delete prov.converted_by;
  if (Array.isArray(prov.sources)) {
    prov.sources = prov.sources.map((src) => {
      if (!isRecord(src)) return src;
      const { upstream_modified_at: _upstreamModifiedAt, ...rest } = src;
      return rest;
    });
  }
  return clone;
}
