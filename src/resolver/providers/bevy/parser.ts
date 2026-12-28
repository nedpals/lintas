/**
 * Parse a public Bevy event page (gdg.community.dev, ace.atlassian.com and custom domains).
 *
 * Bevy's Next.js hydration blob (`__NEXT_DATA__`, `props.pageProps.eventData`) is read first. When
 * it is missing or unusable, the page's Schema.org JSON-LD is mapped by the shared module. The
 * hydration blob also carries an embedded Google Maps key and chapter team bios; only `eventData`
 * is read, and nothing else from the blob is copied into the result.
 *
 * Pure: no network calls and no language models.
 */

import * as cheerio from 'cheerio';
import {
  discoverSchemaOrgEvents,
  isRecord,
  isValidTimeZone,
  parseDateTime,
  parseSchemaOrg,
  safeTrim,
  validateAndResolveUrl,
} from '../../schema-org.js';
import type { Candidate, Extraction, FieldEvidence, Issue } from '../../types.js';

export const MAX_HYDRATION_CHARS = 3_000_000;

const EXCERPT_LIMIT = 150;
const HYDRATION_PAGE = '/events/details/[eventslug]';
const HYDRATION_SCRIPT = /<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;
const HYDRATION_PAGE_MARKER = /"page"\s*:\s*"\/events\/details\/\[eventslug\]"/;
const BEVY_ASSETS = /static\.bevylabs\.com\//i;
const PLACEHOLDER_VENUE =
  /^(?:tba|tbd|tbc|n\/?a|none|to be (?:announced|determined|confirmed)|-+)$/i;
const SHORT_LINK_PATH = /^\/e\/[a-z0-9]+\/?$/i;
const EVENT_PATH = /^\/events\/details\/([^/]+)\/?$/;

type Mode = 'physical' | 'virtual' | 'hybrid';

export function isBevyEventPath(pathname: string): boolean {
  return EVENT_PATH.test(pathname);
}

/** Whether the HTML looks like a Bevy event page: the Next.js page name or Bevy's asset host. */
export function isBevyPage(html: string): boolean {
  return HYDRATION_PAGE_MARKER.test(html) || BEVY_ASSETS.test(html);
}

type Hydration = { eventData: Record<string, unknown> } | { issue?: Issue };

/** Read `eventData` from the hydration blob without touching any other part of it. */
export function readEventData(html: string): Hydration {
  const match = HYDRATION_SCRIPT.exec(html);
  if (!match) return {};

  const raw = match[1].trim();
  if (raw.length > MAX_HYDRATION_CHARS) {
    return {
      issue: {
        code: 'hydration_too_large',
        path: '',
        message: 'The __NEXT_DATA__ blob is too large to read; using page metadata instead',
        severity: 'warning',
      },
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {
      issue: {
        code: 'malformed_hydration_json',
        path: '',
        message: 'Found script#__NEXT_DATA__ but JSON parsing failed',
        severity: 'warning',
      },
    };
  }

  const pageProps = isRecord(data) && isRecord(data.props) ? data.props.pageProps : undefined;
  const custom = isRecord(pageProps) ? pageProps.customBlockData : undefined;
  const eventData = isRecord(pageProps)
    ? isRecord(pageProps.eventData)
      ? pageProps.eventData
      : isRecord(custom)
        ? custom.eventData
        : undefined
    : undefined;
  const isEventPage = isRecord(data) && (data.page === undefined || data.page === HYDRATION_PAGE);

  if (!isEventPage || !isRecord(eventData)) {
    return {
      issue: {
        code: 'hydration_missing_event',
        path: '',
        message: 'The __NEXT_DATA__ blob has no Bevy eventData; using page metadata instead',
        severity: 'warning',
      },
    };
  }
  return { eventData };
}

/** Decode HTML entities in a plain-text string without interpreting markup. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return cheerio.load(`<i>${text.replace(/</g, '&lt;')}</i>`, null, false).text();
}

/** Convert a Bevy description (HTML) to plain text with paragraph and list breaks. */
export function htmlToText(html: string): string {
  const $ = cheerio.load(html, null, false);
  $('script, style').remove();
  $('br').replaceWith('\n');
  $('li').prepend('- ').append('\n');
  $('p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol, div, table').append('\n\n');
  return $.root()
    .text()
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function offsetMinutes(iso: string): number | undefined {
  const match = /(Z|([+-])(\d{2}):(\d{2}))$/.exec(iso);
  if (!match) return undefined;
  if (match[1] === 'Z') return 0;
  const minutes = Number(match[3]) * 60 + Number(match[4]);
  return match[2] === '-' ? -minutes : minutes;
}

function zoneOffsetMinutes(timeZone: string, instant: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const local = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return Math.round((local - Math.floor(instant / 1000) * 1000) / 60000);
}

/** Whether a zone gives the same UTC offset as the ISO timestamp at that instant. */
function offsetMatchesZone(iso: string, timeZone: string): boolean {
  const offset = offsetMinutes(iso);
  const instant = Date.parse(iso);
  if (offset === undefined || Number.isNaN(instant)) return true;
  return zoneOffsetMinutes(timeZone, instant) === offset;
}

function isPlaceholder(value: string | undefined): boolean {
  return !value || PLACEHOLDER_VENUE.test(value);
}

function audienceMode(value: unknown): Mode | undefined {
  switch (typeof value === 'string' ? value.trim().toUpperCase() : '') {
    case 'IN_PERSON':
      return 'physical';
    case 'VIRTUAL':
      return 'virtual';
    case 'HYBRID':
      return 'hybrid';
    default:
      return undefined;
  }
}

function schemaMode(value: unknown): Mode | undefined {
  const raw = safeTrim(value);
  if (!raw) return undefined;
  if (/mixed/i.test(raw)) return 'hybrid';
  if (/online/i.test(raw)) return 'virtual';
  if (/offline/i.test(raw)) return 'physical';
  return undefined;
}

function firstRecord(value: unknown): Record<string, unknown> | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return isRecord(first) ? first : undefined;
}

function excerpt(value: string): string {
  return value.slice(0, EXCERPT_LIMIT);
}

/** The single JSON-LD Event on the page, when there is exactly one. */
function readJsonLdEvent(html: string, url: string): Record<string, unknown> | undefined {
  try {
    const { events } = discoverSchemaOrgEvents(html, url);
    return events.length === 1 ? events[0].node : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonLdFallback(html: string, url: string, issues: Issue[]): Extraction {
  const extraction = parseSchemaOrg(html, url);
  if (
    !extraction ||
    extraction.eventCount === 0 ||
    Object.keys(extraction.candidate).length === 0
  ) {
    return {
      candidate: {},
      issues: [...issues, ...(extraction?.issues ?? [])],
      evidence: [],
      eventCount: 0,
    };
  }
  const { candidate, evidence } = extraction;
  const extra: Issue[] = [];

  // Bevy bakes HTML entities into JSON-LD text, for example "Sync &amp; Sip".
  if (candidate.title) {
    const decoded = decodeEntities(candidate.title);
    if (decoded !== candidate.title) {
      candidate.title = decoded;
      for (const item of evidence) if (item.path === '/title') item.excerpt = excerpt(decoded);
    }
  }
  if (candidate.description) {
    const decoded = decodeEntities(candidate.description);
    if (decoded !== candidate.description) candidate.description = decoded;
    // The JSON-LD description is cut to roughly 120 characters.
    if (/(?:\.{3}|…)$/.test(decoded) && decoded.length <= 130) {
      extra.push({
        code: 'truncated_description',
        path: '/description',
        message: 'The JSON-LD description looks truncated; the full text is in the hydration data',
        severity: 'warning',
      });
    }
  }
  return {
    candidate,
    issues: [...issues, ...extraction.issues, ...extra],
    evidence,
    eventCount: extraction.eventCount,
  };
}

/**
 * Parse Bevy event HTML into an event candidate. `eventCount` is 0 when the page carries neither
 * usable hydration data nor a JSON-LD event, so a caller can decline the page.
 */
export function parseBevy(html: string, url: string): Extraction {
  const pageUrlCheck = validateAndResolveUrl(url, url);
  const pageUrl = pageUrlCheck.valid ? pageUrlCheck.url : url;
  const issues: Issue[] = [];

  const hydration = readEventData(html);
  if (!('eventData' in hydration)) {
    if (hydration.issue) issues.push(hydration.issue);
    return parseJsonLdFallback(html, pageUrl, issues);
  }
  const data = hydration.eventData;

  if (data.is_hidden === true) {
    return {
      candidate: {},
      issues: [
        {
          code: 'event_hidden',
          path: '',
          message: 'Bevy marks this event as hidden',
          severity: 'blocking',
        },
      ],
      evidence: [],
      eventCount: 1,
    };
  }

  const evidence: FieldEvidence[] = [];
  const candidate: Candidate = {};
  const ld = readJsonLdEvent(html, pageUrl);

  const addEvidence = (path: string, locator: string, value: string) => {
    evidence.push({
      path,
      sourceIndex: 0,
      locator,
      excerpt: excerpt(value),
      method: 'structured',
    });
  };
  const field = (name: string) => `__NEXT_DATA__:eventData.${name}`;
  const sameHostUrl = (name: string): string | undefined => {
    const raw = safeTrim(data[name]);
    if (!raw) return undefined;
    const check = validateAndResolveUrl(raw, pageUrl);
    if (!check.valid || new URL(check.url).hostname !== new URL(pageUrl).hostname) return undefined;
    return check.url;
  };

  const urlClaim = sameHostUrl('url');
  candidate.url = urlClaim ?? pageUrl;
  addEvidence('/url', urlClaim ? field('url') : 'page URL', candidate.url);

  const title = safeTrim(data.title);
  if (title) {
    candidate.title = title;
    addEvidence('/title', field('title'), title);
  }

  const descriptionHtml = safeTrim(data.description);
  const shortHtml = safeTrim(data.description_short);
  const description = htmlToText(descriptionHtml ?? '') || htmlToText(shortHtml ?? '');
  if (description) {
    candidate.description = description;
    const name =
      descriptionHtml && htmlToText(descriptionHtml) ? 'description' : 'description_short';
    addEvidence('/description', field(name), description);
  }

  const startField = safeTrim(data.start_date_iso) ? 'start_date_iso' : 'start_date';
  const endField = safeTrim(data.end_date_iso) ? 'end_date_iso' : 'end_date';
  const startsAt = parseDateTime(
    data[startField],
    'starts_at',
    evidence,
    issues,
    field(startField),
  );
  const endsAt = parseDateTime(data[endField], 'ends_at', evidence, issues, field(endField));
  if (startsAt) candidate.starts_at = startsAt;
  if (endsAt) candidate.ends_at = endsAt;
  if (!startsAt && !issues.some((i) => i.path === '/starts_at')) {
    issues.push({
      code: 'missing_starts_at',
      path: '/starts_at',
      message: 'Event starts_at is missing',
      severity: 'warning',
    });
  }
  if (!endsAt && !issues.some((i) => i.path === '/ends_at')) {
    issues.push({
      code: 'missing_end_time',
      path: '/ends_at',
      message: 'The source has no end time',
      severity: 'warning',
    });
  }

  const zone = safeTrim(data.event_timezone);
  if (zone) {
    if (!isValidTimeZone(zone)) {
      issues.push({
        code: 'invalid_timezone',
        path: '/time_zone',
        message: `Invalid IANA timezone identifier: ${zone}`,
        severity: 'warning',
        params: { timezone: zone },
      });
    } else if (
      [startsAt, endsAt].some((value) => value !== undefined && !offsetMatchesZone(value, zone))
    ) {
      issues.push({
        code: 'timezone_offset_mismatch',
        path: '/time_zone',
        message: `The offset in the event times does not match ${zone}; the time zone was left unset`,
        severity: 'warning',
        params: { timezone: zone },
      });
    } else {
      candidate.time_zone = zone;
      addEvidence('/time_zone', field('event_timezone'), zone);
    }
  }

  const cancelled = /eventcancelled/i.test(safeTrim(ld?.eventStatus) ?? '');
  candidate.status = cancelled ? 'cancelled' : 'scheduled';
  if (cancelled) addEvidence('/status', 'application/ld+json:eventStatus', String(ld?.eventStatus));

  const location = mapLocation(data, ld, candidate.url, issues, evidence);
  if (location) candidate.location = location;

  const chapter = safeTrim(data.chapter_title);
  const ldOrganizer = firstRecord(ld?.organizer);
  const organizerName = chapter ?? safeTrim(ldOrganizer?.name);
  if (organizerName) {
    const organizer: NonNullable<Candidate['organizer']> = { name: decodeEntities(organizerName) };
    const rawUrl = chapter ? data.chapter_url : ldOrganizer?.url;
    const check = validateAndResolveUrl(rawUrl, pageUrl);
    if (check.valid) organizer.url = check.url;
    candidate.organizer = organizer;
    addEvidence(
      '/organizer',
      chapter ? field('chapter_title') : 'application/ld+json:organizer',
      organizerName,
    );
  }

  const imageSource = ['picture', 'event_banner', 'banner']
    .map((name) => ({ name, check: validateAndResolveUrl(data[name], pageUrl) }))
    .find((item) => item.check.valid);
  if (imageSource?.check.valid) {
    candidate.image = { url: imageSource.check.url };
    addEvidence('/image', field(imageSource.name), imageSource.check.url);
  }

  if (Array.isArray(data.tags)) {
    const tags = data.tags.map((tag) => safeTrim(tag)).filter((tag): tag is string => !!tag);
    if (tags.length > 0) {
      candidate.tags = tags;
      addEvidence('/tags', field('tags'), tags.join(', '));
    }
  }

  const shortLink = sameHostUrl('static_url');
  if (shortLink && shortLink !== candidate.url) {
    candidate.same_as = [shortLink];
    addEvidence('/same_as', field('static_url'), shortLink);
  }

  const ticket = mapTicket(data, ld, candidate.url, pageUrl, evidence);
  candidate.tickets = [ticket];

  return { candidate, issues, evidence, eventCount: 1 };
}

/** Bevy's own `/e/<code>/` short link points at the event page, not at a meeting. */
function isBevyShortLink(raw: string, pageUrl: string, data: Record<string, unknown>): boolean {
  const check = validateAndResolveUrl(raw, pageUrl);
  if (!check.valid) return false;
  const link = new URL(check.url);
  const staticUrl = validateAndResolveUrl(data.static_url, pageUrl);
  return (
    (link.hostname === new URL(pageUrl).hostname && SHORT_LINK_PATH.test(link.pathname)) ||
    (staticUrl.valid && staticUrl.url === check.url)
  );
}

function mapLocation(
  data: Record<string, unknown>,
  ld: Record<string, unknown> | undefined,
  eventUrl: string,
  issues: Issue[],
  evidence: FieldEvidence[],
): Candidate['location'] | undefined {
  const field = (name: string) => `__NEXT_DATA__:eventData.${name}`;
  const warn = (code: string, message: string, params?: Record<string, unknown>) =>
    issues.push({ code, path: '/location', message, severity: 'warning', params });

  const audience = audienceMode(data.audience_type);
  const structured = schemaMode(ld?.eventAttendanceMode);
  const flag = typeof data.is_virtual_event === 'boolean' ? data.is_virtual_event : undefined;

  const venueName = safeTrim(data.venue_name);
  const venueStreet = safeTrim(data.venue_address);
  const hasVenue = !isPlaceholder(venueName) || (!venueName && !isPlaceholder(venueStreet));

  let joinField: string | undefined;
  let joinUrl: string | undefined;
  for (const name of ['join_virtual_event_url', 'virtual_venue_link']) {
    const raw = safeTrim(data[name]);
    if (!raw || isBevyShortLink(raw, eventUrl, data)) continue;
    const check = validateAndResolveUrl(raw, eventUrl);
    if (!check.valid) continue;
    joinField = name;
    joinUrl = check.url;
    break;
  }

  if (audience && structured && audience !== structured) {
    warn(
      'attendance_mode_conflict',
      `The audience type (${String(data.audience_type)}) and the JSON-LD attendance mode disagree; the location was left unset`,
      { audience_type: data.audience_type, eventAttendanceMode: ld?.eventAttendanceMode },
    );
    return undefined;
  }

  let mode = audience ?? structured;
  if (!mode) {
    if (hasVenue && joinUrl) mode = 'hybrid';
    else if (joinUrl) mode = 'virtual';
    else if (hasVenue) mode = 'physical';
    else if (flag === true) mode = 'virtual';
  }
  if (!mode) {
    warn(
      'unknown_attendance_mode',
      'Neither the audience type nor the page data states how to attend',
    );
    return undefined;
  }

  // is_virtual_event is unreliable: ignore it only when the audience type and JSON-LD agree.
  if (flag !== undefined && (flag ? mode === 'physical' : mode === 'virtual')) {
    const corroborated = audience !== undefined && audience === structured;
    warn(
      'virtual_flag_mismatch',
      corroborated
        ? `is_virtual_event (${flag}) disagrees with the audience type and JSON-LD attendance mode, which agree; it was ignored`
        : `is_virtual_event (${flag}) disagrees with the audience type (${String(data.audience_type)}); the location was left unset`,
      { is_virtual_event: flag, audience_type: data.audience_type },
    );
    if (!corroborated) return undefined;
  }

  if (hasVenue && joinUrl) mode = 'hybrid';

  const location: NonNullable<Candidate['location']> = { type: mode };

  if (mode !== 'virtual') {
    const physical: NonNullable<NonNullable<Candidate['location']>['physical']> = {};
    if (hasVenue) {
      physical.status = 'confirmed';
      if (!isPlaceholder(venueName)) physical.name = venueName;
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: field(venueName ? 'venue_name' : 'venue_address'),
        excerpt: excerpt(venueName ?? venueStreet ?? ''),
        method: 'structured',
      });
    } else {
      physical.status = 'to_be_announced';
      warn('venue_to_be_announced', 'The venue is not announced yet', {
        venue_name: data.venue_name ?? null,
      });
    }
    const address: Record<string, string> = {};
    const parts: [string, string | undefined][] = [
      ['street', venueStreet],
      ['locality', safeTrim(data.venue_city)],
      ['region', safeTrim(data.venue_state)],
      ['postal_code', safeTrim(data.venue_zip_code)],
    ];
    for (const [key, value] of parts) if (!isPlaceholder(value)) address[key] = value as string;
    const ldAddress = firstRecord(firstRecord(ld?.location)?.address);
    const country = safeTrim(ldAddress?.addressCountry);
    if (country && Object.keys(address).length > 0) address.country = country;
    if (Object.keys(address).length > 0) physical.address = address;
    location.physical = physical;
  }

  if (mode !== 'physical') {
    if (joinUrl) {
      location.virtual = { url: joinUrl };
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: field(joinField as string),
        excerpt: excerpt(joinUrl),
        method: 'structured',
      });
    } else {
      issues.push({
        code: 'missing_virtual_access_info',
        path: '/location/virtual/url',
        message: 'Online attendance has no explicit access-information URL.',
        severity: 'blocking',
      });
      location.virtual = { status: 'to_be_announced' };
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: field('audience_type'),
        excerpt: excerpt(String(data.audience_type ?? '')),
        method: 'structured',
      });
    }
  }
  return location;
}

function mapTicket(
  data: Record<string, unknown>,
  ld: Record<string, unknown> | undefined,
  eventUrl: string,
  pageUrl: string,
  evidence: FieldEvidence[],
): NonNullable<Candidate['tickets']>[number] {
  const name = safeTrim(data.event_type_title) ?? 'Admission';
  const ticket: NonNullable<Candidate['tickets']>[number] = {
    id: data.id !== undefined && data.id !== null ? `bevy-${String(data.id)}` : 'ticket-1',
    name,
    url: eventUrl,
  };
  evidence.push({
    path: '/tickets',
    sourceIndex: 0,
    locator: '__NEXT_DATA__:eventData.event_type_title',
    excerpt: excerpt(name),
    method: 'structured',
  });

  if (data.use_external_ticketing === true) {
    const check = validateAndResolveUrl(data.custom_tickets_url, pageUrl);
    if (check.valid) {
      ticket.url = check.url;
      evidence.push({
        path: '/tickets/0/url',
        sourceIndex: 0,
        locator: '__NEXT_DATA__:eventData.custom_tickets_url',
        excerpt: excerpt(check.url),
        method: 'structured',
      });
    }
  }

  const offer = firstRecord(ld?.offers);
  const rawPrice = offer?.price;
  let amount: string | undefined;
  if (typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice >= 0) {
    amount = String(rawPrice);
  } else if (typeof rawPrice === 'string' && /^\d+(\.\d+)?$/.test(rawPrice.trim())) {
    amount = rawPrice.trim();
  }
  const currency = (safeTrim(offer?.priceCurrency) ?? safeTrim(data.currency))?.toUpperCase();
  if (amount !== undefined && currency && /^[A-Z]{3}$/.test(currency)) {
    ticket.price = { amount, currency };
    evidence.push({
      path: '/tickets/0/price',
      sourceIndex: 0,
      locator: 'application/ld+json:offers.price',
      excerpt: `${amount} ${currency}`,
      method: 'structured',
    });
  }
  return ticket;
}
