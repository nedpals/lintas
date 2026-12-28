/**
 * Portions of JSON extraction logic derived from facebook-event-scraper
 * (https://github.com/francescov1/facebook-event-scraper, MIT License)
 *
 * Copyright (c) Francesco Virga (@francescov1)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { Extraction, Candidate, Issue, FieldEvidence } from '../../types.js';
import { parseSchemaOrg } from '../../schema-org.js';

export interface JsonSearchResult {
  startIndex: number;
  endIndex: number;
  jsonData: any;
  rawSlice?: string;
}

/**
 * Find a matching descendant within the recursion limit.
 */
function findMatchingDescendant(obj: any, isDesired: (val: any) => boolean, depth = 0): any {
  if (depth > 12 || !obj || typeof obj !== 'object') return null;
  if (isDesired(obj)) return obj;
  for (const k of Object.keys(obj)) {
    const val = obj[k];
    if (val && typeof val === 'object') {
      const found = findMatchingDescendant(val, isDesired, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Find the JSON value under `"key":` in inline scripts.
 * Allow whitespace around the colon and match balanced braces or brackets.
 * If the outer value fails the predicate, check its descendants and later matches.
 */
export function findJsonInString(
  dataString: string,
  key: string,
  isDesiredValue?: (value: any) => boolean,
): JsonSearchResult {
  let startPosition = 0;
  let firstNull: JsonSearchResult | null = null;

  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRegex = new RegExp(`"${escapedKey}"\\s*:`, 'g');

  while (true) {
    keyRegex.lastIndex = startPosition;
    const match = keyRegex.exec(dataString);
    if (!match) {
      return firstNull ?? { startIndex: -1, endIndex: -1, jsonData: null };
    }

    const colonIndex = keyRegex.lastIndex - 1;
    let idx = keyRegex.lastIndex;
    while (idx < dataString.length && /\s/.test(dataString[idx])) {
      idx++;
    }

    const startIndex = idx;

    if (dataString.slice(startIndex, startIndex + 4) === 'null') {
      const nullResult: JsonSearchResult = {
        startIndex,
        endIndex: startIndex + 3,
        jsonData: null,
        rawSlice: 'null',
      };
      if (!isDesiredValue || isDesiredValue(null)) {
        return nullResult;
      }
      firstNull ??= nullResult;
      startPosition = colonIndex + 1;
      continue;
    }

    const startCharacter = dataString[startIndex];
    if (startCharacter !== '{' && startCharacter !== '[') {
      startPosition = colonIndex + 1;
      continue;
    }

    const endCharacter = startCharacter === '{' ? '}' : ']';
    let nestedLevel = 0;
    let isIndexInString = false;

    while (idx < dataString.length - 1) {
      idx++;
      const ch = dataString[idx];

      if (ch === '"') {
        let backslashes = 0;
        let p = idx - 1;
        while (p >= startIndex && dataString[p] === '\\') {
          backslashes++;
          p--;
        }
        if (backslashes % 2 === 0) {
          isIndexInString = !isIndexInString;
        }
      } else if (!isIndexInString) {
        if (ch === startCharacter) {
          nestedLevel++;
        } else if (ch === endCharacter) {
          if (nestedLevel === 0) {
            break;
          }
          nestedLevel--;
        }
      }
    }

    const jsonDataString = dataString.slice(startIndex, idx + 1);
    try {
      const jsonData = JSON.parse(jsonDataString);
      if (!isDesiredValue || isDesiredValue(jsonData)) {
        return { startIndex, endIndex: idx, jsonData, rawSlice: jsonDataString };
      }
      // The matching value may sit inside a wrapper.
      const descendant = findMatchingDescendant(jsonData, isDesiredValue);
      if (descendant) {
        return { startIndex, endIndex: idx, jsonData: descendant, rawSlice: jsonDataString };
      }
    } catch {
      // Continue search on JSON parse failure
    }

    // Advance just past the colon so we scan nested occurrences of key
    startPosition = colonIndex + 1;
  }
}

/**
 * Read numeric IDs from `/events/<id>[/<occurrence>]` or
 * `?event_time_id=<occurrence>`. Ignore suffixes such as `/photos/<id>`.
 */
export function extractEventIdsFromUrl(inputUrl: string): {
  primaryId: string | null;
  occurrenceId: string | null;
} {
  try {
    const parsed = new URL(inputUrl);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com'].includes(
        parsed.hostname,
      )
    )
      return { primaryId: null, occurrenceId: null };
    const queryTimeId = parsed.searchParams.get('event_time_id');
    const queryOccurrence = queryTimeId && /^\d+$/.test(queryTimeId) ? queryTimeId : null;

    const segments = parsed.pathname
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    const eventsIdx = segments.indexOf('events');
    if (eventsIdx === -1) {
      return { primaryId: null, occurrenceId: queryOccurrence };
    }

    const afterEvents = segments.slice(eventsIdx + 1);
    if (afterEvents.length === 0) {
      return { primaryId: null, occurrenceId: queryOccurrence };
    }

    let primaryId: string | null = null;
    let occurrenceId: string | null = queryOccurrence;

    const firstNumIdx = afterEvents.findIndex((s) => /^\d+$/.test(s));
    if (firstNumIdx !== -1) {
      primaryId = afterEvents[firstNumIdx];
      // Only the immediate next segment, if purely numeric, is the occurrence ID.
      if (firstNumIdx + 1 < afterEvents.length && /^\d+$/.test(afterEvents[firstNumIdx + 1])) {
        occurrenceId = afterEvents[firstNumIdx + 1];
      }
    }

    return { primaryId, occurrenceId };
  } catch {
    return { primaryId: null, occurrenceId: null };
  }
}

const FACEBOOK_ALIAS_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'mbasic.facebook.com',
  'touch.facebook.com',
]);

/**
 * Rewrite an http(s) Facebook page URL to the canonical www host. Other hosts,
 * including fbcdn image hosts, and unparsable values pass through unchanged.
 */
export function canonicalizeFacebookUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !FACEBOOK_ALIAS_HOSTS.has(parsed.hostname)
    ) {
      return value;
    }
    parsed.protocol = 'https:';
    parsed.hostname = 'www.facebook.com';
    return parsed.href;
  } catch {
    return value;
  }
}

/**
 * Check the time zone against the runtime IANA database.
 */
export function isValidIanaTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.trim().length === 0 || /^[+-]/.test(tz)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a time zone or numeric offset to minutes at the given instant.
 */
export function parseOffsetMinutes(tzString: string | null | undefined, date: Date): number | null {
  if (!tzString || typeof tzString !== 'string') return null;

  const trimmed = tzString.trim();

  // Offset forms: UTC+8, UTC+08, UTC+08:00, GMT+8, +08:00, UTC-5
  const offsetMatch = trimmed.match(/^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (offsetMatch) {
    const sign = offsetMatch[1] === '-' ? -1 : 1;
    const hours = parseInt(offsetMatch[2], 10);
    const minutes = offsetMatch[3] ? parseInt(offsetMatch[3], 10) : 0;
    return sign * (hours * 60 + minutes);
  }

  if (isValidIanaTimeZone(trimmed)) {
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: trimmed,
        timeZoneName: 'longOffset',
        year: 'numeric',
      });
      const parts = formatter.formatToParts(date);
      const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value;
      if (!tzPart || tzPart === 'GMT') return 0;
      const match = tzPart.match(/GMT([+-])(\d{1,2}):?(\d{2})?/);
      if (match) {
        const sign = match[1] === '-' ? -1 : 1;
        const hours = parseInt(match[2], 10);
        const minutes = match[3] ? parseInt(match[3], 10) : 0;
        return sign * (hours * 60 + minutes);
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Format epoch seconds as an RFC 3339 timestamp with the supplied offset.
 */
export function formatTimestampWithOffset(
  timestampSeconds: number,
  offsetMinutes: number | null,
): string {
  const d = new Date(timestampSeconds * 1000);
  if (offsetMinutes === null) {
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  const localDate = new Date(d.getTime() + offsetMinutes * 60000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const YYYY = localDate.getUTCFullYear();
  const MM = pad(localDate.getUTCMonth() + 1);
  const DD = pad(localDate.getUTCDate());
  const hh = pad(localDate.getUTCHours());
  const mm = pad(localDate.getUTCMinutes());
  const ss = pad(localDate.getUTCSeconds());

  if (offsetMinutes === 0) {
    return `${YYYY}-${MM}-${DD}T${hh}:${mm}:${ss}Z`;
  }

  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(absOffset / 60));
  const offM = pad(absOffset % 60);
  return `${YYYY}-${MM}-${DD}T${hh}:${mm}:${ss}${sign}${offH}:${offM}`;
}

/**
 * Parse boolean values and strings so `"false"` stays false.
 */
export function parseBoolean(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  return null;
}

/**
 * Detect Facebook login walls, checkpoints, and unavailable content.
 */
export function isFacebookBlockedOrMissing(html: string): {
  blocked: boolean;
  missing: boolean;
  reason?: string;
} {
  if (
    html.includes('id="login_form"') ||
    html.includes('name="login"') ||
    html.includes('/checkpoint/') ||
    html.includes('action="/login/') ||
    /<title>\s*(?:Log in to Facebook|Facebook - Log In or Sign Up|Log Into Facebook)\s*<\/title>/i.test(
      html,
    ) ||
    html.includes('You must log in to continue')
  ) {
    return {
      blocked: true,
      missing: false,
      reason: 'Facebook authentication login wall or checkpoint encountered',
    };
  }

  if (
    html.includes("This content isn't available right now") ||
    html.includes("This page isn't available") ||
    /<title>\s*Page Not Found\s*<\/title>/i.test(html)
  ) {
    return {
      blocked: false,
      missing: true,
      reason: 'Facebook event content is not available or has been deleted',
    };
  }

  return { blocked: false, missing: false };
}

/**
 * Parse schema.org Event JSON-LD when inline event data is missing, using the shared parser.
 */
function parseJsonLdFallback(
  html: string,
  url: string,
  targetId: string | null,
): Extraction | null {
  const { primaryId, occurrenceId } = extractEventIdsFromUrl(url);
  const effectiveTargetId = targetId || occurrenceId || primaryId;

  let canonicalUrl: string;
  if (occurrenceId) {
    canonicalUrl = primaryId
      ? `https://www.facebook.com/events/${primaryId}/${occurrenceId}/`
      : `https://www.facebook.com/events/${occurrenceId}/`;
  } else if (effectiveTargetId) {
    canonicalUrl = `https://www.facebook.com/events/${effectiveTargetId}/`;
  } else {
    canonicalUrl = url;
  }
  const candidateId = effectiveTargetId
    ? `https://www.facebook.com/events/${effectiveTargetId}/`
    : canonicalUrl;

  return parseSchemaOrg(html, url, {
    targetUrl: url,
    overrideIdentity: {
      url: canonicalUrl,
      id: candidateId,
    },
    selectEvent: (events) => {
      if (events.length === 0) return null;
      const claimedIds = (node: Record<string, unknown>): string[] =>
        [node.url, node['@id']].flatMap((claim) => {
          if (typeof claim !== 'string') return [];
          try {
            const ids = extractEventIdsFromUrl(new URL(claim, url).href);
            const id = ids.occurrenceId ?? ids.primaryId;
            return id ? [id] : [];
          } catch {
            return [];
          }
        });
      if (events.length === 1) {
        const single = events[0];
        if (effectiveTargetId && claimedIds(single.node).some((id) => id !== effectiveTargetId)) {
          return null;
        }
        return { selected: single, eventCount: 1 };
      }
      if (effectiveTargetId) {
        const matched = events.filter((event) => {
          const ids = claimedIds(event.node);
          return ids.length > 0 && ids.every((id) => id === effectiveTargetId);
        });
        if (matched.length === 1) {
          return { selected: matched[0], eventCount: 1 };
        }
        return {
          eventCount: events.length,
          issues: [
            {
              code: 'multiple_events',
              path: '',
              message: `Multiple JSON-LD events found (${events.length}) without a single matching target ID`,
              severity: 'warning',
            },
          ],
        };
      }
      return {
        eventCount: events.length,
        issues: [
          {
            code: 'multiple_events',
            path: '',
            message: `Multiple JSON-LD events found (${events.length})`,
            severity: 'warning',
          },
        ],
      };
    },
  });
}

/**
 * Find embedded event IDs outside the target series.
 */
function findUnrelatedEventIds(html: string, relatedIds: Set<string>): string[] {
  const unrelated: string[] = [];
  let pos = 0;
  const keyRegex = /"event"\s*:\s*\{/g;

  while (true) {
    keyRegex.lastIndex = pos;
    const match = keyRegex.exec(html);
    if (!match) break;

    const res = findJsonInString(html.slice(match.index), 'event');
    if (res.jsonData && typeof res.jsonData === 'object') {
      const ev = res.jsonData;
      if (
        ev.id != null &&
        (typeof ev.id === 'string' || typeof ev.id === 'number') &&
        (ev.name || ev.start_timestamp != null || ev.day_time_sentence)
      ) {
        const idStr = String(ev.id);
        if (!relatedIds.has(idStr) && !unrelated.includes(idStr)) {
          unrelated.push(idStr);
        }
      }
    }
    pos = match.index + match[0].length;
  }

  return unrelated;
}

/**
 * Parse public Facebook event HTML from inline JSON or schema.org JSON-LD.
 * This function is synchronous and makes no network requests.
 */
function parseFacebookPage(html: string, url: string): Extraction {
  const issues: Issue[] = [];
  const evidence: FieldEvidence[] = [];

  const check = isFacebookBlockedOrMissing(html);
  if (check.blocked) {
    return {
      candidate: { url },
      issues: [
        {
          code: 'facebook_blocked',
          path: '',
          message: check.reason || 'Facebook page blocked by login wall or security checkpoint',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 0,
    };
  }
  if (check.missing) {
    return {
      candidate: { url },
      issues: [
        {
          code: 'event_not_found',
          path: '',
          message: check.reason || 'Facebook event content is not available or does not exist',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 0,
    };
  }

  const { primaryId, occurrenceId } = extractEventIdsFromUrl(url);
  const targetId = occurrenceId || primaryId;

  // An occurrence may be its own object or appear in its parent's sibling list.
  // A parent request must match the parent object itself.
  let eventResult = targetId
    ? findJsonInString(html, 'event', (c) => {
        if (!c || typeof c !== 'object') return false;
        const hasEventFacts = Boolean(c.day_time_sentence || c.start_timestamp != null || c.name);
        if (!hasEventFacts) return false;

        if (occurrenceId) {
          if (String(c.id) === occurrenceId) return true;
          if (
            primaryId &&
            String(c.id) === primaryId &&
            Array.isArray(c.comet_neighboring_siblings) &&
            c.comet_neighboring_siblings.some((s: any) => String(s?.id) === occurrenceId)
          ) {
            return true;
          }
          return false;
        }

        // A sibling's parent ID does not identify the requested event.
        return String(c.id) === primaryId;
      })
    : findJsonInString(
        html,
        'event',
        (c) =>
          c &&
          typeof c === 'object' &&
          Boolean(c.day_time_sentence || c.start_timestamp != null || c.name),
      );

  const basicData = eventResult.jsonData;

  if (!basicData) {
    const jsonLdExtraction = parseJsonLdFallback(html, url, targetId);
    if (jsonLdExtraction) {
      return jsonLdExtraction;
    }

    return {
      candidate: { url },
      issues: [
        {
          code: 'event_not_found',
          path: '',
          message: targetId
            ? `Facebook event '${targetId}' was not found in the HTML payload`
            : 'No Facebook event data found in HTML payload',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 0,
    };
  }

  const siblingEvents: any[] = Array.isArray(basicData.comet_neighboring_siblings)
    ? basicData.comet_neighboring_siblings
    : [];
  const parentEvent = basicData.parent_if_exists_or_self;
  const parentId =
    parentEvent?.id && String(parentEvent.id) !== String(basicData.id)
      ? String(parentEvent.id)
      : primaryId && primaryId !== String(basicData.id)
        ? primaryId
        : null;

  const selectedSibling =
    occurrenceId && siblingEvents.length > 0
      ? siblingEvents.find((s) => String(s?.id) === occurrenceId)
      : null;

  const relatedIds = new Set<string>();
  if (primaryId) relatedIds.add(primaryId);
  if (occurrenceId) relatedIds.add(occurrenceId);
  if (basicData.id != null) relatedIds.add(String(basicData.id));
  if (parentId) relatedIds.add(parentId);
  for (const s of siblingEvents) {
    if (s?.id != null) relatedIds.add(String(s.id));
  }

  const unrelatedEventIds = findUnrelatedEventIds(html, relatedIds);
  const unrelatedEventsCoexist = unrelatedEventIds.length > 0;

  // Canonical URL and stable ID come from the target Facebook ID, never from a source URL.
  let canonicalUrl: string;
  if (occurrenceId) {
    canonicalUrl = primaryId
      ? `https://www.facebook.com/events/${primaryId}/${occurrenceId}/`
      : `https://www.facebook.com/events/${occurrenceId}/`;
  } else if (targetId) {
    canonicalUrl = `https://www.facebook.com/events/${targetId}/`;
  } else {
    canonicalUrl = url;
  }

  const candidate: Candidate = {
    url: canonicalUrl,
    id: targetId ? `https://www.facebook.com/events/${targetId}/` : canonicalUrl,
  };

  const eventTitle =
    (selectedSibling && typeof selectedSibling.name === 'string' && selectedSibling.name) ||
    (typeof basicData.name === 'string' && basicData.name);

  if (eventTitle) {
    candidate.title = eventTitle;
    evidence.push({
      path: '/title',
      sourceIndex: 0,
      locator: selectedSibling?.name
        ? 'json:event.comet_neighboring_siblings.name'
        : 'json:event.name',
      excerpt: eventTitle,
      method: 'structured',
    });
  } else {
    issues.push({
      code: 'missing_title',
      path: '/title',
      message: 'Event title is missing',
      severity: 'blocking',
    });
  }

  // Record status only when is_canceled parses to a boolean. An absent flag is not evidence.
  const canceledParsed = parseBoolean(selectedSibling?.is_canceled ?? basicData.is_canceled);
  if (canceledParsed !== null) {
    candidate.status = canceledParsed ? 'cancelled' : 'scheduled';
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'json:event.is_canceled',
      excerpt: String(basicData.is_canceled),
      method: 'structured',
    });
  }

  const targetStartTimestamp: number | undefined =
    selectedSibling && typeof selectedSibling.start_timestamp === 'number'
      ? selectedSibling.start_timestamp
      : typeof basicData.start_timestamp === 'number'
        ? basicData.start_timestamp
        : undefined;

  // Time fragments must match the event's start timestamp.
  let timeData: any = null;
  if (typeof basicData.tz_display_name === 'string' && basicData.tz_display_name) {
    timeData = basicData;
  } else {
    if (targetStartTimestamp != null) {
      const targetDataResult = findJsonInString(
        html,
        'data',
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.tz_display_name === 'string' &&
          Boolean(c.tz_display_name) &&
          c.start_timestamp === targetStartTimestamp,
      );
      if (targetDataResult.jsonData) {
        timeData = targetDataResult.jsonData;
      }
    }

    // A sibling without its own time block can use the series time zone.
    if (!timeData && basicData.start_timestamp != null) {
      const seriesDataResult = findJsonInString(
        html,
        'data',
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.tz_display_name === 'string' &&
          Boolean(c.tz_display_name) &&
          c.start_timestamp === basicData.start_timestamp,
      );
      if (seriesDataResult.jsonData) {
        // Inherit the series time zone; keep the sibling's end time separate.
        timeData = {
          tz_display_name: seriesDataResult.jsonData.tz_display_name,
          ...(selectedSibling ? {} : { end_timestamp: seriesDataResult.jsonData.end_timestamp }),
        };
      }
    }

    // With no start time, a time-zone fragment is used only when no unrelated events coexist.
    if (!timeData && targetStartTimestamp == null && !unrelatedEventsCoexist) {
      const fallbackResult = findJsonInString(
        html,
        'data',
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.tz_display_name === 'string' &&
          Boolean(c.tz_display_name),
      );
      if (fallbackResult.jsonData) {
        timeData = fallbackResult.jsonData;
      }
    }
  }

  const tzDisplayName: string | undefined =
    typeof timeData?.tz_display_name === 'string' ? timeData.tz_display_name : undefined;

  const targetEndTimestamp: number | null = selectedSibling
    ? typeof selectedSibling.end_timestamp === 'number' && selectedSibling.end_timestamp > 0
      ? selectedSibling.end_timestamp
      : null
    : typeof timeData?.end_timestamp === 'number' && timeData.end_timestamp > 0
      ? timeData.end_timestamp
      : !selectedSibling &&
          typeof basicData.end_timestamp === 'number' &&
          basicData.end_timestamp > 0
        ? basicData.end_timestamp
        : null;

  if (tzDisplayName) {
    if (isValidIanaTimeZone(tzDisplayName)) {
      candidate.time_zone = tzDisplayName;
      evidence.push({
        path: '/time_zone',
        sourceIndex: 0,
        locator: 'json:data.tz_display_name',
        excerpt: tzDisplayName,
        method: 'structured',
      });
    } else {
      issues.push({
        code: 'ambiguous_timezone',
        path: '/time_zone',
        message: `Timezone '${tzDisplayName}' is an offset or abbreviation, not an IANA civil timezone`,
        severity: 'warning',
      });
    }
  } else {
    // Epoch timestamps still identify an instant without a civil time zone, so this warning does not block export.
    issues.push({
      code: 'missing_timezone',
      path: '/time_zone',
      message: 'Event timezone is missing; timestamps epoch are absolute',
      severity: 'warning',
    });
  }

  // Derive start and end offsets separately to preserve accuracy across DST changes
  if (targetStartTimestamp != null) {
    const startOffsetMinutes = tzDisplayName
      ? parseOffsetMinutes(tzDisplayName, new Date(targetStartTimestamp * 1000))
      : null;
    candidate.starts_at = formatTimestampWithOffset(targetStartTimestamp, startOffsetMinutes);
    evidence.push({
      path: '/starts_at',
      sourceIndex: 0,
      locator: selectedSibling?.start_timestamp
        ? 'json:event.comet_neighboring_siblings.start_timestamp'
        : 'json:event.start_timestamp',
      excerpt: String(targetStartTimestamp),
      method: 'structured',
    });
  } else {
    issues.push({
      code: 'missing_starts_at',
      path: '/starts_at',
      message: 'Event start timestamp is missing',
      severity: 'blocking',
    });
  }

  if (targetEndTimestamp != null) {
    const endOffsetMinutes = tzDisplayName
      ? parseOffsetMinutes(tzDisplayName, new Date(targetEndTimestamp * 1000))
      : null;
    candidate.ends_at = formatTimestampWithOffset(targetEndTimestamp, endOffsetMinutes);
    evidence.push({
      path: '/ends_at',
      sourceIndex: 0,
      locator: selectedSibling?.end_timestamp
        ? 'json:event.comet_neighboring_siblings.end_timestamp'
        : 'json:data.end_timestamp',
      excerpt: String(targetEndTimestamp),
      method: 'structured',
    });
  } else {
    issues.push({
      code: 'missing_end_time',
      path: '/ends_at',
      message: 'The source has no end time',
      severity: 'warning',
    });
  }

  // Prefer the target event's description; use split fragments only when unambiguous.
  let descText: string | null = null;
  if (typeof basicData.event_description?.text === 'string') {
    descText = basicData.event_description.text;
  } else if (typeof basicData.description?.text === 'string') {
    descText = basicData.description.text;
  } else {
    const { jsonData: orphanDesc } = findJsonInString(
      html,
      'event_description',
      (c) => c && typeof c === 'object' && typeof c.text === 'string',
    );
    if (orphanDesc?.text) {
      if (unrelatedEventsCoexist) {
        issues.push({
          code: 'ambiguous_event_data',
          path: '/description',
          message:
            'Multiple unrelated events coexist in payload; cannot assign orphan event_description to target event',
          severity: 'blocking',
        });
      } else {
        descText = orphanDesc.text;
      }
    }
  }

  if (descText) {
    candidate.description = descText;
    evidence.push({
      path: '/description',
      sourceIndex: 0,
      locator: 'json:event_description.text',
      excerpt: descText.slice(0, 150),
      method: 'structured',
    });
  }

  const isOnlineParsed = parseBoolean(basicData.is_online);
  const isOnlineFlag = isOnlineParsed === true;

  let onlineData: any = basicData.online_event_setup ?? null;
  if (!onlineData) {
    const { jsonData: orphanOnline } = findJsonInString(
      html,
      'online_event_setup',
      (c) => c && typeof c === 'object' && ('third_party_url' in c || 'type' in c),
    );
    if (orphanOnline) {
      if (unrelatedEventsCoexist) {
        issues.push({
          code: 'ambiguous_event_data',
          path: '/location',
          message:
            'Multiple unrelated events coexist in payload; cannot assign orphan online_event_setup to target event',
          severity: 'blocking',
        });
      } else {
        onlineData = orphanOnline;
      }
    }
  }

  let placeData: any = basicData.event_place ?? null;
  if (!placeData) {
    const { jsonData: orphanPlace } = findJsonInString(
      html,
      'event_place',
      (c) => c && typeof c === 'object' && Boolean(c.name || c.location),
    );
    if (orphanPlace) {
      if (unrelatedEventsCoexist) {
        issues.push({
          code: 'ambiguous_event_data',
          path: '/location',
          message:
            'Multiple unrelated events coexist in payload; cannot assign orphan event_place to target event',
          severity: 'blocking',
        });
      } else {
        placeData = orphanPlace;
      }
    }
  }

  const hasOnlineSetup = Boolean(isOnlineFlag || onlineData?.third_party_url || onlineData?.type);
  const hasPhysicalPlace =
    placeData !== null &&
    typeof placeData === 'object' &&
    typeof placeData.name === 'string' &&
    Boolean(placeData.name.trim());

  if (
    hasOnlineSetup &&
    !(typeof onlineData?.third_party_url === 'string' && onlineData.third_party_url.trim())
  ) {
    issues.push({
      code: 'missing_virtual_access_info',
      path: '/location/virtual/url',
      message: 'Online attendance has no explicit access-information URL.',
      severity: 'blocking',
    });
  }

  if (hasOnlineSetup && hasPhysicalPlace) {
    const physical: any = {
      status: 'confirmed',
      name: placeData.name.trim(),
    };
    if (typeof placeData.url === 'string' && placeData.url.startsWith('http'))
      physical.url = canonicalizeFacebookUrl(placeData.url);
    if (placeData.id != null) physical.id = `https://www.facebook.com/${placeData.id}`;

    const street =
      typeof placeData.address?.street === 'string' ? placeData.address.street.trim() : null;
    const locality =
      typeof placeData.city?.contextual_name === 'string'
        ? placeData.city.contextual_name.trim()
        : null;
    const countryAlphaTwo = placeData.location?.reverse_geocode?.country_alpha_two;
    const country =
      typeof countryAlphaTwo === 'string' ? countryAlphaTwo.trim().toUpperCase() : null;

    if (street || locality || country) {
      physical.address = {};
      if (street) physical.address.street = street;
      if (locality) physical.address.locality = locality;
      if (country) physical.address.country = country;
    }

    if (placeData.location?.latitude != null && placeData.location?.longitude != null) {
      const lat = Number(placeData.location.latitude);
      const lon = Number(placeData.location.longitude);
      if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
        physical.coordinates = { latitude: lat, longitude: lon };
      }
    }

    candidate.location = {
      type: 'hybrid',
      physical,
      virtual: {
        url:
          typeof onlineData?.third_party_url === 'string'
            ? onlineData.third_party_url
            : canonicalUrl,
        ...(typeof onlineData?.type === 'string' ? { platform: onlineData.type } : {}),
      },
    };
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: 'json:event_place+online_event_setup',
      excerpt: `${placeData.name} + ${onlineData?.third_party_url || 'online'}`,
      method: 'structured',
    });
  } else if (hasOnlineSetup) {
    candidate.location = {
      type: 'virtual',
      virtual: {
        url:
          typeof onlineData?.third_party_url === 'string'
            ? onlineData.third_party_url
            : canonicalUrl,
        ...(typeof onlineData?.type === 'string' ? { platform: onlineData.type } : {}),
      },
    };
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: 'json:online_event_setup',
      excerpt: onlineData?.third_party_url || 'online',
      method: 'structured',
    });
  } else if (hasPhysicalPlace) {
    // Missing coordinates do not imply online attendance.
    const physical: any = {
      status: 'confirmed',
      name: placeData.name.trim(),
    };
    if (typeof placeData.url === 'string' && placeData.url.startsWith('http'))
      physical.url = canonicalizeFacebookUrl(placeData.url);
    if (placeData.id != null) physical.id = `https://www.facebook.com/${placeData.id}`;

    const street =
      typeof placeData.address?.street === 'string' ? placeData.address.street.trim() : null;
    const locality =
      typeof placeData.city?.contextual_name === 'string'
        ? placeData.city.contextual_name.trim()
        : null;
    const countryAlphaTwo = placeData.location?.reverse_geocode?.country_alpha_two;
    const country =
      typeof countryAlphaTwo === 'string' ? countryAlphaTwo.trim().toUpperCase() : null;

    if (street || locality || country) {
      physical.address = {};
      if (street) physical.address.street = street;
      if (locality) physical.address.locality = locality;
      if (country) physical.address.country = country;
    }

    if (placeData.location?.latitude != null && placeData.location?.longitude != null) {
      const lat = Number(placeData.location.latitude);
      const lon = Number(placeData.location.longitude);
      if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
        physical.coordinates = { latitude: lat, longitude: lon };
      }
    }

    candidate.location = { type: 'physical', physical };
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: 'json:event_place',
      excerpt: placeData.name,
      method: 'structured',
    });
  } else {
    // A null venue alone cannot establish physical attendance.
    issues.push({
      code: 'missing_location',
      path: '/location',
      message: 'Venue is unannounced or missing; attendance mode cannot be inferred',
      severity: 'blocking',
    });
  }

  // Use event hosts for the organizer. Page or post authorship is insufficient.
  let hostsData: any =
    basicData.event_hosts_that_can_view_guestlist ??
    basicData.event_hosts ??
    basicData.hosts ??
    null;

  if (!hostsData) {
    const { jsonData: orphanHosts } = findJsonInString(
      html,
      'event_hosts_that_can_view_guestlist',
      (c) => Array.isArray(c) && c.length > 0 && typeof c[0]?.name === 'string',
    );
    if (orphanHosts) {
      if (unrelatedEventsCoexist) {
        issues.push({
          code: 'ambiguous_event_data',
          path: '/organizer',
          message:
            'Multiple unrelated events coexist in payload; cannot assign orphan event_hosts to target event',
          severity: 'blocking',
        });
      } else {
        hostsData = orphanHosts;
      }
    }
  }

  if (
    Array.isArray(hostsData) &&
    hostsData.length > 0 &&
    typeof hostsData[0]?.name === 'string' &&
    hostsData[0].name.trim()
  ) {
    const primaryHost = hostsData[0];
    const hostUrl =
      typeof primaryHost.url === 'string' && primaryHost.url.startsWith('http')
        ? canonicalizeFacebookUrl(primaryHost.url)
        : null;
    candidate.organizer = {
      name: primaryHost.name.trim(),
      ...(hostUrl ? { url: hostUrl } : {}),
      ...(primaryHost.id != null
        ? { id: hostUrl ?? `https://www.facebook.com/${primaryHost.id}` }
        : {}),
    };
    evidence.push({
      path: '/organizer',
      sourceIndex: 0,
      locator: 'json:event_hosts_that_can_view_guestlist[0]',
      excerpt: primaryHost.name.trim(),
      method: 'structured',
    });
  } else {
    issues.push({
      code: 'missing_organizer',
      path: '/organizer',
      message:
        'No event hosts found in event data; page/post authors are never inferred as organizer',
      severity: 'blocking',
    });
  }

  // Use the image asset URI. A Facebook photo page URL is not an image resource.
  const coverPhoto = basicData.cover_media_renderer?.cover_photo?.photo;
  const coverMedia = Array.isArray(basicData.cover_media_renderer?.cover_media)
    ? basicData.cover_media_renderer.cover_media[0]
    : null;
  const photoCandidate = coverPhoto || coverMedia;

  const imageUri = photoCandidate?.image?.uri ?? photoCandidate?.full_image?.uri;
  if (typeof imageUri === 'string' && imageUri.startsWith('http')) {
    const width = photoCandidate?.image?.width ?? photoCandidate?.full_image?.width;
    const height = photoCandidate?.image?.height ?? photoCandidate?.full_image?.height;
    candidate.image = {
      url: imageUri,
      ...(typeof width === 'number' && Number.isInteger(width) && width > 0 ? { width } : {}),
      ...(typeof height === 'number' && Number.isInteger(height) && height > 0 ? { height } : {}),
    };
    evidence.push({
      path: '/image',
      sourceIndex: 0,
      locator: 'json:cover_media_renderer.cover_photo.photo.image.uri',
      excerpt: imageUri,
      method: 'structured',
    });
  }

  let eventCount = 1;

  if (siblingEvents.length > 0) {
    if (occurrenceId) {
      eventCount = 1;
      const seriesId = parentId || (basicData.id ? String(basicData.id) : null);
      if (seriesId) {
        candidate.series = {
          id: `https://www.facebook.com/events/${seriesId}/`,
          url: `https://www.facebook.com/events/${seriesId}/`,
        };
        evidence.push({
          path: '/series',
          sourceIndex: 0,
          locator: 'json:event.parent_if_exists_or_self',
          excerpt: seriesId,
          method: 'structured',
        });
      }
    } else {
      eventCount = siblingEvents.length + 1;
      issues.push({
        code: 'recurring_series_needs_review',
        path: '',
        message:
          'Recurring event series has multiple occurrences; target a specific occurrence URL',
        severity: 'warning',
      });
    }
  } else if (parentId && parentId !== String(basicData.id)) {
    candidate.series = {
      id: `https://www.facebook.com/events/${parentId}/`,
      url: `https://www.facebook.com/events/${parentId}/`,
    };
    evidence.push({
      path: '/series',
      sourceIndex: 0,
      locator: 'json:event.parent_if_exists_or_self',
      excerpt: parentId,
      method: 'structured',
    });
  }

  return {
    candidate,
    issues,
    evidence,
    eventCount,
  };
}

/**
 * Return an extraction failure for malformed upstream values.
 */
export function parseFacebook(html: string, url: string): Extraction {
  try {
    return parseFacebookPage(html, url);
  } catch {
    return {
      candidate: {},
      evidence: [],
      eventCount: 0,
      issues: [
        {
          code: 'malformed_event_data',
          path: '',
          message: 'Facebook event payload contains malformed values.',
          severity: 'blocking',
        },
      ],
    };
  }
}
