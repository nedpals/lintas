import ICAL from 'ical.js';
import { BridgeError } from '../errors.js';
import { ICS_UID_EXTENSION } from '../resolver/extensions.js';
import { looksLikeCalendar, parseIcs } from '../resolver/providers/ics/parser.js';
import type { Extraction } from '../resolver/types.js';
import { isRecord, nonEmptyString, sha256Hex } from '../util.js';

export const MAX_ICS_BYTES = 4 * 1024 * 1024;

export interface ParsedCalendarEvent {
  uid: string;
  extraction: Extraction;
  fingerprint: string;
  eventUrl: string | null;
}

export interface ParsedCalendarFeed {
  title: string | null;
  originalUrl: string | null;
  events: ParsedCalendarEvent[];
}

export function stripVolatileIcsLines(icsText: string): string {
  const unfolded = icsText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '');
  return unfolded
    .split('\n')
    .filter((line) => !/^DTSTAMP(?:[;:]|$)/i.test(line))
    .join('\n');
}

function parseCalendarComponent(input: string): ICAL.Component {
  try {
    const component = ICAL.Component.fromString(input.replace(/^\uFEFF/, ''));
    if (component.name !== 'vcalendar') {
      throw new Error('Root component is not VCALENDAR');
    }
    return component;
  } catch (error) {
    throw new BridgeError(
      'ERR_DISCOVERY_FAILED',
      `The URL returned an iCalendar document that could not be parsed: ${error instanceof Error ? error.message : 'unknown parse error'}`,
      502,
    );
  }
}

export function parseCalendarFeed(
  input: string,
  sourceUrl: string,
  options?: { contentType?: string },
): ParsedCalendarFeed {
  const mime = options?.contentType?.split(';')[0].trim().toLowerCase();
  if (mime !== 'text/calendar' && !looksLikeCalendar(input)) {
    throw new BridgeError(
      'ERR_DISCOVERY_FAILED',
      'The URL did not return an iCalendar document.',
      502,
    );
  }

  const calendar = parseCalendarComponent(input);
  const rawName = calendar.getFirstPropertyValue('name');
  const rawCalendarName = calendar.getFirstPropertyValue('x-wr-calname');
  const title =
    (typeof rawName === 'string' ? nonEmptyString(rawName) : undefined) ??
    (typeof rawCalendarName === 'string' ? nonEmptyString(rawCalendarName) : undefined) ??
    null;

  const rawOriginalUrl = calendar.getFirstPropertyValue('x-original-url');
  const originalUrl =
    (typeof rawOriginalUrl === 'string' ? nonEmptyString(rawOriginalUrl) : undefined) ?? null;

  const events: ParsedCalendarEvent[] = [];
  for (const vevent of calendar.getAllSubcomponents('vevent')) {
    const rawVevent = vevent.toString();
    const wrapped = `BEGIN:VCALENDAR\nVERSION:2.0\n${rawVevent}\nEND:VCALENDAR`;
    const extraction = parseIcs(wrapped, sourceUrl);
    if (extraction.eventCount !== 1) continue;

    const candidate = extraction.candidate;
    const extensions = isRecord(candidate.extensions) ? candidate.extensions : undefined;
    const normalizedVevent = stripVolatileIcsLines(rawVevent);
    const uid =
      nonEmptyString(candidate.id) ??
      nonEmptyString(extensions?.[ICS_UID_EXTENSION]) ??
      `no-uid:${sha256Hex(normalizedVevent)}`;

    const hasExplicitUrl = extraction.evidence.some((e) => e.path === '/url');
    const eventUrl = hasExplicitUrl ? (nonEmptyString(candidate.url) ?? null) : null;

    events.push({
      uid,
      extraction,
      fingerprint: sha256Hex(normalizedVevent).slice(0, 24),
      eventUrl,
    });
  }

  return { title, originalUrl, events };
}
