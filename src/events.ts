import { compareEventRevisions, eventId, validateSafe, type OpenAjangEvent } from '@openajang/core';
import type { SourceRelationship } from '@openajang/resolver';
import type { SourceRef } from './discover/types.js';
import { SERVICE_AUTHOR } from './identity.js';
import {
  PROVENANCE_EXTENSION_KEY,
  stripFrozenProvenanceFields,
  validateProvenanceExtension,
  type ProvenanceExtension,
} from './provenance.js';
import { publicHttpsUrl } from './resolver/url-policy.js';
import type { BridgeStore, EventRow, EventUpdate } from './store.js';
import { canonicalDocumentHash, eventKeyFor, isRecord, nextStamp } from './util.js';

export interface EventProvenance {
  suppliedUrl: string;
  finalUrl: string | null;
  documentUrl: string | null;
  sourceHost: string | null;
  retrievedAt: string;
  platform: string | null;
  kind: string | null;
  outcome: string | null;
  redirectHistory: string[];
  viaDiscovery: boolean | null;
  sourceRelationship?: SourceRelationship | null;
  relationshipWarnings: string[];
}

export interface EventLookup {
  url: string;
  fingerprint: string;
}

export interface EventObservation {
  document: Record<string, unknown>;
  provenance: EventProvenance;
  provenanceExtension?: ProvenanceExtension | null;
  seenInListing: boolean;
  label: string;
  lookup?: EventLookup;
  expectedIdentity?: string;
}

export type EventTransition =
  | { kind: 'created'; key: string; previousLookupKey?: string }
  | { kind: 'unchanged'; key: string; previousLookupKey?: string; revived?: boolean }
  | { kind: 'revised'; key: string; stamp: string; previousLookupKey?: string; revived?: boolean }
  | { kind: 'rejected'; message: string };

export interface EventReconcilerOptions {
  store: BridgeStore;
  source: SourceRef;
  baseUrl: string;
  nowDate: Date;
  nowIso: string;
}

export interface FailedAttemptOptions {
  lookup?: EventLookup;
  seenInListing: boolean;
}

export function parseEventProvenance(raw: string | null): Partial<EventProvenance> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed as Partial<EventProvenance>) : null;
  } catch {
    return null;
  }
}

/**
 * Returns the organizer's authoritative HTTPS document URL when provenance
 * represents a source-linked native OpenAjang document. Returns null
 * for unverified/converted/mirrored documents or invalid/non-public URLs.
 */
export function authoritativeNativeDocumentUrl(
  provenance: Partial<EventProvenance> | null | undefined,
): string | null {
  if (!provenance) return null;
  if (provenance.platform !== 'native') return null;
  if (provenance.sourceRelationship !== 'source-linked') return null;
  if (typeof provenance.documentUrl !== 'string') return null;
  const trimmed = provenance.documentUrl.trim();
  if (!trimmed) return null;
  try {
    return publicHttpsUrl(trimmed).toString();
  } catch {
    return null;
  }
}

function normalizeIncomingDocument(
  event: Record<string, unknown>,
  provenanceExtension?: ProvenanceExtension | null,
): Record<string, unknown> {
  const clone = structuredClone(event) as Record<string, unknown>;
  // Per SPEC.md, publisher identifies the party serving the retrieved JSON document.
  clone.publisher = { name: SERVICE_AUTHOR };
  if (provenanceExtension && validateProvenanceExtension(provenanceExtension)) {
    const existingExtensions = isRecord(clone.extensions) ? { ...clone.extensions } : {};
    existingExtensions[PROVENANCE_EXTENSION_KEY] = structuredClone(provenanceExtension);
    clone.extensions = existingExtensions;
  }
  return clone;
}

function validateDocument(
  document: Record<string, unknown>,
): { ok: true; event: Record<string, unknown> } | { ok: false; message: string } {
  const validation = validateSafe(document);
  if (!validation.valid || !validation.event) {
    const message = validation.errors
      .slice(0, 3)
      .map((error) => error.message)
      .join('; ');
    return { ok: false, message: message || 'Document did not pass OpenAjang validation' };
  }
  return { ok: true, event: validation.event as unknown as Record<string, unknown> };
}

function serializeDocument(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function hostedDocumentUrl(baseUrl: string, source: SourceRef, key: string): string {
  return `${baseUrl}/events/${source.platform}/${key}.json`;
}

/**
 * Applies event observations from any provider to SQLite. The transitions are:
 * new event -> created; unchanged material document -> metadata-only update;
 * material change -> revised with advanced published second; invalid input ->
 * rejected; a listing URL that resolves to a different Event ID detaches and
 * retires the old row (`retired_at`, serving 410 Gone) before creating the new
 * event without overwriting the old document's audit history.
 */
export class EventReconciler {
  private readonly store: BridgeStore;
  private readonly source: SourceRef;
  private readonly baseUrl: string;
  private readonly nowDate: Date;
  private readonly nowIso: string;

  constructor(options: EventReconcilerOptions) {
    this.store = options.store;
    this.source = options.source;
    this.baseUrl = options.baseUrl;
    this.nowDate = options.nowDate;
    this.nowIso = options.nowIso;
  }

  recordFailedAttempt(row: EventRow, options: FailedAttemptOptions): void {
    const meta: EventUpdate = {
      lastResolvedAt: this.nowIso,
      updatedAt: this.nowIso,
    };
    if (options.lookup) {
      meta.lookupUrl = options.lookup.url;
      meta.listingFingerprint = options.lookup.fingerprint;
    }
    if (options.seenInListing) meta.lastSeenAt = this.nowIso;
    this.store.updateEvent(row.platform, row.key, row.sourceId, meta);
  }

  observe(observation: EventObservation): EventTransition {
    const prepared = normalizeIncomingDocument(
      observation.document,
      observation.provenanceExtension,
    );
    const identity = eventId(prepared as unknown as OpenAjangEvent);
    if (!identity) {
      return { kind: 'rejected', message: 'event has no effective Event ID' };
    }
    if (observation.expectedIdentity && identity !== observation.expectedIdentity) {
      return { kind: 'rejected', message: 'its Event ID changed unexpectedly' };
    }

    const existing = this.store.getEventByIdentity(
      this.source.platform,
      this.source.sourceId,
      identity,
    );
    const lookupRow = observation.lookup
      ? (this.store.getEventLookup(
          this.source.platform,
          this.source.sourceId,
          observation.lookup.url,
        )?.event ?? null)
      : null;
    const key = existing?.key ?? eventKeyFor(this.source.platform, this.source.sourceId, identity);
    const provenanceJson = JSON.stringify({
      ...observation.provenance,
      documentUrl:
        observation.provenance.documentUrl ?? hostedDocumentUrl(this.baseUrl, this.source, key),
    });

    const meta: EventUpdate = {
      lastResolvedAt: this.nowIso,
      provenanceJson,
      updatedAt: this.nowIso,
    };
    if (observation.seenInListing) meta.lastSeenAt = this.nowIso;
    if (observation.lookup) {
      meta.lookupUrl = observation.lookup.url;
      meta.listingFingerprint = observation.lookup.fingerprint;
    }

    if (!existing) {
      const validated = validateDocument({ ...prepared, updated_at: this.nowIso });
      if (!validated.ok) return { kind: 'rejected', message: validated.message };
      this.store.insertEvent({
        platform: this.source.platform,
        sourceId: this.source.sourceId,
        key,
        identity,
        lookupUrl: observation.lookup?.url ?? null,
        listingFingerprint: observation.lookup?.fingerprint ?? null,
        documentJson: serializeDocument(validated.event),
        canonicalHash: canonicalDocumentHash(validated.event),
        publishedAt: this.nowIso,
        entryUpdatedAt: this.nowIso,
        docUpdatedAt: this.nowIso,
        lastResolvedAt: this.nowIso,
        lastSeenAt: this.nowIso,
        provenanceJson,
        retiredAt: null,
        createdAt: this.nowIso,
        updatedAt: this.nowIso,
      });
      const previousLookupKey = this.detachConflictingLookup(lookupRow, key);
      return {
        kind: 'created',
        key,
        ...(previousLookupKey ? { previousLookupKey } : {}),
      };
    }

    const revived = existing.retiredAt !== null;
    if (revived) {
      meta.retiredAt = null;
    }

    const previous = JSON.parse(existing.documentJson) as Record<string, unknown>;
    const comparison = compareEventRevisions(
      stripFrozenProvenanceFields(previous),
      stripFrozenProvenanceFields(prepared),
    );
    if (!comparison.sameId) {
      return { kind: 'rejected', message: 'its Event ID changed unexpectedly' };
    }
    if (!comparison.changed) {
      const previousLookupKey = this.detachConflictingLookup(lookupRow, existing.key);
      this.store.updateEvent(existing.platform, existing.key, existing.sourceId, meta);
      return {
        kind: 'unchanged',
        key: existing.key,
        ...(previousLookupKey ? { previousLookupKey } : {}),
        ...(revived ? { revived: true } : {}),
      };
    }

    const stamp = nextStamp(existing.docUpdatedAt, this.nowDate);
    const validated = validateDocument({ ...prepared, updated_at: stamp });
    if (!validated.ok) {
      return { kind: 'rejected', message: validated.message };
    }
    const previousLookupKey = this.detachConflictingLookup(lookupRow, existing.key);
    this.store.updateEvent(existing.platform, existing.key, existing.sourceId, {
      ...meta,
      documentJson: serializeDocument(validated.event),
      canonicalHash: canonicalDocumentHash(validated.event),
      entryUpdatedAt: stamp,
      docUpdatedAt: stamp,
    });
    return {
      kind: 'revised',
      key: existing.key,
      stamp,
      ...(previousLookupKey ? { previousLookupKey } : {}),
      ...(revived ? { revived: true } : {}),
    };
  }

  private detachConflictingLookup(lookupRow: EventRow | null, resolvedKey: string): string | null {
    if (!lookupRow || lookupRow.key === resolvedKey) return null;
    this.store.updateEvent(lookupRow.platform, lookupRow.key, lookupRow.sourceId, {
      lookupUrl: null,
      retiredAt: this.nowIso,
      updatedAt: this.nowIso,
    });
    return lookupRow.key;
  }
}
