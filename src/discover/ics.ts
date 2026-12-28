import { OPENAJANG_VERSION, SCHEMA_ID, validateSafe } from '@openajang/core';
import { MAX_ICS_BYTES, parseCalendarFeed } from './ical.js';
import { isCalendarFeedUrl } from '../resolver/providers/ics/parser.js';
import { icsEventId, SERVICE_AUTHOR } from '../identity.js';
import { canonicalDocumentHash, nonEmptyString } from '../util.js';
import { makeSourceRef } from './source.js';
import type {
  DiscoverContext,
  Discoverer,
  DiscoverResult,
  DiscoveredDocumentItem,
} from './types.js';

const MAX_WARNINGS = 25;

function fallbackTitle(sourceUrl: string): string {
  try {
    const url = new URL(sourceUrl);
    const file = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '');
    if (file) return file.replace(/\.ics$/i, '');
    return `${url.hostname.replace(/^www\./, '')} calendar`;
  } catch {
    return 'Calendar';
  }
}

export const icsDiscoverer: Discoverer = {
  platform: 'ics',

  match(url: URL) {
    if (!isCalendarFeedUrl(url)) return null;
    const canonical = new URL(url.toString());
    canonical.hash = '';
    return makeSourceRef('ics', canonical.toString(), 'any');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const page = await context.fetchPage(context.source.sourceUrl, { maxBytes: MAX_ICS_BYTES });
    const sourceUrl = context.source.sourceUrl;
    const calendar = parseCalendarFeed(page.html, sourceUrl, { contentType: page.contentType });
    const now = context.now().toISOString();
    const title = calendar.title ?? fallbackTitle(sourceUrl);
    const items: DiscoveredDocumentItem[] = [];
    const warnings: string[] = [];
    const seenIds = new Set<string>();

    for (const event of calendar.events) {
      const { extraction, uid: rawUid } = event;
      const blocking = extraction.issues.find((issue) => issue.severity === 'blocking');
      if (blocking) {
        warnings.push(`Skipped a calendar entry: ${blocking.message}`);
        continue;
      }

      const candidate = extraction.candidate;
      const identity = icsEventId(sourceUrl, rawUid);
      if (seenIds.has(identity)) {
        warnings.push(`Skipped a duplicate calendar entry with UID "${rawUid}".`);
        continue;
      }
      seenIds.add(identity);

      const hasUpstreamUpdatedAt = extraction.evidence.some((e) => e.path === '/updated_at');
      const upstreamModifiedAt =
        hasUpstreamUpdatedAt && typeof candidate.updated_at === 'string'
          ? candidate.updated_at
          : undefined;

      const document: Record<string, unknown> = {
        $schema: SCHEMA_ID,
        openajang: OPENAJANG_VERSION,
        type: 'event',
        status: 'scheduled',
        ...candidate,
        publisher: { name: SERVICE_AUTHOR },
        id: identity,
        updated_at: now,
      };

      const validation = validateSafe(document);
      if (!validation.valid || !validation.event) {
        const detail = validation.errors
          .slice(0, 3)
          .map((error) => error.message)
          .join('; ');
        warnings.push(
          `Skipped calendar entry "${nonEmptyString(candidate.title) ?? rawUid}": ${detail || 'it does not form a valid OpenAjang event'}`,
        );
        continue;
      }

      const validDocument = validation.event as unknown as Record<string, unknown>;
      items.push({
        kind: 'document',
        identity,
        fingerprint: canonicalDocumentHash(validDocument),
        document: validDocument,
        ...(upstreamModifiedAt ? { upstreamModifiedAt } : {}),
      });
    }

    if (warnings.length > MAX_WARNINGS) {
      const extra = warnings.length - MAX_WARNINGS;
      warnings.splice(
        MAX_WARNINGS,
        warnings.length,
        `...and ${extra} more calendar entries were skipped.`,
      );
    }

    return {
      kind: 'events',
      title,
      htmlUrl: null,
      items,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};
