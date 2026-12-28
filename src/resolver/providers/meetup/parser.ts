/**
 * Parse public Meetup event HTML from `__NEXT_DATA__` (direct `props.pageProps.event` or
 * Apollo normalized `props.pageProps.__APOLLO_STATE__`), with a Schema.org JSON-LD fallback.
 *
 * Pure: no network calls and no language models.
 */

import * as cheerio from 'cheerio';
import { meetupEventId } from '../../../identity.js';
import {
  decodeHtmlEntities,
  markdownToPlainText,
  normalizeAddressStreet,
} from '../../normalize.js';
import {
  isRecord,
  parseDateTime,
  parseDateTimeOnly,
  parseSchemaOrg,
  safeTrim,
  validateAndResolveUrl,
} from '../../schema-org.js';
import type { Candidate, Extraction, FieldEvidence, Issue } from '../../types.js';
import { publicHttpsUrl } from '../../url-policy.js';
import { isMeetupUrl, isValidMeetupSlug, parseMeetupEventId, parseMeetupEventUrl } from './url.js';

const MAX_HYDRATION_CHARS = 3_000_000;
const EXCERPT_LIMIT = 150;

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const DECIMAL_PRICE_PATTERN = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

const ONLINE_SENTINEL_VENUE_ID = '26906060';
const ONLINE_SENTINEL_LAT = -8.521147;
const ONLINE_SENTINEL_LNG = 179.1962;

const PLACEHOLDER_VENUE_PATTERNS = [
  /^needs a location$/i,
  /^location visible to attendees$/i,
  /^tbd$/i,
  /^venue:?\s*tbd$/i,
  /^to be announced$/i,
  /^online\s+event$/i,
];

const EXPLICIT_URL_PATTERN = /https?:\/\/[^\s<>")]+/gi;

const RSVP_GATED_INSTRUCTIONS = 'Online event link is available to registered attendees on Meetup.';

type ApolloState = Record<string, unknown>;

function extractEventId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  const raw = safeTrim(value);
  if (!raw) return undefined;
  const direct = parseMeetupEventId(raw);
  if (direct) return direct;
  const trailing = /:([A-Za-z0-9]+)$/.exec(raw);
  return trailing ? parseMeetupEventId(trailing[1]) : undefined;
}

function validateHttpsUrl(rawUrl: unknown, baseUrl: string): string | undefined {
  const trimmed = safeTrim(rawUrl);
  if (!trimmed) return undefined;
  if (/^https?:\/\/[^/?#]*@/i.test(trimmed)) return undefined;
  try {
    const resolved = new URL(trimmed, baseUrl);
    return publicHttpsUrl(resolved.toString()).toString();
  } catch {
    return undefined;
  }
}

function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || /^[+-]/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function normalizeTitle(raw: unknown): string | undefined {
  const trimmed = safeTrim(raw);
  if (!trimmed) return undefined;
  const decoded = decodeHtmlEntities(trimmed).trim();
  return decoded || undefined;
}

function normalizeDescription(raw: unknown): string | undefined {
  const trimmed = safeTrim(raw);
  if (!trimmed) return undefined;
  const plain = markdownToPlainText(trimmed);
  return plain || undefined;
}

function isPlaceholderVenueName(value: string | undefined): boolean {
  if (!value) return true;
  return PLACEHOLDER_VENUE_PATTERNS.some((pattern) => pattern.test(value));
}

function parseCoordinate(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isTuvaluSentinelCoordinates(lat: number, lng: number): boolean {
  return Math.abs(lat - ONLINE_SENTINEL_LAT) < 0.01 && Math.abs(lng - ONLINE_SENTINEL_LNG) < 0.01;
}

function isOnlineSentinelVenue(venue: Record<string, unknown>): boolean {
  if (
    venue.id !== undefined &&
    venue.id !== null &&
    String(venue.id) === ONLINE_SENTINEL_VENUE_ID
  ) {
    return true;
  }
  const name = safeTrim(venue.name);
  if (name && /^online\s+event$/i.test(name)) {
    return true;
  }
  const lat = parseCoordinate(venue.lat ?? venue.latitude);
  const lng = parseCoordinate(venue.lng ?? venue.lon ?? venue.longitude);
  if (lat !== undefined && lng !== undefined && isTuvaluSentinelCoordinates(lat, lng)) {
    return true;
  }
  return false;
}

function isValidPhysicalCoordinates(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  if (isTuvaluSentinelCoordinates(lat, lng)) return false;
  return true;
}

function formatDecimalAmount(amount: number): string | undefined {
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const fixed = Number(amount.toFixed(2));
  const formatted = String(fixed);
  if (DECIMAL_PRICE_PATTERN.test(formatted)) {
    return formatted;
  }
  const fallback = amount.toFixed(2).replace(/\.?0+$/, '');
  return DECIMAL_PRICE_PATTERN.test(fallback) ? fallback : undefined;
}

function deref(value: unknown, apolloState: ApolloState | undefined): unknown {
  if (!apolloState || !isRecord(value)) return value;
  const ref = safeTrim(value.__ref);
  if (!ref) return value;
  const target = apolloState[ref];
  return isRecord(target) ? target : undefined;
}

function derefRecord(
  value: unknown,
  apolloState: ApolloState | undefined,
): Record<string, unknown> | undefined {
  const resolved = deref(value, apolloState);
  return isRecord(resolved) ? resolved : undefined;
}

function derefRecordList(
  value: unknown,
  apolloState: ApolloState | undefined,
): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const results: Record<string, unknown>[] = [];
  for (const item of value) {
    const resolved = derefRecord(item, apolloState);
    if (resolved) results.push(resolved);
  }
  return results;
}

interface NextDataEventResult {
  event?: Record<string, unknown>;
  apolloState?: ApolloState;
  locator?: string;
  issues: Issue[];
}

function readNextDataEvent(html: string, urlEventId: string | undefined): NextDataEventResult {
  const issues: Issue[] = [];
  const $ = cheerio.load(html);
  const scriptTag = $('script#__NEXT_DATA__');
  if (scriptTag.length === 0) {
    return { issues };
  }

  const rawJson = scriptTag.text().trim();
  if (!rawJson) {
    return { issues };
  }

  if (rawJson.length > MAX_HYDRATION_CHARS) {
    issues.push({
      code: 'hydration_too_large',
      path: '',
      message: 'The __NEXT_DATA__ blob is too large to read; using page metadata instead',
      severity: 'warning',
    });
    return { issues };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    issues.push({
      code: 'malformed_hydration_json',
      path: '',
      message: 'Found script#__NEXT_DATA__ but JSON parsing failed',
      severity: 'warning',
    });
    return { issues };
  }

  const pageProps = isRecord(parsed) && isRecord(parsed.props) ? parsed.props.pageProps : undefined;
  if (!isRecord(pageProps)) {
    return { issues };
  }

  const apolloState = isRecord(pageProps.__APOLLO_STATE__) ? pageProps.__APOLLO_STATE__ : undefined;

  if (isRecord(pageProps.event)) {
    return {
      event: pageProps.event,
      apolloState,
      locator: 'props.pageProps.event',
      issues,
    };
  }

  if (apolloState) {
    if (urlEventId) {
      const exactKey = `Event:${urlEventId}`;
      const exactNode = apolloState[exactKey];
      if (isRecord(exactNode)) {
        return {
          event: exactNode,
          apolloState,
          locator: `props.pageProps.__APOLLO_STATE__.${exactKey}`,
          issues,
        };
      }

      for (const [key, value] of Object.entries(apolloState)) {
        if (!key.startsWith('Event:') || !isRecord(value)) continue;
        const matchedUrl = parseMeetupEventUrl(value.eventUrl);
        if (matchedUrl?.id === urlEventId || extractEventId(value.id) === urlEventId) {
          return {
            event: value,
            apolloState,
            locator: `props.pageProps.__APOLLO_STATE__.${key}`,
            issues,
          };
        }
      }
      return { issues };
    }

    for (const [key, value] of Object.entries(apolloState)) {
      if (key.startsWith('Event:') && isRecord(value)) {
        return {
          event: value,
          apolloState,
          locator: `props.pageProps.__APOLLO_STATE__.${key}`,
          issues,
        };
      }
    }
  }

  return { issues };
}

function findExplicitStreamUrl(
  event: Record<string, unknown>,
  venues: Record<string, unknown>[],
  baseUrl: string,
): string | undefined {
  const directCandidates: unknown[] = [
    event.onlineEventUrl,
    event.meetingUrl,
    event.meeting_url,
    event.streamUrl,
    event.stream_url,
    event.joinUrl,
    event.join_url,
    event.virtualUrl,
    event.virtual_url,
  ];
  for (const venue of venues) {
    directCandidates.push(venue.url, venue.onlineUrl, venue.meetingUrl);
  }

  for (const raw of directCandidates) {
    const valid = validateHttpsUrl(raw, baseUrl);
    if (valid && !isMeetupUrl(valid)) {
      return valid;
    }
  }

  const howToFindUs = normalizeDescription(event.howToFindUs);
  if (howToFindUs) {
    const matches = howToFindUs.match(EXPLICIT_URL_PATTERN) ?? [];
    for (const candidate of matches) {
      const cleaned = candidate.replace(/[.,;:!?)]+$/, '');
      const valid = validateHttpsUrl(cleaned, baseUrl);
      if (valid && !isMeetupUrl(valid)) {
        return valid;
      }
    }
  }

  return undefined;
}

function isEndStrictlyAfterStart(
  startsAt: string | undefined,
  endsAt: string | undefined,
): boolean {
  if (!endsAt) return false;
  if (!startsAt) return true;
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  return Number.isNaN(startMs) || Number.isNaN(endMs) || endMs > startMs;
}

function sanitizeCandidateUrls(candidate: Candidate, baseUrl: string): void {
  const safeBase = validateHttpsUrl(baseUrl, baseUrl);
  const validEventUrl = validateHttpsUrl(candidate.url, baseUrl);
  if (validEventUrl) {
    candidate.url = validEventUrl;
  } else if (safeBase) {
    candidate.url = safeBase;
  } else {
    delete candidate.url;
  }

  if (candidate.image) {
    const validImageUrl = validateHttpsUrl(candidate.image.url, baseUrl);
    if (validImageUrl) {
      candidate.image = { ...candidate.image, url: validImageUrl };
    } else {
      delete candidate.image;
    }
  }

  if (candidate.organizer?.url !== undefined) {
    const validOrganizerUrl = validateHttpsUrl(candidate.organizer.url, baseUrl);
    if (validOrganizerUrl) {
      candidate.organizer = { ...candidate.organizer, url: validOrganizerUrl };
    } else {
      const { url: _dropped, ...rest } = candidate.organizer;
      candidate.organizer = rest;
    }
  }

  if (candidate.registration?.url !== undefined) {
    const validRegUrl = validateHttpsUrl(candidate.registration.url, baseUrl);
    if (validRegUrl) {
      candidate.registration = { ...candidate.registration, url: validRegUrl };
    } else {
      const { url: _dropped, ...rest } = candidate.registration;
      candidate.registration = rest;
    }
  }

  if (candidate.tickets) {
    candidate.tickets = candidate.tickets.map((ticket) => {
      if (ticket.url === undefined) return ticket;
      const validTicketUrl = validateHttpsUrl(ticket.url, baseUrl);
      if (validTicketUrl) {
        return { ...ticket, url: validTicketUrl };
      }
      const { url: _dropped, ...rest } = ticket;
      return rest;
    });
  }
}

function sanitizeFallbackLocation(
  location: Candidate['location'] | undefined,
  issues: Issue[],
  baseUrl: string,
): Candidate['location'] | undefined {
  if (!location) return undefined;

  const result: Candidate['location'] = { ...location };

  if (result.physical) {
    const physical = { ...result.physical };
    const name = safeTrim(physical.name);
    const coords = physical.coordinates;
    const isSentinelCoords =
      coords !== undefined &&
      typeof coords.latitude === 'number' &&
      typeof coords.longitude === 'number' &&
      isTuvaluSentinelCoordinates(coords.latitude, coords.longitude);
    const isZeroCoords = coords !== undefined && coords.latitude === 0 && coords.longitude === 0;
    const isSentinelName = name !== undefined && /^online\s+event$/i.test(name);

    if (isSentinelName || isSentinelCoords) {
      delete physical.name;
      delete physical.coordinates;
      delete physical.address;
      physical.status = 'to_be_announced';
      issues.push({
        code: 'venue_to_be_announced',
        path: '/location/physical',
        message: 'The venue is not announced or is visible only to Meetup attendees.',
        severity: 'warning',
      });
    } else {
      if (isZeroCoords) {
        delete physical.coordinates;
      }
      if (isPlaceholderVenueName(name)) {
        delete physical.name;
        if (!physical.address?.street) {
          physical.status = 'to_be_announced';
        }
      }
      if (physical.address?.street) {
        const cleanedStreet = normalizeAddressStreet(physical.address.street, {
          name: physical.name,
          locality: physical.address.locality,
          region: physical.address.region,
          postalCode: physical.address.postal_code,
          country: physical.address.country,
        });
        if (cleanedStreet) {
          physical.address = { ...physical.address, street: cleanedStreet };
        } else {
          const { street: _dropped, ...restAddress } = physical.address;
          if (Object.keys(restAddress).length > 0) {
            physical.address = restAddress;
          } else {
            delete physical.address;
          }
          if (!physical.name) {
            physical.status = 'to_be_announced';
          }
        }
      }
    }

    result.physical = physical;
  }

  if (result.type === 'virtual' || result.type === 'hybrid') {
    const virtual = result.virtual ? { ...result.virtual } : { status: 'to_be_announced' as const };
    const validVirtualUrl = validateHttpsUrl(virtual.url, baseUrl);
    if (!validVirtualUrl || isMeetupUrl(validVirtualUrl)) {
      result.virtual = {
        status: 'to_be_announced',
        instructions: RSVP_GATED_INSTRUCTIONS,
      };
      // Replace blocking missing_virtual_access_info with non-blocking RSVP-gated warning
      for (let i = issues.length - 1; i >= 0; i--) {
        if (issues[i].code === 'missing_virtual_access_info') {
          issues.splice(i, 1);
        }
      }
      if (!issues.some((issue) => issue.code === 'virtual_access_rsvp_gated')) {
        issues.push({
          code: 'virtual_access_rsvp_gated',
          path: '/location/virtual',
          message: 'The online event link is gated behind Meetup RSVP and is not publicly exposed.',
          severity: 'warning',
        });
      }
    } else {
      result.virtual = { ...virtual, url: validVirtualUrl };
    }
  }

  return result;
}

function mergeJsonLdGaps(
  candidate: Candidate,
  evidence: FieldEvidence[],
  issues: Issue[],
  jsonLd: Extraction | null,
  baseUrl: string,
): void {
  if (!jsonLd || jsonLd.eventCount === 0) return;
  const fallback = jsonLd.candidate;

  const copyField = <K extends keyof Candidate>(key: K, path: string) => {
    if (candidate[key] !== undefined || fallback[key] === undefined) return;
    candidate[key] = fallback[key];
    for (const item of jsonLd.evidence) {
      if (item.path === path || item.path.startsWith(`${path}/`)) {
        evidence.push(item);
      }
    }
  };

  copyField('title', '/title');
  // Never overwrite __NEXT_DATA__ description with JSON-LD's truncated excerpt.
  if (candidate.description === undefined && fallback.description !== undefined) {
    const normalizedDesc = normalizeDescription(fallback.description);
    if (normalizedDesc) {
      candidate.description = normalizedDesc;
      for (const item of jsonLd.evidence) {
        if (item.path === '/description' || item.path.startsWith('/description/')) {
          evidence.push(item);
        }
      }
    }
  }
  if (candidate.summary === undefined && fallback.summary !== undefined) {
    const normalizedSummary = normalizeDescription(fallback.summary);
    if (normalizedSummary) {
      candidate.summary = normalizedSummary;
      for (const item of jsonLd.evidence) {
        if (item.path === '/summary' || item.path.startsWith('/summary/')) {
          evidence.push(item);
        }
      }
    }
  }
  copyField('starts_at', '/starts_at');
  if (
    candidate.ends_at === undefined &&
    fallback.ends_at !== undefined &&
    isEndStrictlyAfterStart(candidate.starts_at, fallback.ends_at)
  ) {
    copyField('ends_at', '/ends_at');
  }
  copyField('time_zone', '/time_zone');
  copyField('status', '/status');
  copyField('organizer', '/organizer');
  copyField('image', '/image');
  if (candidate.location === undefined && fallback.location !== undefined) {
    candidate.location = sanitizeFallbackLocation(fallback.location, issues, baseUrl);
    for (const item of jsonLd.evidence) {
      if (item.path === '/location' || item.path.startsWith('/location/')) {
        evidence.push(item);
      }
    }
  }
  copyField('tickets', '/tickets');
  sanitizeCandidateUrls(candidate, baseUrl);
}

/**
 * Parse a Meetup event page into an OpenAjang Extraction candidate with issues and evidence.
 */
export function parseMeetup(html: string, url: string): Extraction {
  const pageUrlCheck = validateAndResolveUrl(url, url);
  const targetUrl = pageUrlCheck.valid ? pageUrlCheck.url : url;
  const urlEventId = parseMeetupEventUrl(targetUrl)?.id;

  const nextResult = readNextDataEvent(html, urlEventId);
  const issues: Issue[] = [...nextResult.issues];
  const evidence: FieldEvidence[] = [];

  if (!nextResult.event) {
    const jsonLd = parseSchemaOrg(html, targetUrl, {
      targetUrl,
      fallbackCanonicalUrl: targetUrl,
    });
    if (!jsonLd || jsonLd.eventCount === 0) {
      return {
        candidate: {},
        issues: [...issues, ...(jsonLd?.issues ?? [])],
        evidence: [],
        eventCount: 0,
      };
    }

    const fallbackIssues = [...issues, ...jsonLd.issues];
    const candidate: Candidate = { ...jsonLd.candidate };
    if (!candidate.url) {
      candidate.url = targetUrl;
    }
    if (urlEventId) {
      candidate.id = meetupEventId(urlEventId);
    }
    if (
      candidate.ends_at !== undefined &&
      !isEndStrictlyAfterStart(candidate.starts_at, candidate.ends_at)
    ) {
      delete candidate.ends_at;
    }
    if (candidate.description !== undefined) {
      const normalizedDesc = normalizeDescription(candidate.description);
      if (normalizedDesc) candidate.description = normalizedDesc;
      else delete candidate.description;
    }
    if (candidate.summary !== undefined) {
      const normalizedSummary = normalizeDescription(candidate.summary);
      if (normalizedSummary) candidate.summary = normalizedSummary;
      else delete candidate.summary;
    }
    if (candidate.location) {
      candidate.location = sanitizeFallbackLocation(candidate.location, fallbackIssues, targetUrl);
    }
    sanitizeCandidateUrls(candidate, targetUrl);

    return {
      candidate,
      issues: fallbackIssues,
      evidence: jsonLd.evidence,
      eventCount: jsonLd.eventCount,
    };
  }

  const event = nextResult.event;
  const apolloState = nextResult.apolloState;
  const baseLocator = nextResult.locator ?? 'props.pageProps.event';
  const field = (name: string) => `${baseLocator}.${name}`;

  const addEvidence = (path: string, locator: string, value: string) => {
    evidence.push({
      path,
      sourceIndex: 0,
      locator,
      excerpt: value.slice(0, EXCERPT_LIMIT),
      method: 'structured',
    });
  };

  // Status (check DRAFT early so hidden/draft events return blocking event_hidden)
  const rawStatus = safeTrim(event.status)?.toUpperCase();
  if (rawStatus === 'DRAFT' || rawStatus === 'AUTOSCHED_DRAFT') {
    return {
      candidate: {},
      issues: [
        ...issues,
        {
          code: 'event_hidden',
          path: '',
          message: 'Meetup marks this event as a draft',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 1,
    };
  }

  const group = derefRecord(event.group, apolloState);
  if (group?.isPrivate === true) {
    return {
      candidate: {},
      issues: [
        ...issues,
        {
          code: 'event_hidden',
          path: '',
          message: 'Meetup marks this group as private',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 1,
    };
  }

  const candidate: Candidate = {};

  // Identity: url + immutable urn id
  const validatedEventUrl = validateHttpsUrl(event.eventUrl, targetUrl);
  candidate.url = validatedEventUrl ?? targetUrl;
  addEvidence('/url', validatedEventUrl ? field('eventUrl') : 'page URL', candidate.url);

  const eventId = extractEventId(event.id) ?? urlEventId;
  if (eventId) {
    candidate.id = meetupEventId(eventId);
    addEvidence('/id', extractEventId(event.id) ? field('id') : 'page URL', candidate.id);
  }

  // Core fields
  const title = normalizeTitle(event.title);
  if (title) {
    candidate.title = title;
    addEvidence('/title', field('title'), title);
  }

  const description = normalizeDescription(event.description);
  if (description) {
    candidate.description = description;
    addEvidence('/description', field('description'), description);
  }

  const startsAt = parseDateTime(event.dateTime, 'starts_at', evidence, issues, field('dateTime'));
  if (startsAt) {
    candidate.starts_at = startsAt;
  }

  const endsAtCandidate = parseDateTimeOnly(event.endTime);
  if (endsAtCandidate) {
    if (isEndStrictlyAfterStart(startsAt, endsAtCandidate)) {
      const endsAt = parseDateTime(event.endTime, 'ends_at', evidence, issues, field('endTime'));
      if (endsAt) {
        candidate.ends_at = endsAt;
      }
    }
  } else if (safeTrim(event.endTime)) {
    parseDateTime(event.endTime, 'ends_at', evidence, issues, field('endTime'));
  }

  const rawTimeZone = safeTrim(event.timezone) ?? safeTrim(group?.timezone);
  if (rawTimeZone) {
    if (isValidIanaTimeZone(rawTimeZone)) {
      candidate.time_zone = rawTimeZone;
      addEvidence(
        '/time_zone',
        safeTrim(event.timezone) ? field('timezone') : field('group.timezone'),
        rawTimeZone,
      );
    } else {
      issues.push({
        code: 'invalid_timezone',
        path: '/time_zone',
        message: `Invalid IANA timezone identifier: ${rawTimeZone}`,
        severity: 'warning',
        params: { timezone: rawTimeZone },
      });
    }
  }

  if (
    rawStatus === 'CANCELLED' ||
    rawStatus === 'CANCELED' ||
    rawStatus === 'CANCELLED_PERM' ||
    rawStatus === 'CANCELLED_TECH'
  ) {
    candidate.status = 'cancelled';
    addEvidence('/status', field('status'), String(event.status));
  } else if (rawStatus === 'PAST') {
    candidate.status = 'completed';
    addEvidence('/status', field('status'), String(event.status));
  } else if (rawStatus === 'ACTIVE' || rawStatus === 'PUBLISHED' || rawStatus === 'UPCOMING') {
    candidate.status = 'scheduled';
    addEvidence('/status', field('status'), String(event.status));
  }

  // Organizer
  if (group) {
    const groupName = normalizeTitle(group.name);
    if (groupName) {
      const organizer: NonNullable<Candidate['organizer']> = { name: groupName };
      const groupLink = validateHttpsUrl(group.link, targetUrl);
      const groupUrlname = safeTrim(group.urlname);
      if (groupLink) {
        organizer.url = groupLink;
      } else if (groupUrlname && isValidMeetupSlug(groupUrlname)) {
        organizer.url = `https://www.meetup.com/${groupUrlname.toLowerCase()}/`;
      }
      candidate.organizer = organizer;
      addEvidence('/organizer', field('group.name'), groupName);
    }
  }

  // Image
  const featuredPhoto = derefRecord(event.featuredEventPhoto, apolloState);
  const displayPhoto = derefRecord(event.displayPhoto, apolloState);
  const imageCandidates: Array<{ value: unknown; locator: string }> = [
    { value: featuredPhoto?.source, locator: field('featuredEventPhoto.source') },
    { value: featuredPhoto?.highResUrl, locator: field('featuredEventPhoto.highResUrl') },
    { value: displayPhoto?.source, locator: field('displayPhoto.source') },
  ];
  for (const imgCandidate of imageCandidates) {
    const validImageUrl = validateHttpsUrl(imgCandidate.value, targetUrl);
    if (validImageUrl) {
      candidate.image = { url: validImageUrl };
      addEvidence('/image', imgCandidate.locator, validImageUrl);
      break;
    }
  }

  // Location
  const rawVenues: Record<string, unknown>[] = [];
  const primaryVenue = derefRecord(event.venue, apolloState);
  if (primaryVenue) rawVenues.push(primaryVenue);
  rawVenues.push(...derefRecordList(event.venues, apolloState));

  const realVenues = rawVenues.filter((venue) => !isOnlineSentinelVenue(venue));
  const rawEventType = safeTrim(event.eventType)?.toUpperCase();

  let locationType: 'physical' | 'virtual' | 'hybrid' | undefined;
  if (rawEventType === 'ONLINE') {
    locationType = 'virtual';
  } else if (rawEventType === 'PHYSICAL') {
    locationType = 'physical';
  } else if (rawEventType === 'HYBRID') {
    locationType = 'hybrid';
  } else if (realVenues.length > 0) {
    locationType = 'physical';
  } else if (rawVenues.length > 0) {
    locationType = 'virtual';
  }

  if (locationType) {
    const location: NonNullable<Candidate['location']> = { type: locationType };

    if (locationType === 'physical' || locationType === 'hybrid') {
      const venue = realVenues[0];
      const physical: NonNullable<NonNullable<Candidate['location']>['physical']> = {};

      if (venue) {
        const venueName = safeTrim(venue.name);
        const hasRealName = venueName !== undefined && !isPlaceholderVenueName(venueName);
        const street = safeTrim(venue.address);
        const hasRealStreet = street !== undefined && !isPlaceholderVenueName(street);

        const address: Record<string, string> = {};
        const locality = safeTrim(venue.city);
        if (locality && !isPlaceholderVenueName(locality)) address.locality = locality;
        const region = safeTrim(venue.state);
        if (region && !isPlaceholderVenueName(region)) address.region = region;
        const postalCode = safeTrim(venue.postalCode);
        if (postalCode && !isPlaceholderVenueName(postalCode)) address.postal_code = postalCode;
        const country = safeTrim(venue.country)?.toUpperCase();
        if (country && /^[A-Z]{2}$/.test(country)) address.country = country;
        if (hasRealStreet) {
          const cleanedStreet = normalizeAddressStreet(street, {
            name: hasRealName ? venueName : undefined,
            locality: address.locality,
            region: address.region,
            postalCode: address.postal_code,
            country: address.country,
          });
          if (cleanedStreet) address.street = cleanedStreet;
        }
        if (Object.keys(address).length > 0) {
          physical.address = address;
        }

        if (hasRealName || Boolean(address.street)) {
          physical.status = 'confirmed';
          if (hasRealName) physical.name = venueName;

          const lat = parseCoordinate(venue.lat ?? venue.latitude);
          const lng = parseCoordinate(venue.lng ?? venue.lon ?? venue.longitude);
          if (lat !== undefined && lng !== undefined && isValidPhysicalCoordinates(lat, lng)) {
            physical.coordinates = { latitude: lat, longitude: lng };
            addEvidence(
              '/location/physical/coordinates',
              field('venue'),
              JSON.stringify({ latitude: lat, longitude: lng }),
            );
          }

          addEvidence(
            '/location',
            field('venue'),
            hasRealName ? venueName : (street ?? 'confirmed'),
          );
        } else {
          physical.status = 'to_be_announced';
          const howToFindUs = normalizeDescription(event.howToFindUs);
          if (howToFindUs) {
            physical.instructions = howToFindUs;
          }
          issues.push({
            code: 'venue_to_be_announced',
            path: '/location/physical',
            message: 'The venue is not announced or is visible only to Meetup attendees.',
            severity: 'warning',
          });
          addEvidence('/location', field('venue'), 'to_be_announced');
        }
      } else {
        physical.status = 'to_be_announced';
        const howToFindUs = normalizeDescription(event.howToFindUs);
        if (howToFindUs) {
          physical.instructions = howToFindUs;
        }
        issues.push({
          code: 'venue_to_be_announced',
          path: '/location/physical',
          message: 'The venue is not announced or is visible only to Meetup attendees.',
          severity: 'warning',
        });
        addEvidence('/location', field('eventType'), String(event.eventType ?? 'PHYSICAL'));
      }

      location.physical = physical;
    }

    if (locationType === 'virtual' || locationType === 'hybrid') {
      const explicitStreamUrl = findExplicitStreamUrl(event, rawVenues, targetUrl);
      if (explicitStreamUrl) {
        location.virtual = { url: explicitStreamUrl };
        addEvidence('/location/virtual', field('onlineEventUrl'), explicitStreamUrl);
      } else {
        location.virtual = {
          status: 'to_be_announced',
          instructions: RSVP_GATED_INSTRUCTIONS,
        };
        issues.push({
          code: 'virtual_access_rsvp_gated',
          path: '/location/virtual',
          message: 'The online event link is gated behind Meetup RSVP and is not publicly exposed.',
          severity: 'warning',
        });
        addEvidence('/location/virtual', field('eventType'), String(event.eventType ?? 'ONLINE'));
      }
    }

    candidate.location = location;
  }

  // Registration window (do NOT guess registration.status)
  const rsvpSettings = derefRecord(event.rsvpSettings, apolloState);
  if (rsvpSettings) {
    const opensAt = parseDateTimeOnly(rsvpSettings.rsvpOpenTime);
    const closesAt = parseDateTimeOnly(rsvpSettings.rsvpCloseTime);
    const hasValidWindow =
      (opensAt !== undefined || closesAt !== undefined) &&
      (opensAt === undefined ||
        closesAt === undefined ||
        Date.parse(closesAt) > Date.parse(opensAt));

    if (hasValidWindow) {
      const registration: NonNullable<Candidate['registration']> = {
        required: true,
        url: candidate.url,
      };
      if (opensAt) registration.opens_at = opensAt;
      if (closesAt) registration.closes_at = closesAt;
      candidate.registration = registration;
      addEvidence('/registration', field('rsvpSettings'), 'Meetup RSVP window');
    }
  }

  // Tickets / feeSettings (do NOT fabricate free or optional tickets)
  const feeSettings = derefRecord(event.feeSettings, apolloState);
  if (feeSettings && feeSettings.required !== false) {
    const rawAmount = feeSettings.amount;
    const rawCurrency = safeTrim(feeSettings.currency)?.toUpperCase();
    if (
      typeof rawAmount === 'number' &&
      rawAmount > 0 &&
      rawCurrency &&
      CURRENCY_CODE_PATTERN.test(rawCurrency)
    ) {
      const amount = formatDecimalAmount(rawAmount);
      if (amount !== undefined) {
        candidate.tickets = [
          {
            id: 'meetup-rsvp',
            name: 'Meetup registration',
            url: candidate.url,
            price: {
              amount,
              currency: rawCurrency,
            },
          },
        ];
        addEvidence('/tickets', field('feeSettings'), `${amount} ${rawCurrency}`);
      }
    }
  }

  // Secondary JSON-LD pass: fill ONLY gaps left empty by __NEXT_DATA__
  const hasGaps =
    candidate.title === undefined ||
    candidate.description === undefined ||
    candidate.starts_at === undefined ||
    candidate.ends_at === undefined ||
    candidate.time_zone === undefined ||
    candidate.status === undefined ||
    candidate.organizer === undefined ||
    candidate.image === undefined ||
    candidate.location === undefined ||
    candidate.tickets === undefined;

  if (hasGaps) {
    const jsonLd = parseSchemaOrg(html, targetUrl, {
      targetUrl,
      fallbackCanonicalUrl: candidate.url,
    });
    mergeJsonLdGaps(candidate, evidence, issues, jsonLd, targetUrl);
  }

  return {
    candidate,
    issues,
    evidence,
    eventCount: 1,
  };
}
