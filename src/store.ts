import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SourceRef } from './discover/types.js';

export interface SourceRow {
  platform: SourceRef['platform'];
  sourceId: string;
  sourceUrl: string;
  title: string;
  htmlUrl: string | null;
  listingFingerprint: string | null;
  listingCheckedAt: string | null;
  feedUpdatedAt: string | null;
  externalFeedUrl: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventRow {
  platform: SourceRef['platform'];
  sourceId: string;
  key: string;
  identity: string;
  lookupUrl: string | null;
  listingFingerprint: string | null;
  documentJson: string;
  canonicalHash: string;
  publishedAt: string;
  entryUpdatedAt: string;
  docUpdatedAt: string;
  lastResolvedAt: string;
  lastSeenAt: string;
  provenanceJson: string | null;
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourceUpdate {
  title?: string;
  htmlUrl?: string | null;
  listingFingerprint?: string | null;
  listingCheckedAt?: string | null;
  feedUpdatedAt?: string | null;
  externalFeedUrl?: string | null;
  lastError?: string | null;
  updatedAt?: string;
}

export interface EventUpdate {
  identity?: string;
  lookupUrl?: string | null;
  listingFingerprint?: string | null;
  documentJson?: string;
  canonicalHash?: string;
  publishedAt?: string;
  entryUpdatedAt?: string;
  docUpdatedAt?: string;
  lastResolvedAt?: string;
  lastSeenAt?: string;
  provenanceJson?: string | null;
  retiredAt?: string | null;
  updatedAt?: string;
}

type SqlValue = string | number | null;

function sourceFromRow(row: Record<string, unknown>): SourceRow {
  return {
    platform: String(row.platform) as SourceRow['platform'],
    sourceId: String(row.source_id),
    sourceUrl: String(row.source_url),
    title: String(row.title),
    htmlUrl: row.html_url === null ? null : String(row.html_url),
    listingFingerprint: row.listing_fingerprint === null ? null : String(row.listing_fingerprint),
    listingCheckedAt: row.listing_checked_at === null ? null : String(row.listing_checked_at),
    feedUpdatedAt: row.feed_updated_at === null ? null : String(row.feed_updated_at),
    externalFeedUrl: row.external_feed_url === null ? null : String(row.external_feed_url),
    lastError: row.last_error === null ? null : String(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function eventFromRow(row: Record<string, unknown>): EventRow {
  return {
    platform: String(row.platform) as EventRow['platform'],
    sourceId: String(row.source_id),
    key: String(row.key),
    identity: String(row.identity),
    lookupUrl: row.lookup_url === null ? null : String(row.lookup_url),
    listingFingerprint: row.listing_fingerprint === null ? null : String(row.listing_fingerprint),
    documentJson: String(row.document_json),
    canonicalHash: String(row.canonical_hash),
    publishedAt: String(row.published_at),
    entryUpdatedAt: String(row.entry_updated_at),
    docUpdatedAt: String(row.doc_updated_at),
    lastResolvedAt: String(row.last_resolved_at),
    lastSeenAt: String(row.last_seen_at),
    provenanceJson:
      row.provenance_json === null || row.provenance_json === undefined
        ? null
        : String(row.provenance_json),
    retiredAt:
      row.retired_at === null || row.retired_at === undefined ? null : String(row.retired_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class BridgeStore {
  readonly path: string;
  private readonly db: DatabaseSync;

  constructor(databasePath = ':memory:') {
    this.path = databasePath;
    if (databasePath !== ':memory:') {
      const directory = path.dirname(databasePath);
      if (directory && directory !== '.') fs.mkdirSync(directory, { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (databasePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        html_url TEXT,
        listing_fingerprint TEXT,
        listing_checked_at TEXT,
        feed_updated_at TEXT,
        external_feed_url TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (platform, source_id)
      );
      DROP INDEX IF EXISTS sources_url;
      CREATE INDEX IF NOT EXISTS sources_url_lookup ON sources(source_url);

      CREATE TABLE IF NOT EXISTS events (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        key TEXT NOT NULL,
        identity TEXT NOT NULL,
        lookup_url TEXT,
        listing_fingerprint TEXT,
        document_json TEXT NOT NULL,
        canonical_hash TEXT NOT NULL,
        published_at TEXT NOT NULL,
        entry_updated_at TEXT NOT NULL,
        doc_updated_at TEXT NOT NULL,
        last_resolved_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        provenance_json TEXT,
        retired_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (platform, key),
        UNIQUE (platform, source_id, identity),
        FOREIGN KEY (platform, source_id) REFERENCES sources(platform, source_id)
      );
      CREATE INDEX IF NOT EXISTS events_lookup
        ON events(platform, source_id, lookup_url);
      CREATE INDEX IF NOT EXISTS events_source
        ON events(platform, source_id, entry_updated_at);
      CREATE INDEX IF NOT EXISTS events_identity
        ON events(identity);
      CREATE INDEX IF NOT EXISTS events_lookup_url_only
        ON events(lookup_url);

      CREATE TABLE IF NOT EXISTS event_lookups (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        lookup_url TEXT NOT NULL,
        event_key TEXT NOT NULL,
        listing_fingerprint TEXT,
        PRIMARY KEY (platform, source_id, lookup_url),
        FOREIGN KEY (platform, event_key) REFERENCES events(platform, key)
      );
      CREATE INDEX IF NOT EXISTS event_lookups_url
        ON event_lookups(lookup_url);
    `);
    const columns = this.db.prepare('PRAGMA table_info(events)').all() as Array<{
      name?: unknown;
    }>;
    if (!columns.some((column) => column.name === 'provenance_json')) {
      this.db.exec('ALTER TABLE events ADD COLUMN provenance_json TEXT;');
    }
    if (!columns.some((column) => column.name === 'retired_at')) {
      this.db.exec('ALTER TABLE events ADD COLUMN retired_at TEXT;');
    }
  }

  private recordLookup(
    platform: string,
    sourceId: string,
    lookupUrl: string,
    eventKey: string,
    listingFingerprint: string | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO event_lookups
          (platform, source_id, lookup_url, event_key, listing_fingerprint)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(platform, source_id, lookup_url)
         DO UPDATE SET
           event_key = excluded.event_key,
           listing_fingerprint = COALESCE(excluded.listing_fingerprint, event_lookups.listing_fingerprint)`,
      )
      .run(platform, sourceId, lookupUrl, eventKey, listingFingerprint);
  }

  close(): void {
    this.db.close();
  }

  ensureSource(ref: SourceRef, nowIso: string): SourceRow {
    let existing = this.getSource(ref.platform, ref.sourceId);
    if (!existing) {
      const conflicting = this.getSourceByUrl(ref.sourceUrl);
      if (
        conflicting &&
        (conflicting.platform !== ref.platform || conflicting.sourceId !== ref.sourceId) &&
        this.getEventsForSource(conflicting.platform, conflicting.sourceId, {
          includeRetired: true,
        }).length === 0
      ) {
        this.db
          .prepare('DELETE FROM sources WHERE platform = ? AND source_id = ?')
          .run(conflicting.platform, conflicting.sourceId);
      }
      let fallbackTitle = ref.sourceUrl;
      try {
        fallbackTitle = new URL(ref.sourceUrl).hostname.replace(/^www\./, '');
      } catch {
        // Keep the source URL as a fallback label.
      }
      this.db
        .prepare(
          `INSERT INTO sources
            (platform, source_id, source_url, title, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(platform, source_id) DO NOTHING`,
        )
        .run(ref.platform, ref.sourceId, ref.sourceUrl, fallbackTitle, nowIso, nowIso);
      existing = this.getSource(ref.platform, ref.sourceId);
    }
    if (!existing) throw new Error('Failed to ensure source row');
    return existing;
  }

  getSource(platform: string, sourceId: string): SourceRow | null {
    const row = this.db
      .prepare('SELECT * FROM sources WHERE platform = ? AND source_id = ?')
      .get(platform, sourceId) as Record<string, unknown> | undefined;
    return row ? sourceFromRow(row) : null;
  }

  getSourceByUrl(sourceUrl: string): SourceRow | null {
    const row = this.db
      .prepare('SELECT * FROM sources WHERE source_url = ? ORDER BY updated_at DESC LIMIT 1')
      .get(sourceUrl) as Record<string, unknown> | undefined;
    return row ? sourceFromRow(row) : null;
  }

  listSources(): SourceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM sources ORDER BY updated_at DESC, source_id ASC')
      .all() as Record<string, unknown>[];
    return rows.map(sourceFromRow);
  }

  updateSource(platform: string, sourceId: string, update: SourceUpdate): void {
    const columns: Array<[string, SqlValue | undefined]> = [
      ['title', update.title],
      ['html_url', update.htmlUrl],
      ['listing_fingerprint', update.listingFingerprint],
      ['listing_checked_at', update.listingCheckedAt],
      ['feed_updated_at', update.feedUpdatedAt],
      ['external_feed_url', update.externalFeedUrl],
      ['last_error', update.lastError],
      ['updated_at', update.updatedAt],
    ];
    const assignments: string[] = [];
    const values: SqlValue[] = [];
    for (const [column, value] of columns) {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (assignments.length === 0) return;
    values.push(platform, sourceId);
    this.db
      .prepare(`UPDATE sources SET ${assignments.join(', ')} WHERE platform = ? AND source_id = ?`)
      .run(...values);
  }

  getEventsForSource(
    platform: string,
    sourceId: string,
    options?: { includeRetired?: boolean },
  ): EventRow[] {
    const sql = options?.includeRetired
      ? 'SELECT * FROM events WHERE platform = ? AND source_id = ?'
      : 'SELECT * FROM events WHERE platform = ? AND source_id = ? AND retired_at IS NULL';
    const rows = this.db.prepare(sql).all(platform, sourceId) as Record<string, unknown>[];
    return rows.map(eventFromRow);
  }

  getEventByKey(platform: string, key: string): EventRow | null {
    const row = this.db
      .prepare('SELECT * FROM events WHERE platform = ? AND key = ?')
      .get(platform, key) as Record<string, unknown> | undefined;
    return row ? eventFromRow(row) : null;
  }

  getEventLookup(
    platform: string,
    sourceId: string,
    lookupUrl: string,
  ): { event: EventRow; listingFingerprint: string | null } | null {
    const alias = this.db
      .prepare(
        `SELECT event_key, listing_fingerprint FROM event_lookups
         WHERE platform = ? AND source_id = ? AND lookup_url = ?`,
      )
      .get(platform, sourceId, lookupUrl) as Record<string, unknown> | undefined;
    if (alias) {
      const event = this.getEventByKey(platform, String(alias.event_key));
      if (event && event.retiredAt === null) {
        const stored = alias.listing_fingerprint;
        return {
          event,
          listingFingerprint: stored === null ? null : String(stored),
        };
      }
    }
    const row = this.db
      .prepare(
        `SELECT * FROM events
         WHERE platform = ? AND source_id = ? AND lookup_url = ? AND retired_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(platform, sourceId, lookupUrl) as Record<string, unknown> | undefined;
    if (!row) return null;
    const event = eventFromRow(row);
    return { event, listingFingerprint: event.listingFingerprint };
  }

  getEventByIdentity(platform: string, sourceId: string, identity: string): EventRow | null {
    const row = this.db
      .prepare('SELECT * FROM events WHERE platform = ? AND source_id = ? AND identity = ?')
      .get(platform, sourceId, identity) as Record<string, unknown> | undefined;
    return row ? eventFromRow(row) : null;
  }

  findEventByUrl(candidates: readonly string[]): EventRow | null {
    const unique = Array.from(
      new Set(candidates.map((value) => value.trim()).filter((value) => value.length > 0)),
    );
    if (unique.length === 0) return null;
    const placeholders = unique.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT e.*
         FROM events e
         WHERE e.retired_at IS NULL
           AND e.rowid IN (
           SELECT rowid FROM events WHERE lookup_url IN (${placeholders})
           UNION
           SELECT rowid FROM events WHERE identity IN (${placeholders})
           UNION
           SELECT e2.rowid
           FROM event_lookups el
           JOIN events e2
             ON e2.platform = el.platform AND e2.key = el.event_key
           WHERE el.lookup_url IN (${placeholders})
         )
         ORDER BY e.last_resolved_at DESC
         LIMIT 1`,
      )
      .get(...unique, ...unique, ...unique) as Record<string, unknown> | undefined;
    return row ? eventFromRow(row) : null;
  }

  insertEvent(row: EventRow): void {
    this.db
      .prepare(
        `INSERT INTO events
          (platform, source_id, key, identity, lookup_url, listing_fingerprint,
           document_json, canonical_hash, published_at, entry_updated_at, doc_updated_at,
           last_resolved_at, last_seen_at, provenance_json, retired_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.platform,
        row.sourceId,
        row.key,
        row.identity,
        row.lookupUrl,
        row.listingFingerprint,
        row.documentJson,
        row.canonicalHash,
        row.publishedAt,
        row.entryUpdatedAt,
        row.docUpdatedAt,
        row.lastResolvedAt,
        row.lastSeenAt,
        row.provenanceJson,
        row.retiredAt,
        row.createdAt,
        row.updatedAt,
      );
    if (row.lookupUrl) {
      this.recordLookup(row.platform, row.sourceId, row.lookupUrl, row.key, row.listingFingerprint);
    }
  }

  updateEvent(platform: string, key: string, sourceId: string, update: EventUpdate): void {
    const columns: Array<[string, SqlValue | undefined]> = [
      ['identity', update.identity],
      ['lookup_url', update.lookupUrl],
      ['listing_fingerprint', update.listingFingerprint],
      ['document_json', update.documentJson],
      ['canonical_hash', update.canonicalHash],
      ['published_at', update.publishedAt],
      ['entry_updated_at', update.entryUpdatedAt],
      ['doc_updated_at', update.docUpdatedAt],
      ['last_resolved_at', update.lastResolvedAt],
      ['last_seen_at', update.lastSeenAt],
      ['provenance_json', update.provenanceJson],
      ['retired_at', update.retiredAt],
      ['updated_at', update.updatedAt],
    ];
    const assignments: string[] = [];
    const values: SqlValue[] = [];
    for (const [column, value] of columns) {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (assignments.length === 0) return;
    values.push(platform, key, sourceId);
    this.db
      .prepare(
        `UPDATE events SET ${assignments.join(', ')}
         WHERE platform = ? AND key = ? AND source_id = ?`,
      )
      .run(...values);
    if (update.lookupUrl) {
      this.recordLookup(
        platform,
        sourceId,
        update.lookupUrl,
        key,
        update.listingFingerprint ?? null,
      );
    }
  }

  /**
   * Deletes the given events and all referencing lookup aliases in one transaction.
   * Respects `PRAGMA foreign_keys = ON` by clearing `event_lookups` before `events`,
   * and only removes lookup rows for keys actually owned by `(platform, sourceId)`.
   */
  pruneEvents(platform: string, sourceId: string, keys: readonly string[]): number {
    const uniqueKeys = Array.from(new Set(keys.filter((key) => key.length > 0)));
    if (uniqueKeys.length === 0) return 0;

    const deleteOwnedEventLookups = this.db.prepare(
      `DELETE FROM event_lookups
       WHERE platform = ? AND event_key = ?
         AND EXISTS (
           SELECT 1 FROM events
           WHERE platform = ? AND source_id = ? AND key = ?
         )`,
    );
    const deleteEvent = this.db.prepare(
      'DELETE FROM events WHERE platform = ? AND source_id = ? AND key = ?',
    );

    let deleted = 0;
    this.db.exec('BEGIN');
    try {
      for (const key of uniqueKeys) {
        deleteOwnedEventLookups.run(platform, key, platform, sourceId, key);
        const result = deleteEvent.run(platform, sourceId, key);
        deleted += Number(result.changes);
      }
      this.db.exec('COMMIT');
      return deleted;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure if rollback cannot run.
      }
      throw error;
    }
  }
}
