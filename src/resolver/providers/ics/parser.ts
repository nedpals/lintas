/**
 * Parse a public iCalendar (RFC 5545) document into an OpenAjang event candidate.
 *
 * Pure and dependency-free. A document with several VEVENTs or any recurrence
 * (RRULE, RDATE, RECURRENCE-ID) is reported for review without choosing an occurrence.
 * Organizer email addresses are never copied into the result.
 *
 * References:
 * - RFC 5545 iCalendar (https://www.rfc-editor.org/rfc/rfc5545)
 */

import { ICS_UID_EXTENSION } from '../../extensions.js';
import { safeTrim, validateAndResolveUrl } from '../../schema-org.js';
import type { Candidate, Extraction, FieldEvidence, Issue } from '../../types.js';

interface Property {
  name: string;
  params: Map<string, string>;
  value: string;
  raw: string;
}

type EventProperties = Map<string, Property[]>;

interface Local {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const MAX_NESTING = 16;
const EXCERPT_LIMIT = 150;
const RECURRENCE_PROPERTIES = ['RRULE', 'RDATE', 'RECURRENCE-ID'];

export function isCalendarFeedUrl(url: URL): boolean {
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.ics')) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return host === 'calendar.google.com' && path.startsWith('/calendar/ical/');
}

export function looksLikeCalendar(text: string): boolean {
  return /^[\s﻿]*BEGIN:VCALENDAR/i.test(text);
}

function unfold(text: string): string[] {
  return text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
}

/** Split `NAME;PARAM=value:content`, ignoring colons and semicolons inside quoted parameters. */
function parseLine(line: string): Property | null {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;

  const head = line.slice(0, colon);
  const segments: string[] = [];
  let start = 0;
  inQuotes = false;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ';' && !inQuotes) {
      segments.push(head.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(head.slice(start));

  const name = segments[0].trim().toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(name)) return null;

  const params = new Map<string, string>();
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim().toUpperCase();
    const value = segment.slice(eq + 1).trim();
    params.set(key, value.replace(/^"(.*)"$/, '$1'));
  }
  return { name, params, value: line.slice(colon + 1), raw: line };
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_m, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

function text(prop: Property | undefined): string | undefined {
  return prop ? safeTrim(unescapeText(prop.value)) : undefined;
}

function excerpt(value: string): string {
  return value.length > EXCERPT_LIMIT ? value.slice(0, EXCERPT_LIMIT) : value;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

interface ParsedStamp {
  local: Local;
  hasTime: boolean;
  utc: boolean;
}

function parseLocal(value: string): ParsedStamp | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(value.trim());
  if (!m) return null;
  const local: Local = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4] ?? 0),
    minute: Number(m[5] ?? 0),
    second: Number(m[6] ?? 0),
  };
  if (local.month < 1 || local.month > 12) return null;
  if (local.day < 1 || local.day > daysInMonth(local.year, local.month)) return null;
  if (local.hour > 23 || local.minute > 59 || local.second > 59) return null;
  return { local, hasTime: m[4] !== undefined, utc: m[7] !== undefined };
}

const dateText = (l: Local) => `${pad(l.year, 4)}-${pad(l.month)}-${pad(l.day)}`;
const clockText = (l: Local) => `${dateText(l)}T${pad(l.hour)}:${pad(l.minute)}:${pad(l.second)}`;
const localMs = (l: Local) => Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second);

function fromMs(ms: number): Local {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/** Return the IANA zone behind a TZID, or null when the runtime does not know it. */
function ianaZone(tzid: string): string | null {
  const candidates = [tzid];
  // Some producers write /vendor/version/Area/City.
  if (tzid.startsWith('/')) {
    const parts = tzid.split('/').filter(Boolean);
    candidates.push(parts.slice(-2).join('/'), parts.slice(-1)[0] ?? '');
  }
  for (const candidate of candidates) {
    if (candidate !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(candidate)) continue;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {}
  }
  return null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function offsetMinutesAt(zone: string, instantMs: number): number {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, formatter);
  }
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60000);
}

/** The UTC offset for a wall-clock time, or null when the time is skipped or repeated. */
function zoneOffset(local: Local, zone: string): number | null {
  const ms = localMs(local);
  const day = 86_400_000;
  const guesses = new Set([offsetMinutesAt(zone, ms - day), offsetMinutesAt(zone, ms + day)]);
  const valid = [...guesses].filter((o) => offsetMinutesAt(zone, ms - o * 60_000) === o);
  return valid.length === 1 ? valid[0] : null;
}

function offsetText(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function parseDuration(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
    value.trim(),
  );
  if (!m || value.trim().replace(/^[+-]/, '').toUpperCase() === 'P') return null;
  const seconds =
    Number(m[2] ?? 0) * 604800 +
    Number(m[3] ?? 0) * 86400 +
    Number(m[4] ?? 0) * 3600 +
    Number(m[5] ?? 0) * 60 +
    Number(m[6] ?? 0);
  return m[1] === '-' ? -seconds : seconds;
}

interface Resolved {
  value: string;
  allDay: boolean;
  zone?: string;
  local: Local;
}

type TemporalContext = {
  fieldName: 'starts_at' | 'ends_at';
  issues: Issue[];
};

function resolveTemporal(
  tzid: string | undefined,
  parsed: ParsedStamp,
  context: TemporalContext,
): Resolved {
  const { local } = parsed;
  const path = `/${context.fieldName}`;

  if (!parsed.hasTime) return { value: dateText(local), allDay: true, local };
  if (parsed.utc) return { value: `${clockText(local)}Z`, allDay: false, local };

  if (tzid) {
    const zone = ianaZone(tzid);
    if (zone) {
      const offset = zoneOffset(local, zone);
      if (offset !== null) {
        return { value: `${clockText(local)}${offsetText(offset)}`, allDay: false, zone, local };
      }
      context.issues.push({
        code: 'ambiguous_timezone',
        path,
        message: `Local time ${clockText(local)} is skipped or repeated in ${zone}`,
        severity: 'warning',
        params: { tzid },
      });
      return { value: clockText(local), allDay: false, zone, local };
    }
    context.issues.push({
      code: 'ambiguous_timezone',
      path,
      message: `TZID '${tzid}' is not an IANA time zone known to this runtime`,
      severity: 'warning',
      params: { tzid },
    });
    return { value: clockText(local), allDay: false, local };
  }

  context.issues.push({
    code: 'ambiguous_timezone',
    path,
    message: 'Floating time has no time zone; the clock time is kept as written',
    severity: 'warning',
  });
  return { value: clockText(local), allDay: false, local };
}

export interface ParseIcsOptions {
  /** The web page that linked this calendar; it stands in for a missing event URL. */
  pageUrl?: string;
}

function parseEvent(
  props: EventProperties,
  url: string,
  eventIssues: Issue[],
  evidence: FieldEvidence[],
  options: ParseIcsOptions,
): Candidate {
  const candidate: Candidate = {};
  const first = (name: string) => props.get(name)?.[0];
  const addEvidence = (path: string, name: string, excerptText: string) =>
    evidence.push({
      path,
      sourceIndex: 0,
      locator: `${url}#${name}`,
      excerpt: excerpt(excerptText),
      method: 'structured',
    });

  for (const name of ['DTSTART', 'DTEND', 'SUMMARY', 'STATUS']) {
    if ((props.get(name)?.length ?? 0) > 1) {
      eventIssues.push({
        code: 'duplicate_property',
        path: '',
        message: `Event repeats ${name}; the first value is used`,
        severity: 'warning',
        params: { property: name },
      });
    }
  }

  const title = text(first('SUMMARY'));
  if (title) {
    candidate.title = title;
    addEvidence('/title', 'SUMMARY', title);
  }

  const description = text(first('DESCRIPTION'));
  if (description) {
    candidate.description = description;
    addEvidence('/description', 'DESCRIPTION', description);
  }

  const uid = first('UID')?.value.trim();
  if (uid) {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(uid)) candidate.id = uid;
    else {
      // iCalendar UIDs are often opaque strings, which OpenAjang ids (URIs) cannot hold.
      candidate.extensions = { [ICS_UID_EXTENSION]: uid };
    }
    addEvidence(candidate.id ? '/id' : `/extensions/${ICS_UID_EXTENSION}`, 'UID', uid);
  }

  const eventUrl = first('URL');
  if (eventUrl) {
    const check = validateAndResolveUrl(eventUrl.value, url);
    if (check.valid) {
      candidate.url = check.url;
      addEvidence('/url', 'URL', check.url);
    } else {
      eventIssues.push({
        code: 'invalid_url',
        path: '/url',
        message: `Event URL was ignored: ${check.reason}`,
        severity: 'warning',
      });
    }
  }
  if (!candidate.url) {
    // No evidence entry: neither fallback comes from a calendar property.
    if (options.pageUrl) candidate.url = options.pageUrl;
    else {
      candidate.url = url;
      eventIssues.push({
        code: 'event_url_is_feed',
        path: '/url',
        message: 'The event URL points at a calendar file rather than an event page',
        severity: 'warning',
      });
    }
  }

  const modified = first('LAST-MODIFIED');
  if (modified) {
    const parsed = parseLocal(modified.value);
    if (parsed?.hasTime && parsed.utc) {
      candidate.updated_at = `${clockText(parsed.local)}Z`;
      addEvidence('/updated_at', 'LAST-MODIFIED', modified.value);
    } else {
      eventIssues.push({
        code: 'invalid_datetime_format',
        path: '/updated_at',
        message: 'LAST-MODIFIED is not a UTC date-time and was ignored',
        severity: 'warning',
        params: { raw: modified.value },
      });
    }
  }

  const statusProp = first('STATUS');
  const statusRaw = statusProp?.value.trim().toUpperCase();
  if (statusRaw === 'CANCELLED') {
    candidate.status = 'cancelled';
    addEvidence('/status', 'STATUS', statusProp?.value ?? '');
  } else if (statusRaw === 'CONFIRMED' || statusRaw === 'TENTATIVE') {
    candidate.status = 'scheduled';
    addEvidence('/status', 'STATUS', statusProp?.value ?? '');
    if (statusRaw === 'TENTATIVE') {
      eventIssues.push({
        code: 'tentative_status',
        path: '/status',
        message: 'The calendar marks this event TENTATIVE; it is kept as scheduled',
        severity: 'warning',
      });
    }
  } else if (statusRaw) {
    eventIssues.push({
      code: 'unknown_status',
      path: '/status',
      message: `Unrecognized STATUS '${statusProp?.value.trim()}' was ignored`,
      severity: 'warning',
    });
  }

  const start = temporal(first('DTSTART'), 'starts_at', eventIssues);
  if (start) {
    candidate.starts_at = start.resolved.value;
    addEvidence('/starts_at', 'DTSTART', start.prop.raw);
    if (start.resolved.zone) candidate.time_zone = start.resolved.zone;
    else if (!start.resolved.allDay && start.resolved.value.endsWith('Z')) {
      eventIssues.push({
        code: 'missing_timezone',
        path: '/time_zone',
        message: 'The calendar gives UTC times only; the civil time zone is unknown',
        severity: 'warning',
      });
    }
  } else if (!first('DTSTART')) {
    eventIssues.push({
      code: 'missing_start_time',
      path: '/starts_at',
      message: 'Event has no DTSTART',
      severity: 'blocking',
    });
  }

  const endProp = first('DTEND');
  const durationProp = first('DURATION');
  let end = endProp ? temporal(endProp, 'ends_at', eventIssues) : null;
  let endExcerptProp = endProp;
  if (!endProp && durationProp && start) {
    const seconds = parseDuration(durationProp.value);
    if (seconds === null) {
      eventIssues.push({
        code: 'invalid_duration',
        path: '/ends_at',
        message: `DURATION '${durationProp.value}' could not be read`,
        severity: 'warning',
      });
    } else {
      const startProp = first('DTSTART');
      const shifted = fromMs(localMs(start.resolved.local) + seconds * 1000);
      end = {
        prop: durationProp,
        resolved: resolveTemporal(
          startProp?.params.get('TZID'),
          {
            local: shifted,
            hasTime: !start.resolved.allDay,
            utc: !start.resolved.allDay && start.resolved.value.endsWith('Z'),
          },
          { fieldName: 'ends_at', issues: eventIssues },
        ),
      };
      endExcerptProp = durationProp;
    }
  }

  if (end && endExcerptProp) {
    let endValue = end.resolved.value;
    if (end.resolved.allDay) {
      // DTEND of a date-valued event is exclusive; OpenAjang date ends name the last day.
      const lastDay = fromMs(localMs(end.resolved.local) - 86_400_000);
      const startDay = start?.resolved.allDay ? start.resolved.local : null;
      if (startDay && localMs(lastDay) < localMs(startDay)) {
        endValue = '';
        eventIssues.push({
          code: 'invalid_datetime_format',
          path: '/ends_at',
          message: 'All-day DTEND does not follow DTSTART and was ignored',
          severity: 'warning',
          params: { raw: endExcerptProp.value },
        });
      } else if (startDay && localMs(lastDay) === localMs(startDay)) {
        endValue = '';
      } else {
        endValue = dateText(lastDay);
        eventIssues.push({
          code: 'all_day_end_adjusted',
          path: '/ends_at',
          message: 'The exclusive all-day DTEND was converted to the last day of the event',
          severity: 'warning',
          params: { raw: endExcerptProp.value },
        });
      }
    }
    if (endValue) {
      candidate.ends_at = endValue;
      addEvidence('/ends_at', endExcerptProp.name, endExcerptProp.raw);
    }
  }

  const organizerProp = first('ORGANIZER');
  if (organizerProp) {
    const cn = safeTrim(organizerProp.params.get('CN'));
    if (cn && !cn.includes('@')) {
      candidate.organizer = { name: cn };
      // The evidence excerpt is the name only; the line itself usually holds a mailto address.
      addEvidence('/organizer/name', 'ORGANIZER', cn);
    } else {
      eventIssues.push({
        code: 'organizer_name_missing',
        path: '/organizer',
        message: 'ORGANIZER has no display name; the address is not copied',
        severity: 'warning',
      });
    }
  }

  setLocation(candidate, props, eventIssues, addEvidence);

  return candidate;

  function temporal(
    prop: Property | undefined,
    fieldName: 'starts_at' | 'ends_at',
    issues: Issue[],
  ) {
    if (!prop) return null;
    const parsed = parseLocal(prop.value);
    if (!parsed) {
      issues.push({
        code: 'invalid_datetime_format',
        path: `/${fieldName}`,
        message: `${fieldName} has invalid format: ${prop.value}`,
        severity: 'blocking',
        params: { raw: prop.value },
      });
      return null;
    }
    const allDay = prop.params.get('VALUE')?.toUpperCase() === 'DATE';
    if (allDay !== !parsed.hasTime) {
      issues.push({
        code: 'invalid_datetime_format',
        path: `/${fieldName}`,
        message: `${fieldName} value type does not match its VALUE parameter: ${prop.value}`,
        severity: 'blocking',
        params: { raw: prop.value },
      });
      return null;
    }
    return {
      prop,
      resolved: resolveTemporal(prop.params.get('TZID'), parsed, { fieldName, issues }),
    };
  }
}

function setLocation(
  candidate: Candidate,
  props: EventProperties,
  issues: Issue[],
  addEvidence: (path: string, name: string, excerptText: string) => void,
): void {
  const locationText = text(props.get('LOCATION')?.[0]);
  const geoProp = props.get('GEO')?.[0];

  let coordinates: { latitude: number; longitude: number } | undefined;
  if (geoProp) {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*;\s*(-?\d+(?:\.\d+)?)\s*$/.exec(geoProp.value);
    const latitude = m ? Number(m[1]) : NaN;
    const longitude = m ? Number(m[2]) : NaN;
    if (m && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
      coordinates = { latitude, longitude };
    } else {
      issues.push({
        code: 'invalid_coordinates',
        path: '/location/physical/coordinates',
        message: `GEO '${geoProp.value}' is not a valid latitude;longitude pair`,
        severity: 'warning',
      });
    }
  }

  const asUrl = locationText && /^https?:\/\/\S+$/i.test(locationText) ? locationText : undefined;
  if (asUrl && !coordinates) {
    const check = validateAndResolveUrl(asUrl, asUrl);
    if (check.valid) {
      candidate.location = { type: 'virtual', virtual: { url: check.url } };
      addEvidence('/location/virtual/url', 'LOCATION', asUrl);
      return;
    }
  }

  if (locationText || coordinates) {
    const physical: NonNullable<NonNullable<Candidate['location']>['physical']> = {};
    if (locationText) {
      physical.name = locationText;
      addEvidence('/location/physical/name', 'LOCATION', locationText);
    }
    if (coordinates && geoProp) {
      physical.coordinates = coordinates;
      addEvidence('/location/physical/coordinates', 'GEO', geoProp.value.trim());
    }
    candidate.location = { type: 'physical', physical };
    return;
  }

  issues.push({
    code: 'unknown_attendance_mode',
    path: '/location',
    message: 'Event has no LOCATION or GEO',
    severity: 'warning',
  });
}

export function parseIcs(input: string, url: string, options: ParseIcsOptions = {}): Extraction {
  const issues: Issue[] = [];
  const events: EventProperties[] = [];
  const stack: string[] = [];
  let current: EventProperties | null = null;
  let malformed = false;

  for (const line of unfold(input)) {
    if (!line.trim()) continue;
    const prop = parseLine(line);
    if (!prop) continue;

    if (prop.name === 'BEGIN') {
      const component = prop.value.trim().toUpperCase();
      if (stack.length >= MAX_NESTING) {
        malformed = true;
        break;
      }
      stack.push(component);
      if (component === 'VEVENT' && stack.length === 2 && stack[0] === 'VCALENDAR') {
        current = new Map();
        events.push(current);
      }
      continue;
    }
    if (prop.name === 'END') {
      const component = prop.value.trim().toUpperCase();
      if (stack[stack.length - 1] === component) {
        stack.pop();
        if (component === 'VEVENT' && stack.length === 1) current = null;
      } else {
        malformed = true;
      }
      continue;
    }

    // Nested components such as VALARM carry their own SUMMARY and DESCRIPTION.
    if (current && stack[stack.length - 1] === 'VEVENT') {
      const list = current.get(prop.name);
      if (list) list.push(prop);
      else current.set(prop.name, [prop]);
    }
  }
  if (stack.length > 0) malformed = true;

  if (malformed && events.length > 0) {
    issues.push({
      code: 'malformed_icalendar',
      path: '',
      message: 'The calendar has unbalanced or too deeply nested components',
      severity: 'blocking',
    });
  }

  if (events.length === 0) {
    issues.push({
      code: 'unidentifiable_event',
      path: '',
      message: 'No event could be identified from the calendar',
      severity: 'warning',
    });
    return { candidate: {}, issues, evidence: [], eventCount: 0 };
  }

  if (events.length > 1) {
    issues.push({
      code: 'multiple_events',
      path: '',
      message: `Calendar contains ${events.length} events; expected exactly one event`,
      severity: 'blocking',
      params: { eventCount: events.length },
    });
    return { candidate: {}, issues, evidence: [], eventCount: events.length };
  }

  const evidence: FieldEvidence[] = [];
  const props = events[0];
  const candidate = parseEvent(props, url, issues, evidence, options);

  const recurrence = RECURRENCE_PROPERTIES.filter((name) => props.has(name));
  if (recurrence.length > 0) {
    issues.push({
      code: 'recurring_event',
      path: '',
      message: `The event recurs (${recurrence.join(', ')}); no single occurrence is chosen`,
      severity: 'blocking',
      params: { properties: recurrence },
    });
  }

  return { candidate, issues, evidence, eventCount: 1 };
}
