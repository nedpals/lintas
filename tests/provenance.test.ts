import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validateForConsumer, validateSafe, type OpenAjangEvent } from '@openajang/core';
import { buildFeed, EVENT_TTL_MS, eventJsonFor } from '../src/build.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import { EventReconciler } from '../src/events.js';
import { SERVICE_AUTHOR } from '../src/identity.js';
import {
  BRIDGE_CONVERSION_NOTE,
  BRIDGE_CONVERTED_BY,
  buildConversionProvenanceFromResult,
  buildConvertedProvenance,
  PROVENANCE_EXTENSION_KEY,
  validateProvenanceExtension,
} from '../src/provenance.js';
import type { ConversionResult } from '../src/resolver/types.js';
import { BridgeStore } from '../src/store.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const BASE = 'https://bridge.example';
const START = '2026-11-03T12:00:00.000Z';

function makeClock(start = START) {
  let current = new Date(start);
  return {
    now: () => new Date(current.getTime()),
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

test('validateProvenanceExtension enforces schema.json and all PROFILE.md procedural rules', () => {
  const validCases: Array<{ name: string; value: unknown }> = [
    {
      name: 'converted from third-party event page',
      value: {
        method: 'converted',
        sources: [
          {
            url: 'https://luma.com/3nzv58t2',
            role: 'primary',
            format: 'html',
            upstream_modified_at: '2026-09-12T04:30:00Z',
          },
        ],
        converted_by: 'lintas/0.1.0',
        note: 'Converted from public event page.',
      },
    },
    {
      name: 'editorial without sources',
      value: {
        method: 'editorial',
        note: 'Curated from a public community poster.',
      },
    },
    {
      name: 'merged with conflicting source and conflicted_fields',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://luma.com/3nzv58t2', role: 'primary', format: 'html' },
          {
            url: 'https://listings.example.net/webdavao-2026',
            role: 'conflicting',
            format: 'schema.org',
            upstream_modified_at: '2026-09-15T10:00:00.123456+08:00',
          },
        ],
        conflicted_fields: ['starts_at', 'location.physical.name'],
        note: 'Secondary listing disagrees on start time.',
      },
    },
    {
      name: 'unknown optional properties accepted for forward compatibility',
      value: {
        method: 'converted',
        sources: [
          {
            url: 'https://events.example.org/summit',
            role: 'primary',
            extractor_hint: 'json-ld',
          },
        ],
        revision_note_id: 'rev-2',
      },
    },
  ];

  for (const item of validCases) {
    assert.equal(validateProvenanceExtension(item.value), true, item.name);
  }

  const invalidCases: Array<{ name: string; value: unknown }> = [
    { name: 'null value', value: null },
    { name: 'forbidden native method', value: { method: 'native' } },
    { name: 'converted without sources', value: { method: 'converted' } },
    {
      name: 'merged with only one source',
      value: { method: 'merged', sources: [{ url: 'https://events.example.org/a' }] },
    },
    {
      name: 'editorial with empty sources array',
      value: { method: 'editorial', sources: [] },
    },
    {
      name: 'multiple primary sources',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://events.example.org/a', role: 'primary' },
          { url: 'https://listings.example.net/a', role: 'primary' },
        ],
      },
    },
    {
      name: 'duplicate source URLs after normalization (port + case + fragment)',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://EVENTS.EXAMPLE.ORG:443/summit#top', role: 'primary' },
          { url: 'https://events.example.org/summit', role: 'supplemental' },
        ],
      },
    },
    {
      name: 'duplicate source URLs via percent-encoded dot segments',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://events.example.org/a/%2e%2e/summit', role: 'primary' },
          { url: 'https://events.example.org/summit', role: 'supplemental' },
        ],
      },
    },
    {
      name: 'source URL with credentials',
      value: {
        method: 'converted',
        sources: [{ url: 'https://user:pass@events.example.org/summit' }],
      },
    },
    {
      name: 'source URL with non-HTTP scheme',
      value: {
        method: 'converted',
        sources: [{ url: 'urn:uuid:514f2697-c7d6-4fa0-975b-8c682a5dcf87' }],
      },
    },
    {
      name: 'conflicted_fields without a conflicting source',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://events.example.org/a', role: 'primary' },
          { url: 'https://listings.example.net/a', role: 'supplemental' },
        ],
        conflicted_fields: ['starts_at'],
      },
    },
    {
      name: 'duplicate conflicted_fields',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://events.example.org/a', role: 'primary' },
          { url: 'https://listings.example.net/a', role: 'conflicting' },
        ],
        conflicted_fields: ['starts_at', 'starts_at'],
      },
    },
    {
      name: 'blank conflicted_fields entry',
      value: {
        method: 'merged',
        sources: [
          { url: 'https://events.example.org/a', role: 'primary' },
          { url: 'https://listings.example.net/a', role: 'conflicting' },
        ],
        conflicted_fields: ['   '],
      },
    },
    {
      name: 'upstream_modified_at missing offset',
      value: {
        method: 'converted',
        sources: [
          { url: 'https://events.example.org/a', upstream_modified_at: '2026-09-12T04:30:00' },
        ],
      },
    },
    {
      name: 'upstream_modified_at with unknown -00:00 offset',
      value: {
        method: 'converted',
        sources: [
          {
            url: 'https://events.example.org/a',
            upstream_modified_at: '2026-09-12T04:30:00-00:00',
          },
        ],
      },
    },
    {
      name: 'upstream_modified_at with leap second :60',
      value: {
        method: 'converted',
        sources: [
          {
            url: 'https://events.example.org/a',
            upstream_modified_at: '2026-09-12T04:30:60Z',
          },
        ],
      },
    },
    {
      name: 'blank note with BOM',
      value: { method: 'editorial', note: '   \uFEFF  ' },
    },
    {
      name: 'blank format string',
      value: {
        method: 'converted',
        sources: [{ url: 'https://events.example.org/a', format: '  \t  ' }],
      },
    },
    {
      name: 'blank converted_by with ASCII separators',
      value: {
        method: 'converted',
        sources: [{ url: 'https://events.example.org/a' }],
        converted_by: '\u001C\u001F',
      },
    },
  ];

  for (const item of invalidCases) {
    assert.equal(validateProvenanceExtension(item.value), false, item.name);
  }
});

test('buildConversionProvenanceFromResult omits upstream_modified_at without upstream evidence and omits native documents', () => {
  const baseEvent: OpenAjangEvent = {
    openajang: '0.1',
    type: 'event',
    url: 'https://events.example.org/meetup',
    title: 'Meetup',
    starts_at: '2026-12-01T10:00:00Z',
    status: 'scheduled',
    organizer: { name: 'Example Org' },
    location: { type: 'physical', physical: { name: 'Hall' } },
    updated_at: START,
    publisher: { name: 'lintas' },
  };

  // Without /updated_at evidence, retrievedAt fallback MUST NOT leak into upstream_modified_at.
  const withoutEvidence: Extract<ConversionResult, { outcome: 'ready' }> = {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event: baseEvent,
    sources: [
      {
        suppliedUrl: 'https://events.example.org/meetup',
        finalUrl: 'https://events.example.org/meetup',
        platform: 'website',
        kind: 'event',
        retrievedAt: START,
        outcome: 'retrieved',
      },
    ],
    evidence: [
      {
        path: '/title',
        sourceIndex: 0,
        locator: 'script[type="application/ld+json"][0]#/name',
        excerpt: 'Meetup',
        method: 'structured',
      },
    ],
    issues: [],
    modelRuns: [],
  };
  const schemaOrgProv = buildConversionProvenanceFromResult(
    withoutEvidence,
    'https://events.example.org/meetup',
  );
  assert.ok(schemaOrgProv);
  assert.equal(validateProvenanceExtension(schemaOrgProv), true);
  assert.equal(schemaOrgProv.method, 'converted');
  assert.equal(schemaOrgProv.converted_by, BRIDGE_CONVERTED_BY);
  assert.equal(schemaOrgProv.note, BRIDGE_CONVERSION_NOTE);
  assert.deepEqual(schemaOrgProv.sources, [
    {
      url: 'https://events.example.org/meetup',
      role: 'primary',
      format: 'schema.org',
    },
  ]);

  // With genuine /updated_at evidence, upstream_modified_at IS emitted.
  const withEvidence: Extract<ConversionResult, { outcome: 'ready' }> = {
    ...withoutEvidence,
    event: { ...baseEvent, updated_at: '2026-10-20T09:15:00Z' },
    evidence: [
      ...withoutEvidence.evidence,
      {
        path: '/updated_at',
        sourceIndex: 0,
        locator: 'script[type="application/ld+json"][0]#/dateModified',
        excerpt: '2026-10-20T09:15:00Z',
        method: 'structured',
      },
    ],
  };
  const withUpstreamMod = buildConversionProvenanceFromResult(
    withEvidence,
    'https://events.example.org/meetup',
  );
  assert.equal(withUpstreamMod?.sources?.[0]?.upstream_modified_at, '2026-10-20T09:15:00Z');

  // Native OpenAjang documents return null (never emit method: "native").
  const nativeResult: Extract<ConversionResult, { outcome: 'ready' }> = {
    ...withoutEvidence,
    sources: [{ ...withoutEvidence.sources[0], platform: 'native' }],
    sourceRelationship: 'source-linked',
  };
  assert.equal(
    buildConversionProvenanceFromResult(nativeResult, 'https://events.example.org/meetup'),
    null,
  );

  // Merged requires >= 2 distinct normalized URLs.
  const collapsedMerged = buildConvertedProvenance({
    merged: true,
    sources: [
      { url: 'https://EVENTS.EXAMPLE.ORG:443/meetup#one', role: 'primary', format: 'html' },
      { url: 'https://events.example.org/meetup', role: 'supplemental', format: 'schema.org' },
    ],
  });
  assert.equal(collapsedMerged?.method, 'converted');
  assert.equal(collapsedMerged?.sources?.length, 1);

  const distinctMerged = buildConvertedProvenance({
    merged: true,
    sources: [
      { url: 'https://events.example.org/meetup', role: 'primary', format: 'html' },
      { url: 'https://calendar.example.net/meetup.ics', role: 'supplemental', format: 'icalendar' },
    ],
  });
  assert.equal(distinctMerged?.method, 'merged');
  assert.equal(distinctMerged?.sources?.length, 2);
});

test('bridge-hosted converted documents emit valid provenance, stay byte/ETag-stable across refreshes, and stay valid when extensions are stripped', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const calendar = fixture('luma-multi-event.html').replace(
    '"featured_items": [',
    '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
  );
  const offlineHtml = fixture('luma-realistic-offline.html').replace(
    /,\s*"updated_at"\s*:\s*"[^"]+"/,
    '',
  );
  const onlineHtml = fixture('luma-realistic-online.html');

  const fetchPage: DiscoverFetch = async (url) => {
    if (url === 'https://luma.com/citytech') {
      return { html: calendar, finalUrl: url, contentType: 'text/html; charset=utf-8' };
    }
    if (url === 'https://luma.com/citytech-intro') {
      return { html: offlineHtml, finalUrl: url, contentType: 'text/html; charset=utf-8' };
    }
    if (url === 'https://luma.com/citytech-advanced') {
      return { html: onlineHtml, finalUrl: url, contentType: 'text/html; charset=utf-8' };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  try {
    const first = await buildFeed('https://lu.ma/citytech', {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      fetchPage,
    });
    assert.equal(first.kind, 'feed');
    if (first.kind !== 'feed') return;

    const rows = store.getEventsForSource('luma', first.source.sourceId);
    assert.equal(rows.length, 2);

    const initialSnapshots = new Map<
      string,
      { json: string; etag: string; docUpdatedAt: string }
    >();

    for (const row of rows) {
      const hosted = eventJsonFor(store, 'luma', row.key);
      assert.equal(hosted.kind, 'found');
      if (hosted.kind !== 'found') return;
      initialSnapshots.set(row.key, {
        json: hosted.documentJson,
        etag: hosted.etag,
        docUpdatedAt: row.docUpdatedAt,
      });

      const doc = hosted.document;
      assert.deepEqual(doc.publisher, { name: SERVICE_AUTHOR });

      const extensions = doc.extensions as Record<string, unknown> | undefined;
      assert.ok(extensions && PROVENANCE_EXTENSION_KEY in extensions);
      const prov = extensions[PROVENANCE_EXTENSION_KEY] as Record<string, unknown>;
      assert.equal(validateProvenanceExtension(prov), true);
      assert.equal(prov.method, 'converted');
      assert.equal(prov.converted_by, BRIDGE_CONVERTED_BY);
      assert.equal(prov.note, BRIDGE_CONVERSION_NOTE);

      const sources = prov.sources as Array<Record<string, unknown>>;
      assert.equal(sources.length, 1);
      assert.equal(sources[0].role, 'primary');
      assert.equal(sources[0].format, 'html');

      if (row.identity.endsWith('evt-synthetic-online-02')) {
        // Fixture carries explicit upstream updated_at.
        assert.equal(sources[0].upstream_modified_at, '2026-10-25T14:00:00.000Z');
      } else {
        // Fixture has no upstream updated_at; must NOT copy retrievedAt fallback.
        assert.equal(sources[0].upstream_modified_at, undefined);
      }

      // Stored SQLite provenance records sourceRelationship without re-deriving.
      const storedProv = JSON.parse(row.provenanceJson ?? 'null') as Record<string, unknown>;
      assert.equal(storedProv.sourceRelationship, 'unverified');

      // Core fallback: stripping extensions leaves a valid, truthful OpenAjang document.
      const stripped = structuredClone(doc);
      delete stripped.extensions;
      const coreValidation = validateSafe(stripped);
      assert.equal(coreValidation.valid, true);
      assert.deepEqual(coreValidation.event?.publisher, { name: SERVICE_AUTHOR });
      const consumerValidation = validateForConsumer(doc);
      assert.equal(consumerValidation.valid, true);
    }

    // Re-resolve after TTL with no material changes -> byte-identical JSON, stable ETag & updated_at.
    clock.advance(EVENT_TTL_MS + 120_000);
    const second = await buildFeed('https://lu.ma/citytech', {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      fetchPage,
    });
    assert.equal(second.kind, 'feed');
    if (second.kind !== 'feed') return;
    assert.equal(second.etag, first.etag);
    assert.equal(second.xml, first.xml);

    for (const row of store.getEventsForSource('luma', first.source.sourceId)) {
      const before = initialSnapshots.get(row.key);
      const after = eventJsonFor(store, 'luma', row.key);
      assert.equal(after.kind, 'found');
      if (after.kind !== 'found') return;
      assert.ok(before);
      assert.equal(after.documentJson, before.json);
      assert.equal(after.etag, before.etag);
      assert.equal(row.docUpdatedAt, before.docUpdatedAt);
    }
  } finally {
    store.close();
  }
});

test('ICS bridge-hosted events emit icalendar provenance and only include upstream_modified_at when LAST-MODIFIED exists', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const icsBody = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'X-WR-CALNAME:Community Calendar',
    'BEGIN:VEVENT',
    'UID:evt-with-last-mod',
    'SUMMARY:Event With Last-Modified',
    'DTSTART:20261201T100000Z',
    'DTEND:20261201T120000Z',
    'LAST-MODIFIED:20261101T083000Z',
    'LOCATION:City Library, Davao City',
    'ORGANIZER;CN="Davao Builders":mailto:team@example.org',
    'URL:https://community.example.org/events/with-last-mod',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-without-last-mod',
    'SUMMARY:Event Without Last-Modified',
    'DTSTART:20261202T100000Z',
    'DTEND:20261202T120000Z',
    'LOCATION:City Library, Davao City',
    'ORGANIZER;CN="Davao Builders":mailto:team@example.org',
    'URL:https://community.example.org/events/without-last-mod',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  try {
    const built = await buildFeed('https://community.example.org/events.ics', {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      fetchPage: async (url) => ({
        html: icsBody,
        finalUrl: url,
        contentType: 'text/calendar; charset=utf-8',
      }),
    });
    assert.equal(built.kind, 'feed');
    if (built.kind !== 'feed') return;
    assert.equal(built.entries.length, 2);

    const withMod = built.entries.find((e) => e.title === 'Event With Last-Modified');
    const withoutMod = built.entries.find((e) => e.title === 'Event Without Last-Modified');
    assert.ok(withMod && withoutMod);

    const provWithMod = (withMod.document.extensions as Record<string, unknown>)[
      PROVENANCE_EXTENSION_KEY
    ] as {
      method: string;
      sources: Array<{
        url: string;
        role?: string;
        format?: string;
        upstream_modified_at?: string;
      }>;
    };
    assert.equal(validateProvenanceExtension(provWithMod), true);
    assert.equal(provWithMod.method, 'converted');
    assert.equal(provWithMod.sources[0]?.url, 'https://community.example.org/events.ics');
    assert.equal(provWithMod.sources[0]?.format, 'icalendar');
    assert.equal(provWithMod.sources[0]?.upstream_modified_at, '2026-11-01T08:30:00Z');

    const provWithoutMod = (withoutMod.document.extensions as Record<string, unknown>)[
      PROVENANCE_EXTENSION_KEY
    ] as {
      method: string;
      sources: Array<{
        url: string;
        role?: string;
        format?: string;
        upstream_modified_at?: string;
      }>;
    };
    assert.equal(validateProvenanceExtension(provWithoutMod), true);
    assert.equal(provWithoutMod.sources[0]?.upstream_modified_at, undefined);
  } finally {
    store.close();
  }
});

test('EventReconciler preserves existing non-provenance extensions and always enforces lintas publisher', () => {
  const store = new BridgeStore(':memory:');
  try {
    const source = {
      platform: 'website' as const,
      sourceId: 'example-12345678',
      sourceUrl: 'https://events.example.org/',
      redirectPolicy: 'any' as const,
    };
    store.ensureSource(source, START);
    const reconciler = new EventReconciler({
      store,
      source,
      baseUrl: BASE,
      nowDate: new Date(START),
      nowIso: START,
    });

    const transition = reconciler.observe({
      document: {
        openajang: '0.1',
        type: 'event',
        id: 'https://events.example.org/e/1',
        url: 'https://events.example.org/e/1',
        title: 'Example Event',
        starts_at: '2026-12-01T10:00:00Z',
        status: 'scheduled',
        organizer: { name: 'Example Org' },
        publisher: { name: 'Upstream Publisher' },
        location: { type: 'physical', physical: { name: 'Room A' } },
        extensions: { 'org.example:custom-v1': { flag: true } },
      },
      provenance: {
        suppliedUrl: 'https://events.example.org/e/1',
        finalUrl: 'https://events.example.org/e/1',
        documentUrl: null,
        sourceHost: 'events.example.org',
        retrievedAt: START,
        platform: 'website',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: false,
        sourceRelationship: 'unverified',
        relationshipWarnings: [],
      },
      provenanceExtension: buildConvertedProvenance({
        sources: [{ url: 'https://events.example.org/e/1', role: 'primary', format: 'schema.org' }],
      }),
      seenInListing: true,
      label: 'https://events.example.org/e/1',
    });

    assert.equal(transition.kind, 'created');
    const row = store.getEventByIdentity(
      'website',
      source.sourceId,
      'https://events.example.org/e/1',
    );
    assert.ok(row);
    const doc = JSON.parse(row.documentJson) as Record<string, unknown>;
    assert.deepEqual(doc.publisher, { name: SERVICE_AUTHOR });
    const exts = doc.extensions as Record<string, unknown>;
    assert.deepEqual(exts['org.example:custom-v1'], { flag: true });
    assert.equal(validateProvenanceExtension(exts[PROVENANCE_EXTENSION_KEY]), true);
  } finally {
    store.close();
  }
});
