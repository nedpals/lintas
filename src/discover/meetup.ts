import { BridgeError } from '../errors.js';
import {
  isMeetupHostname,
  MEETUP_RESERVED_PATHS,
  parseMeetupEventId,
  parseMeetupEventPath,
  parseMeetupEventUrl,
  parseMeetupGroupPath,
  parseMeetupGroupUrl,
  stripMeetupLocalePrefix,
} from '../resolver/providers/meetup/url.js';
import { fingerprint, isRecord, nonEmptyString } from '../util.js';
import { MAX_ICS_BYTES, parseCalendarFeed } from './ical.js';
import { readNextData } from './next-data.js';
import { makeSourceRef } from './source.js';
import type { DiscoverContext, Discoverer, DiscoverResult, DiscoveredUrlItem } from './types.js';

interface MergedEventEntry {
  eventUrl: string;
  icalFp: string | null;
  htmlFp: string | null;
}

function slugFromGroupUrl(sourceUrl: string): string | null {
  try {
    return parseMeetupGroupPath(new URL(sourceUrl).pathname);
  } catch {
    return null;
  }
}

function fallbackTitleFromUrl(sourceUrl: string): string {
  return slugFromGroupUrl(sourceUrl) ?? 'Meetup group';
}

function findMatchingGroupNode(
  apolloState: Record<string, unknown>,
  targetSlug: string | null,
  allowedSlugs: ReadonlySet<string>,
): { ref: string; name: string | null } | null {
  let fallback: { ref: string; name: string | null } | null = null;
  for (const [key, value] of Object.entries(apolloState)) {
    if (!key.startsWith('Group:') || !isRecord(value)) continue;
    const urlname = nonEmptyString(value.urlname)?.toLowerCase();
    if (!urlname || !allowedSlugs.has(urlname)) continue;
    const entry = { ref: key, name: nonEmptyString(value.name) ?? null };
    if (targetSlug && urlname === targetSlug) {
      return entry;
    }
    if (!fallback) {
      fallback = entry;
    }
  }
  return fallback;
}

function belongsToGroup(
  eventNode: Record<string, unknown>,
  eventGroupSlug: string,
  apolloState: Record<string, unknown>,
  targetGroupRef: string | null,
  allowedSlugs: ReadonlySet<string>,
): boolean {
  if (!allowedSlugs.has(eventGroupSlug)) return false;

  if (isRecord(eventNode.group)) {
    const groupRef = nonEmptyString(eventNode.group.__ref);
    if (groupRef) {
      if (targetGroupRef) {
        return groupRef === targetGroupRef;
      }
      const referenced = apolloState[groupRef];
      const refUrlname = isRecord(referenced)
        ? nonEmptyString(referenced.urlname)?.toLowerCase()
        : undefined;
      if (refUrlname) {
        return allowedSlugs.has(refUrlname);
      }
      return true;
    }

    const inlineUrlname = nonEmptyString(eventNode.group.urlname)?.toLowerCase();
    if (inlineUrlname) {
      return allowedSlugs.has(inlineUrlname);
    }
  }

  return true;
}

export const meetupDiscoverer: Discoverer = {
  platform: 'meetup',

  match(url: URL) {
    if (!isMeetupHostname(url.hostname)) return null;
    const pathname = stripMeetupLocalePrefix(url.pathname);
    const firstSegment = pathname.split('/').filter(Boolean)[0] ?? '';
    if (!firstSegment || MEETUP_RESERVED_PATHS.has(`/${firstSegment.toLowerCase()}`)) {
      return null;
    }

    if (parseMeetupEventPath(pathname)) {
      throw new BridgeError(
        'ERR_NOT_A_LISTING',
        'This Meetup URL is an event page, not a group. Paste the Meetup group URL instead.',
        422,
      );
    }

    const slug = parseMeetupGroupPath(pathname);
    if (!slug) return null;
    return makeSourceRef('meetup', `https://www.meetup.com/${slug}`, 'same-platform');
  },

  async discover(context: DiscoverContext): Promise<DiscoverResult> {
    const icalUrl = `${context.source.sourceUrl}/events/ical/`;
    const icalPage = await context.fetchPage(icalUrl, { maxBytes: MAX_ICS_BYTES });
    const parsed = parseCalendarFeed(icalPage.html, icalUrl, {
      contentType: icalPage.contentType,
    });

    let title = parsed.title;
    const originalGroup = parseMeetupGroupUrl(parsed.originalUrl, { requireIcalSuffix: true });
    const htmlUrl = originalGroup?.url ?? context.source.sourceUrl;
    const warnings: string[] = [];
    const merged = new Map<string, MergedEventEntry>();

    for (const event of parsed.events) {
      const canonical = parseMeetupEventUrl(event.eventUrl);
      if (!canonical) continue;
      if (!merged.has(canonical.id)) {
        merged.set(canonical.id, {
          eventUrl: canonical.url,
          icalFp: event.fingerprint,
          htmlFp: null,
        });
      }
    }

    try {
      const eventsPageUrl = `${htmlUrl}/events/`;
      const htmlPage = await context.fetchPage(eventsPageUrl);
      const nextData = readNextData(htmlPage.html);
      const pageProps =
        nextData && isRecord(nextData.props) && isRecord(nextData.props.pageProps)
          ? nextData.props.pageProps
          : null;
      const apolloState =
        pageProps && isRecord(pageProps.__APOLLO_STATE__) ? pageProps.__APOLLO_STATE__ : null;

      if (apolloState) {
        const targetSlug = originalGroup?.slug ?? slugFromGroupUrl(htmlUrl);
        const sourceSlug = slugFromGroupUrl(context.source.sourceUrl);
        const allowedSlugs = new Set<string>();
        if (targetSlug) allowedSlugs.add(targetSlug);
        if (sourceSlug) allowedSlugs.add(sourceSlug);

        const matchedGroup = findMatchingGroupNode(apolloState, targetSlug, allowedSlugs);
        if (matchedGroup && !title) {
          title = matchedGroup.name;
        }

        for (const [key, value] of Object.entries(apolloState)) {
          if (!key.startsWith('Event:') || !isRecord(value)) continue;
          const canonical = parseMeetupEventUrl(value.eventUrl);
          if (!canonical) continue;
          if (
            !belongsToGroup(
              value,
              canonical.group,
              apolloState,
              matchedGroup?.ref ?? null,
              allowedSlugs,
            )
          ) {
            continue;
          }

          const rawId =
            typeof value.id === 'string' || typeof value.id === 'number'
              ? String(value.id).trim()
              : null;
          const id = (rawId && parseMeetupEventId(rawId)) || canonical.id;

          const htmlFp = fingerprint({
            id,
            title: value.title ?? null,
            dateTime: value.dateTime ?? null,
            endTime: value.endTime ?? null,
            status: value.status ?? null,
            eventType: value.eventType ?? null,
          });

          const existing = merged.get(id);
          if (existing) {
            existing.htmlFp = htmlFp;
          } else {
            merged.set(id, {
              eventUrl: canonical.url,
              icalFp: null,
              htmlFp,
            });
          }
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'request failed';
      warnings.push(`Could not read Meetup events page for additional events: ${reason}`);
    }

    const items: DiscoveredUrlItem[] = [];
    for (const entry of merged.values()) {
      const itemFingerprint =
        entry.icalFp && entry.htmlFp
          ? fingerprint({ ical: entry.icalFp, html: entry.htmlFp })
          : (entry.icalFp ?? entry.htmlFp ?? '');
      items.push({
        kind: 'url',
        url: entry.eventUrl,
        fingerprint: itemFingerprint,
      });
    }

    return {
      kind: 'events',
      title: title ?? fallbackTitleFromUrl(htmlUrl),
      htmlUrl,
      items,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};
