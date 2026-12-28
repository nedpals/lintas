/**
 * Pure Schema.org JSON-LD Event parser and OpenAjang field converter.
 *
 * Responsibilities:
 * - JSON-LD script discovery, depth limiting, and same-document @id reference resolution.
 * - Event candidate indexing, deduplication, and disambiguation.
 * - Mapping Schema.org Event fields to OpenAjang candidate representations.
 * - Strict URL validation, decimal price preservation, and lifecycle status tracking.
 *
 * References:
 * - Schema.org Event specification (https://schema.org/Event)
 */

import * as cheerio from 'cheerio';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import type { Candidate, Extraction, FieldEvidence, Issue } from './types.js';

/**
 * Explicit known set of Schema.org Event types.
 * Accepts real event subtypes, not generic collections like EventSeries or EventAttendanceMode.
 */
export const SCHEMA_EVENT_SUBTYPES = new Set([
  'Event',
  'BusinessEvent',
  'ChildrensEvent',
  'ComedyEvent',
  'CourseInstance',
  'DanceEvent',
  'DeliveryEvent',
  'EducationEvent',
  'ExhibitionEvent',
  'Festival',
  'FoodEvent',
  'Hackathon',
  'LiteraryEvent',
  'MusicEvent',
  'PublicationEvent',
  'SaleEvent',
  'ScreeningEvent',
  'SocialEvent',
  'SportsEvent',
  'TheaterEvent',
  'VisualArtsEvent',
]);

export const MAX_JSONLD_TRAVERSAL_DEPTH = 64;

export interface RawEventCandidate {
  node: Record<string, unknown>;
  scriptIndex: number;
  jsonPointer: string;
}

export interface DiscoveredSchemaOrgEvents {
  events: RawEventCandidate[];
  idMap: Map<string, Record<string, unknown>>;
  issues: Issue[];
  canonicalLink?: string;
}

export interface SchemaOrgOptions {
  /** Target page URL for resolving relative links and identifying matches. */
  targetUrl?: string;
  /** Explicit canonical link if known (e.g. from <link rel="canonical">). */
  canonicalLink?: string;
  /** Custom canonical URL validator. */
  validateCanonicalUrl?: (
    claimedUrl: string,
    baseUrl: string,
  ) => { valid: true; url: string } | { valid: false; reason: string };
  /** Fallback URL if candidate has no valid canonical URL. */
  fallbackCanonicalUrl?: string;
  /** Override canonical URL and ID directly (e.g. Facebook target isolation). */
  overrideIdentity?: {
    url?: string;
    id?: string;
  };
  /**
   * Custom event selection hook.
   * Return null if the event is rejected (e.g. Facebook rejecting non-matching singleton event).
   * Return { selected, eventCount, issues } to control the chosen event.
   */
  selectEvent?: (
    events: RawEventCandidate[],
    context: {
      targetUrl: string;
      canonicalLink?: string;
      idMap: Map<string, Record<string, unknown>>;
    },
  ) => {
    selected?: RawEventCandidate;
    eventCount: number;
    issues?: Issue[];
  } | null;
}

export const schemaOrgOptionsSchema = z.strictObject({
  targetUrl: z.string().optional(),
  canonicalLink: z.string().optional(),
  validateCanonicalUrl: z
    .custom<SchemaOrgOptions['validateCanonicalUrl']>((value) => typeof value === 'function')
    .optional(),
  fallbackCanonicalUrl: z.string().optional(),
  overrideIdentity: z
    .strictObject({
      url: z.string().optional(),
      id: z.string().optional(),
    })
    .optional(),
  selectEvent: z
    .custom<SchemaOrgOptions['selectEvent']>((value) => typeof value === 'function')
    .optional(),
});

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeTrim(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

export function stripHtml(input: string): string {
  return input
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || /^[+-]/.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value.trim() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and resolve metadata URLs against the page URL.
 * Only public-looking HTTP/HTTPS URLs without credentials or non-standard ports are permitted.
 */
export function validateAndResolveUrl(
  rawUrl: unknown,
  baseUrl: string,
  options?: { preserveHash?: boolean },
): { valid: true; url: string } | { valid: false; reason: string } {
  if (typeof rawUrl !== 'string') {
    return { valid: false, reason: 'URL must be a string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: 'URL cannot be empty' };
  }
  if (/^javascript:/i.test(trimmed) || /^data:/i.test(trimmed) || /^file:/i.test(trimmed)) {
    return { valid: false, reason: `Disallowed URL scheme in "${trimmed}"` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return { valid: false, reason: `Unparseable URL: "${trimmed}"` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `Unsupported scheme "${parsed.protocol}". Only HTTP and HTTPS are allowed.`,
    };
  }

  if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(trimmed)) {
    return { valid: false, reason: 'URLs containing credentials are not allowed.' };
  }

  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return { valid: false, reason: `Non-default port "${parsed.port}" is not allowed.` };
  }

  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (!host) {
    return { valid: false, reason: 'URL hostname is empty' };
  }

  if (host === 'localhost' || /\.(localhost|local|internal|lan|onion|test|invalid)$/i.test(host)) {
    return { valid: false, reason: `Private or reserved host "${host}" is not allowed.` };
  }

  if (ipaddr.isValid(host)) {
    try {
      const parsedIp = ipaddr.process(host);
      if (parsedIp.range() !== 'unicast') {
        return { valid: false, reason: `IP address "${host}" is non-public (${parsedIp.range()})` };
      }
      if (parsedIp.kind() === 'ipv6') {
        const ipv6 = parsedIp as ipaddr.IPv6;
        if (!ipv6.match(ipaddr.parseCIDR('2000::/3'))) {
          return { valid: false, reason: `IPv6 "${host}" is outside global unicast 2000::/3` };
        }
      }
    } catch {
      return { valid: false, reason: `Invalid IP address "${host}"` };
    }
  }

  if (!options?.preserveHash) {
    parsed.hash = '';
  }
  return { valid: true, url: parsed.toString() };
}

export function normalizeSchemaTypes(type: unknown): string[] {
  if (typeof type === 'string') {
    return [type.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '')];
  }
  if (Array.isArray(type)) {
    return type
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, ''));
  }
  return [];
}

export function isKnownEventType(type: unknown): boolean {
  const normalized = normalizeSchemaTypes(type);
  return normalized.some((t) => SCHEMA_EVENT_SUBTYPES.has(t));
}

/**
 * Preserve date and timestamp precision. Keep offsetless clock times
 * for review without converting them to UTC or date-only values.
 */
export function parseDateTime(
  value: unknown,
  fieldName: 'starts_at' | 'ends_at',
  evidence: FieldEvidence[],
  issues: Issue[],
  locator: string,
): string | undefined {
  const raw = safeTrim(value);
  if (!raw) return undefined;

  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const hasOffset = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(
    raw,
  );
  const isOffsetlessDateTime = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?$/.test(raw);

  if (isOffsetlessDateTime) {
    issues.push({
      code: 'offsetless_datetime',
      path: `/${fieldName}`,
      message: `${fieldName} contains clock time without timezone offset (${raw})`,
      severity: 'warning',
      params: { raw },
    });
    evidence.push({
      path: `/${fieldName}`,
      sourceIndex: 0,
      locator,
      excerpt: raw,
      method: 'structured',
    });
    return raw;
  }

  if (isDateOnly || hasOffset) {
    evidence.push({
      path: `/${fieldName}`,
      sourceIndex: 0,
      locator,
      excerpt: raw,
      method: 'structured',
    });
    return raw;
  }

  issues.push({
    code: 'invalid_datetime_format',
    path: `/${fieldName}`,
    message: `${fieldName} has invalid format: ${raw}`,
    severity: 'blocking',
    params: { raw },
  });
  return undefined;
}

export function parseDateTimeOnly(value: unknown): string | undefined {
  const raw = safeTrim(value);
  if (!raw) return undefined;
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const hasOffset = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(
    raw,
  );
  const isOffsetlessDateTime = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?$/.test(raw);
  if (isDateOnly || hasOffset || isOffsetlessDateTime) {
    return raw;
  }
  return undefined;
}

/**
 * Resolve same-document @id references safely with bounded depth and cycle guards.
 */
export function resolveReference(
  val: unknown,
  idMap: Map<string, Record<string, unknown>>,
  pageUrl: string,
  depth = 0,
  visited = new Set<string>(),
): unknown {
  if (depth > 10 || !isRecord(val)) return val;
  const rawId = safeTrim(val['@id']);
  if (!rawId) return val;

  if (visited.has(rawId)) {
    return val;
  }

  let target = idMap.get(rawId);
  if (!target) {
    if (rawId.startsWith('#')) {
      target = idMap.get(pageUrl + rawId);
    } else if (rawId.startsWith(`${pageUrl}#`)) {
      target = idMap.get(rawId.slice(pageUrl.length));
    }
  }

  if (!target) return val;

  visited.add(rawId);
  const resolved = { ...target, ...val };
  return resolveReference(resolved, idMap, pageUrl, depth + 1, visited);
}

export function normalizeMatchUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    const pathname =
      parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
    return `${parsed.protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
}

/**
 * Parse schema.org location structure, preserving physical Place and VirtualLocation.
 * A venue name or URL alone does not prove physical attendance.
 */
export function parseSchemaLocation(
  event: Record<string, unknown>,
  pageUrl: string,
  idMap: Map<string, Record<string, unknown>>,
  evidence: FieldEvidence[],
  issues: Issue[],
  baseLocator: string,
): Candidate['location'] | undefined {
  const attendanceModeRaw = safeTrim(event.eventAttendanceMode) || '';
  const isOnlineMode = /onlineeventattendancemode/i.test(attendanceModeRaw);
  const isOfflineMode = /offlineeventattendancemode/i.test(attendanceModeRaw);
  const isMixedMode = /mixedeventattendancemode/i.test(attendanceModeRaw);

  const rawLocation = event.location;
  const items: unknown[] = Array.isArray(rawLocation)
    ? rawLocation
    : rawLocation !== undefined && rawLocation !== null
      ? [rawLocation]
      : [];

  let physicalCandidate: NonNullable<Candidate['location']>['physical'] | undefined;
  let virtualCandidate: NonNullable<Candidate['location']>['virtual'] | undefined;

  for (let i = 0; i < items.length; i++) {
    const resolvedItem = resolveReference(items[i], idMap, pageUrl);
    const itemLocator = `${baseLocator}.location${items.length > 1 ? `[${i}]` : ''}`;

    if (isRecord(resolvedItem)) {
      const types = normalizeSchemaTypes(resolvedItem['@type']);
      const isExplicitVirtual = types.includes('VirtualLocation');
      const isExplicitPlace = types.includes('Place');
      const address = resolveReference(resolvedItem.address, idMap, pageUrl);
      const geo = resolveReference(resolvedItem.geo, idMap, pageUrl);
      const hasAddress =
        Boolean(safeTrim(address)) ||
        (isRecord(address) &&
          [
            'streetAddress',
            'addressLocality',
            'addressRegion',
            'postalCode',
            'addressCountry',
          ].some((key) => safeTrim(address[key])));
      const hasGeo =
        isRecord(geo) &&
        geo.latitude != null &&
        geo.longitude != null &&
        geo.latitude !== '' &&
        geo.longitude !== '' &&
        Number.isFinite(Number(geo.latitude)) &&
        Number.isFinite(Number(geo.longitude));
      const hasAddressOrGeo = hasAddress || hasGeo;

      const isVirtual = isExplicitVirtual || (isOnlineMode && !isExplicitPlace && !hasAddressOrGeo);
      const isPhysical =
        !isExplicitVirtual && (isExplicitPlace || hasAddressOrGeo || isOfflineMode);

      if (!isVirtual && !isPhysical && !isOnlineMode && !isOfflineMode) {
        // Unknown object without place/address/geo or virtual marker
        continue;
      }

      if (isVirtual && !virtualCandidate) {
        const rawVUrl = safeTrim(resolvedItem.url);
        let vUrl: string | undefined;
        if (rawVUrl) {
          const check = validateAndResolveUrl(rawVUrl, pageUrl);
          if (check.valid) {
            vUrl = check.url;
          } else {
            issues.push({
              code: 'unsafe_url_claim',
              path: '/location/virtual/url',
              message: `Rejected unsafe virtual location URL: ${check.reason}`,
              severity: 'blocking',
              params: { url: rawVUrl },
            });
          }
        }

        const virtual: NonNullable<Candidate['location']>['virtual'] = vUrl
          ? { url: vUrl }
          : { status: 'to_be_announced' };
        if (!vUrl) {
          issues.push({
            code: 'missing_virtual_access_info',
            path: '/location/virtual/url',
            message: 'Virtual location has no explicit access-information URL.',
            severity: 'blocking',
          });
        }
        const name = safeTrim(resolvedItem.name);
        if (name) {
          if (/zoom/i.test(name)) virtual.platform = 'Zoom';
          else if (/meet/i.test(name)) virtual.platform = 'Google Meet';
          else if (/teams/i.test(name)) virtual.platform = 'Microsoft Teams';
          else virtual.instructions = name;
        }
        virtualCandidate = virtual;
        evidence.push({
          path: '/location',
          sourceIndex: 0,
          locator: itemLocator,
          excerpt: vUrl ?? name ?? 'to_be_announced',
          method: 'structured',
        });
      }

      if (isPhysical && !physicalCandidate) {
        const physical: NonNullable<Candidate['location']>['physical'] = {};
        const name = safeTrim(resolvedItem.name);
        if (name) {
          physical.name = name;
          physical.status = 'confirmed';
        } else {
          // A physical location without a name is kept, with its status set to to_be_announced.
          physical.status = 'to_be_announced';
        }

        // A Place URL is physical metadata, not proof of online attendance.
        const rawPlaceUrl = safeTrim(resolvedItem.url);
        if (rawPlaceUrl) {
          const check = validateAndResolveUrl(rawPlaceUrl, pageUrl);
          if (check.valid) {
            physical.url = check.url;
          }
        }

        if (resolvedItem.address) {
          const resolvedAddress = resolveReference(resolvedItem.address, idMap, pageUrl);
          if (typeof resolvedAddress === 'string' && resolvedAddress.trim()) {
            physical.address = { street: resolvedAddress.trim() };
          } else if (isRecord(resolvedAddress)) {
            const addressDict: Record<string, string> = {};
            const street = safeTrim(resolvedAddress.streetAddress);
            if (street) addressDict.street = street;
            const locality = safeTrim(resolvedAddress.addressLocality);
            if (locality) addressDict.locality = locality;
            const region = safeTrim(resolvedAddress.addressRegion);
            if (region) addressDict.region = region;
            const postal = safeTrim(resolvedAddress.postalCode);
            if (postal) addressDict.postal_code = postal;
            const country = safeTrim(resolvedAddress.addressCountry)?.toUpperCase();
            if (country && /^[A-Z]{2}$/.test(country)) addressDict.country = country;
            if (Object.keys(addressDict).length > 0) physical.address = addressDict;
          }
        }

        if (resolvedItem.geo) {
          const geo = resolveReference(resolvedItem.geo, idMap, pageUrl);
          if (isRecord(geo)) {
            const lat =
              geo.latitude === null || geo.latitude === undefined || geo.latitude === ''
                ? Number.NaN
                : Number(geo.latitude);
            const lon =
              geo.longitude === null || geo.longitude === undefined || geo.longitude === ''
                ? Number.NaN
                : Number(geo.longitude);
            if (
              !Number.isNaN(lat) &&
              !Number.isNaN(lon) &&
              lat >= -90 &&
              lat <= 90 &&
              lon >= -180 &&
              lon <= 180
            ) {
              physical.coordinates = { latitude: lat, longitude: lon };
            }
          }
        }

        physicalCandidate = physical;
        evidence.push({
          path: '/location',
          sourceIndex: 0,
          locator: itemLocator,
          excerpt: name || 'physical',
          method: 'structured',
        });
      }
    } else if (typeof resolvedItem === 'string' && resolvedItem.trim()) {
      if (isOnlineMode) {
        if (!virtualCandidate) {
          const check = /^(?:https?:\/\/|\/|\.\.?\/|#)/i.test(resolvedItem.trim())
            ? validateAndResolveUrl(resolvedItem.trim(), pageUrl)
            : { valid: false as const, reason: 'A venue label is not an access URL.' };
          if (check.valid) {
            virtualCandidate = { url: check.url };
          } else {
            issues.push({
              code: 'missing_virtual_access_info',
              path: '/location/virtual/url',
              message: 'Online attendance has no explicit access-information URL.',
              severity: 'blocking',
            });
            virtualCandidate = { status: 'to_be_announced' };
          }
          evidence.push({
            path: '/location',
            sourceIndex: 0,
            locator: itemLocator,
            excerpt: resolvedItem.trim(),
            method: 'structured',
          });
        }
      } else if (isOfflineMode) {
        if (!physicalCandidate) {
          physicalCandidate = {
            name: resolvedItem.trim(),
            status: 'confirmed',
          };
          evidence.push({
            path: '/location',
            sourceIndex: 0,
            locator: itemLocator,
            excerpt: resolvedItem.trim(),
            method: 'structured',
          });
        }
      }
    }
  }

  if (!physicalCandidate && isOfflineMode) {
    physicalCandidate = { status: 'to_be_announced' };
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: `${baseLocator}.eventAttendanceMode`,
      excerpt: attendanceModeRaw,
      method: 'structured',
    });
  }

  if (!virtualCandidate && isOnlineMode) {
    issues.push({
      code: 'missing_virtual_access_info',
      path: '/location/virtual/url',
      message: 'Online attendance has no explicit access-information URL.',
      severity: 'blocking',
    });
    virtualCandidate = { status: 'to_be_announced' };
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: `${baseLocator}.eventAttendanceMode`,
      excerpt: attendanceModeRaw,
      method: 'structured',
    });
  }

  const isHybrid = isMixedMode || (Boolean(physicalCandidate) && Boolean(virtualCandidate));

  if (isHybrid) {
    const physical = physicalCandidate || { status: 'to_be_announced' };
    if (!virtualCandidate?.url) {
      issues.push({
        code: 'missing_virtual_access_info',
        path: '/location/virtual/url',
        message: 'Hybrid attendance has no explicit virtual access-information URL.',
        severity: 'blocking',
      });
    }
    const virtual = virtualCandidate || { status: 'to_be_announced' };
    return { type: 'hybrid', physical, virtual };
  }

  if (isOnlineMode || (virtualCandidate && !physicalCandidate)) {
    return { type: 'virtual', virtual: virtualCandidate || { status: 'to_be_announced' } };
  }

  if (isOfflineMode || (physicalCandidate && !virtualCandidate)) {
    return { type: 'physical', physical: physicalCandidate || { status: 'to_be_announced' } };
  }

  issues.push({
    code: 'unknown_attendance_mode',
    path: '/location',
    message: 'Unknown attendance mode or venue details in JSON-LD',
    severity: 'warning',
  });
  return undefined;
}

/**
 * Parse schema.org offers into tickets with decimal prices. Registration is never inferred.
 */
export function parseOffers(
  rawOffers: unknown,
  pageUrl: string,
  idMap: Map<string, Record<string, unknown>>,
  evidence: FieldEvidence[],
  baseLocator: string,
): Candidate['tickets'] | undefined {
  const resolved = resolveReference(rawOffers, idMap, pageUrl);
  const items: unknown[] = Array.isArray(resolved)
    ? resolved
    : resolved !== undefined && resolved !== null
      ? [resolved]
      : [];

  const tickets: NonNullable<Candidate['tickets']> = [];

  for (let i = 0; i < items.length; i++) {
    const offer = resolveReference(items[i], idMap, pageUrl);
    if (!isRecord(offer)) continue;
    if (normalizeSchemaTypes(offer['@type']).includes('AggregateOffer')) continue;
    if (!['name', 'url', 'price', 'availability'].some((key) => offer[key] !== undefined)) continue;

    const ticketId = safeTrim(offer['@id']) || safeTrim(offer.url) || `ticket-${i + 1}`;
    const name = safeTrim(offer.name) || safeTrim(offer.category) || 'Admission';
    const ticket: NonNullable<Candidate['tickets']>[number] = {
      id: ticketId,
      name,
    };

    const desc = safeTrim(offer.description);
    if (desc) ticket.description = desc;

    const rawUrl = safeTrim(offer.url);
    if (rawUrl) {
      const check = validateAndResolveUrl(rawUrl, pageUrl);
      if (check.valid) ticket.url = check.url;
    }

    // Keep decimal price strings as given, without rounding.
    const rawPrice = offer.price;
    const rawCurrency = safeTrim(offer.priceCurrency)?.toUpperCase();

    if (
      rawPrice !== undefined &&
      rawPrice !== null &&
      rawCurrency &&
      /^[A-Z]{3}$/.test(rawCurrency)
    ) {
      let amountStr: string | undefined;
      if (typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice >= 0) {
        amountStr = String(rawPrice);
      } else if (typeof rawPrice === 'string' && /^\d+(\.\d+)?$/.test(rawPrice.trim())) {
        amountStr = rawPrice.trim();
      }
      if (amountStr !== undefined && /^\d+(\.\d+)?$/.test(amountStr)) {
        ticket.price = { amount: amountStr, currency: rawCurrency };
      }
    }

    const rawAvail = safeTrim(offer.availability);
    if (rawAvail) {
      if (/instock/i.test(rawAvail)) ticket.availability = 'available';
      else if (/soldout/i.test(rawAvail)) ticket.availability = 'sold_out';
      else if (/limitedavailability/i.test(rawAvail)) ticket.availability = 'limited';
      else if (/outofstock/i.test(rawAvail)) ticket.availability = 'unavailable';
      else ticket.availability = 'unknown';
    }

    const salesStart = parseDateTimeOnly(offer.validFrom);
    if (salesStart) ticket.sales_start = salesStart;
    const salesEnd = parseDateTimeOnly(offer.validThrough);
    if (salesEnd) ticket.sales_end = salesEnd;

    tickets.push(ticket);
  }

  if (tickets.length > 0) {
    evidence.push({
      path: '/tickets',
      sourceIndex: 0,
      locator: `${baseLocator}.offers`,
      excerpt: JSON.stringify(rawOffers).slice(0, 500),
      method: 'structured',
    });
    return tickets;
  }
  return undefined;
}

/**
 * Extract image metadata from object, array, or string.
 */
export function parseImage(
  rawImage: unknown,
  pageUrl: string,
  idMap: Map<string, Record<string, unknown>>,
  evidence: FieldEvidence[],
  baseLocator: string,
): Candidate['image'] | undefined {
  const resolved = resolveReference(rawImage, idMap, pageUrl);
  const items: unknown[] = Array.isArray(resolved) ? resolved : resolved ? [resolved] : [];

  for (const item of items) {
    let imgUrl: string | undefined;
    let alt: string | undefined;
    let width: number | undefined;
    let height: number | undefined;

    if (typeof item === 'string') {
      imgUrl = item;
    } else if (isRecord(item)) {
      imgUrl = safeTrim(item.url) || safeTrim(item.contentUrl);
      alt = safeTrim(item.caption) || safeTrim(item.name);
      if (typeof item.width === 'number' && item.width > 0) width = item.width;
      if (typeof item.height === 'number' && item.height > 0) height = item.height;
    }

    if (imgUrl) {
      const check = validateAndResolveUrl(imgUrl, pageUrl);
      if (check.valid) {
        const imageObj: NonNullable<Candidate['image']> = { url: check.url };
        if (alt) imageObj.alt = alt;
        if (width) imageObj.width = width;
        if (height) imageObj.height = height;
        evidence.push({
          path: '/image',
          sourceIndex: 0,
          locator: `${baseLocator}.image`,
          excerpt: check.url,
          method: 'structured',
        });
        return imageObj;
      }
    }
  }
  return undefined;
}

/**
 * Discover, parse, and index all Schema.org Event JSON-LD blocks in an HTML document.
 */
export function discoverSchemaOrgEvents(
  html: string,
  targetUrl: string,
): DiscoveredSchemaOrgEvents {
  const issues: Issue[] = [];
  const idMap = new Map<string, Record<string, unknown>>();
  const rawEvents: RawEventCandidate[] = [];

  const $ = cheerio.load(html);

  function registerId(key: string, val: Record<string, unknown>) {
    const existing = idMap.get(key);
    const merged = existing ? { ...existing, ...val } : val;
    idMap.set(key, merged);
  }

  $('script[type="application/ld+json"]').each((scriptIndex, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err: unknown) {
      issues.push({
        code: 'malformed_jsonld',
        path: '',
        message: `Failed to parse JSON-LD in script[${scriptIndex}]: ${err instanceof Error ? err.message : String(err)}`,
        severity: 'warning',
      });
      return;
    }

    function indexAndCollect(node: unknown, path: string, depth = 0) {
      if (depth > MAX_JSONLD_TRAVERSAL_DEPTH) {
        issues.push({
          code: 'deeply_nested_jsonld',
          path: '',
          message: 'JSON-LD structure exceeded maximum supported nesting depth',
          severity: 'blocking',
        });
        return;
      }

      if (Array.isArray(node)) {
        node.forEach((item, idx) => indexAndCollect(item, `${path}/${idx}`, depth + 1));
      } else if (isRecord(node)) {
        const idVal = safeTrim(node['@id']);
        if (idVal) {
          registerId(idVal, node);
          if (idVal.startsWith('#')) {
            registerId(targetUrl + idVal, node);
          } else if (idVal.startsWith(`${targetUrl}#`)) {
            registerId(idVal.slice(targetUrl.length), node);
          }
          const resolvedCheck = validateAndResolveUrl(idVal, targetUrl, { preserveHash: true });
          if (resolvedCheck.valid) {
            registerId(resolvedCheck.url, node);
            if (resolvedCheck.url.startsWith(`${targetUrl}#`)) {
              registerId(resolvedCheck.url.slice(targetUrl.length), node);
            }
          }
        }

        if (isKnownEventType(node['@type'])) {
          rawEvents.push({
            node,
            scriptIndex,
            jsonPointer: path,
          });
        }

        for (const [key, val] of Object.entries(node)) {
          if (key === '@context') continue;
          indexAndCollect(val, `${path}/${key}`, depth + 1);
        }
      }
    }

    indexAndCollect(parsed, '', 0);
  });

  const uniqueEvents: RawEventCandidate[] = [];
  const seenIds = new Set<string>();

  for (const item of rawEvents) {
    const idVal = safeTrim(item.node['@id']);
    if (idVal) {
      if (seenIds.has(idVal)) continue;
      seenIds.add(idVal);
    }
    uniqueEvents.push(item);
  }

  const canonicalLink = $('link[rel="canonical"]').attr('href');

  return {
    events: uniqueEvents,
    idMap,
    issues,
    canonicalLink,
  };
}

function parseParty(
  raw: unknown,
  targetUrl: string,
  idMap: Map<string, Record<string, unknown>>,
): (NonNullable<Candidate['organizer']> & { name: string }) | undefined {
  const item = resolveReference(raw, idMap, targetUrl);
  if (isRecord(item)) {
    const name = safeTrim(item.name);
    if (!name) return undefined;
    const party: NonNullable<Candidate['organizer']> & { name: string } = { name };
    const orgUrl = safeTrim(item.url);
    if (orgUrl) {
      const check = validateAndResolveUrl(orgUrl, targetUrl);
      if (check.valid) party.url = check.url;
    }
    const orgEmail = safeTrim(item.email);
    if (orgEmail) party.email = orgEmail;
    const orgPhone = safeTrim(item.telephone ?? item.phone);
    if (orgPhone) party.phone = orgPhone;
    return party;
  }
  if (typeof item === 'string' && item.trim()) {
    return { name: item.trim() };
  }
  return undefined;
}

/**
 * Convert a selected Schema.org event candidate into an OpenAjang candidate extraction.
 */
export function convertSchemaOrgEvent(
  selectedEvent: RawEventCandidate,
  context: {
    targetUrl: string;
    idMap: Map<string, Record<string, unknown>>;
    options?: SchemaOrgOptions;
    discoveredIssues?: Issue[];
  },
): Extraction {
  const issues: Issue[] = [...(context.discoveredIssues ?? [])];
  const evidence: FieldEvidence[] = [];
  const candidate: Candidate = {};

  const event = selectedEvent.node;
  const targetUrl = context.targetUrl;
  const idMap = context.idMap;
  const options = context.options;
  const baseLocator = `script[type="application/ld+json"][${selectedEvent.scriptIndex}]#${selectedEvent.jsonPointer}`;

  // An identity override replaces the claimed URL and ID. Otherwise, validate the claims.
  if (options?.overrideIdentity) {
    if (options.overrideIdentity.url) {
      candidate.url = options.overrideIdentity.url;
    }
    if (options.overrideIdentity.id) {
      candidate.id = options.overrideIdentity.id;
    }
  } else {
    const rawEventUrl = safeTrim(event.url);
    if (rawEventUrl) {
      const validator = options?.validateCanonicalUrl ?? validateAndResolveUrl;
      const check = validator(rawEventUrl, targetUrl);
      if (check.valid) {
        candidate.url = check.url;
        evidence.push({
          path: '/url',
          sourceIndex: 0,
          locator: `${baseLocator}.url`,
          excerpt: rawEventUrl,
          method: 'structured',
        });
      } else {
        issues.push({
          code: 'unsafe_url_claim',
          path: '/url',
          message: `Rejected unsafe canonical URL claim: ${check.reason}`,
          severity: 'blocking',
          params: { url: rawEventUrl, claimedUrl: rawEventUrl },
        });
      }
    }

    if (!candidate.url && options?.fallbackCanonicalUrl) {
      candidate.url = options.fallbackCanonicalUrl;
    }

    const rawId = safeTrim(event['@id'] ?? event.identifier);
    if (rawId) {
      if (!/^urn:/i.test(rawId)) {
        const check = validateAndResolveUrl(rawId, targetUrl, { preserveHash: true });
        if (check.valid) {
          if (check.url !== candidate.url) {
            candidate.id = check.url;
            evidence.push({
              path: '/id',
              sourceIndex: 0,
              locator: `${baseLocator}['@id']`,
              excerpt: rawId,
              method: 'structured',
            });
          }
        } else {
          issues.push({
            code: 'unsafe_url_claim',
            path: '/id',
            message: `Rejected unsafe identity claim: ${check.reason}`,
            severity: 'blocking',
            params: { id: rawId },
          });
        }
      } else {
        candidate.id = rawId;
        evidence.push({
          path: '/id',
          sourceIndex: 0,
          locator: `${baseLocator}['@id']`,
          excerpt: rawId,
          method: 'structured',
        });
      }
    }
  }

  const rawName = safeTrim(event.name);
  if (rawName) {
    candidate.title = stripHtml(rawName);
    evidence.push({
      path: '/title',
      sourceIndex: 0,
      locator: `${baseLocator}.name`,
      excerpt: candidate.title,
      method: 'structured',
    });
  }

  const rawDesc = safeTrim(event.description);
  if (rawDesc) {
    candidate.description = stripHtml(rawDesc);
    evidence.push({
      path: '/description',
      sourceIndex: 0,
      locator: `${baseLocator}.description`,
      excerpt: candidate.description.slice(0, 150),
      method: 'structured',
    });
  }

  if (event.startDate) {
    candidate.starts_at = parseDateTime(
      event.startDate,
      'starts_at',
      evidence,
      issues,
      `${baseLocator}.startDate`,
    );
  } else {
    issues.push({
      code: 'missing_starts_at',
      path: '/starts_at',
      message: 'Event startDate missing in JSON-LD',
      severity: 'warning',
    });
  }

  if (event.endDate) {
    candidate.ends_at = parseDateTime(
      event.endDate,
      'ends_at',
      evidence,
      issues,
      `${baseLocator}.endDate`,
    );
  }

  const rawTz = safeTrim(event.timezone ?? event.timeZone);
  if (rawTz) {
    if (isValidTimeZone(rawTz)) {
      candidate.time_zone = rawTz;
      evidence.push({
        path: '/time_zone',
        sourceIndex: 0,
        locator: `${baseLocator}.timezone`,
        excerpt: rawTz,
        method: 'structured',
      });
    } else {
      issues.push({
        code: 'invalid_timezone',
        path: '/time_zone',
        message: `Invalid IANA timezone identifier: ${rawTz}`,
        severity: 'warning',
        params: { timezone: rawTz },
      });
    }
  }

  if (event.previousStartDate) {
    const rawPrev = Array.isArray(event.previousStartDate)
      ? event.previousStartDate
      : [event.previousStartDate];
    const validPrev: string[] = [];
    for (const item of rawPrev) {
      const parsed = parseDateTimeOnly(item);
      if (parsed) validPrev.push(parsed);
    }
    if (validPrev.length > 0) {
      candidate.previous_starts_at = validPrev;
      evidence.push({
        path: '/previous_starts_at',
        sourceIndex: 0,
        locator: `${baseLocator}.previousStartDate`,
        excerpt: JSON.stringify(validPrev),
        method: 'structured',
      });
    }
  }

  const rawStatus = safeTrim(event.eventStatus);
  if (rawStatus) {
    if (/cancelled/i.test(rawStatus)) candidate.status = 'cancelled';
    else if (/postponed/i.test(rawStatus)) candidate.status = 'postponed';
    else if (/rescheduled/i.test(rawStatus)) candidate.status = 'rescheduled';
    else if (/completed/i.test(rawStatus)) candidate.status = 'completed';
    else if (/scheduled/i.test(rawStatus) || /movedonline/i.test(rawStatus))
      candidate.status = 'scheduled';

    if (candidate.status) {
      evidence.push({
        path: '/status',
        sourceIndex: 0,
        locator: `${baseLocator}.eventStatus`,
        excerpt: rawStatus,
        method: 'structured',
      });
    }
  } else if (candidate.previous_starts_at && candidate.previous_starts_at.length > 0) {
    candidate.status = 'rescheduled';
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: `${baseLocator}.previousStartDate`,
      excerpt: 'rescheduled',
      method: 'structured',
    });
  }

  const location = parseSchemaLocation(event, targetUrl, idMap, evidence, issues, baseLocator);
  if (location) {
    candidate.location = location;
  }

  // The organizer comes only from `organizer`, never from author or platform.
  if (event.organizer) {
    const orgRaw = resolveReference(event.organizer, idMap, targetUrl);
    const orgItems = Array.isArray(orgRaw) ? orgRaw : [orgRaw];
    const parties: (NonNullable<Candidate['organizer']> & { name: string })[] = [];
    for (const entry of orgItems) {
      const party = parseParty(entry, targetUrl, idMap);
      if (party) parties.push(party);
    }
    if (parties.length > 0) {
      candidate.organizer = parties[0];
      evidence.push({
        path: '/organizer',
        sourceIndex: 0,
        locator: `${baseLocator}.organizer`,
        excerpt: parties[0].name,
        method: 'structured',
      });
      if (parties.length > 1) {
        candidate.co_organizers = parties.slice(1);
        evidence.push({
          path: '/co_organizers',
          sourceIndex: 0,
          locator: `${baseLocator}.organizer`,
          excerpt: parties
            .slice(1)
            .map((p) => p.name)
            .join(', '),
          method: 'structured',
        });
      }
    }
  }

  if (event.image) {
    const img = parseImage(event.image, targetUrl, idMap, evidence, baseLocator);
    if (img) candidate.image = img;
  }

  if (event.offers) {
    const tickets = parseOffers(event.offers, targetUrl, idMap, evidence, baseLocator);
    if (tickets) candidate.tickets = tickets;
  }

  // dateModified becomes updated_at only when it carries a time zone offset.
  const dateMod = safeTrim(event.dateModified);
  if (
    dateMod &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(dateMod)
  ) {
    candidate.updated_at = dateMod;
    evidence.push({
      path: '/updated_at',
      sourceIndex: 0,
      locator: `${baseLocator}.dateModified`,
      excerpt: dateMod,
      method: 'structured',
    });
  }

  return { candidate, issues, evidence, eventCount: 1 };
}

/**
 * Parse schema.org Event JSON-LD into an Extraction, or return null when the selectEvent hook
 * rejects the event.
 */
export function parseSchemaOrg(
  html: string,
  url: string,
  options?: SchemaOrgOptions,
): Extraction | null {
  if (options) {
    schemaOrgOptionsSchema.parse(options);
  }

  const pageUrlValidation = validateAndResolveUrl(url, url);
  const targetUrl = options?.targetUrl || (pageUrlValidation.valid ? pageUrlValidation.url : url);

  const discovery = discoverSchemaOrgEvents(html, targetUrl);
  const uniqueEvents = discovery.events;
  const issues = discovery.issues;
  const canonicalLink = options?.canonicalLink || discovery.canonicalLink;

  if (options?.selectEvent) {
    const result = options.selectEvent(uniqueEvents, {
      targetUrl,
      canonicalLink,
      idMap: discovery.idMap,
    });
    if (result === null) {
      return null;
    }
    const combinedIssues = [...issues, ...(result.issues ?? [])];
    if (!result.selected) {
      return {
        candidate: options?.overrideIdentity?.url ? { url: options.overrideIdentity.url } : {},
        issues: combinedIssues,
        evidence: [],
        eventCount: result.eventCount,
      };
    }
    return convertSchemaOrgEvent(result.selected, {
      targetUrl,
      idMap: discovery.idMap,
      options,
      discoveredIssues: combinedIssues,
    });
  }

  // Default: the only event, or the one matching the page by URL, @id, or mainEntityOfPage.
  if (uniqueEvents.length === 0) {
    return { candidate: {}, issues, evidence: [], eventCount: 0 };
  }

  let selectedEvent: RawEventCandidate | undefined;

  if (uniqueEvents.length === 1) {
    selectedEvent = uniqueEvents[0];
  } else {
    const matchTargets = new Set<string>();
    matchTargets.add(normalizeMatchUrl(targetUrl));

    if (canonicalLink) {
      const check = validateAndResolveUrl(canonicalLink, targetUrl);
      if (check.valid) {
        matchTargets.add(normalizeMatchUrl(check.url));
      }
    }

    const matchingEvents: RawEventCandidate[] = [];

    for (const item of uniqueEvents) {
      const node = item.node;
      let matches = false;

      const eventUrl = safeTrim(node.url);
      if (eventUrl) {
        const check = validateAndResolveUrl(eventUrl, targetUrl);
        if (check.valid && matchTargets.has(normalizeMatchUrl(check.url))) {
          matches = true;
        }
      }

      const eventId = safeTrim(node['@id']);
      if (eventId) {
        const check = validateAndResolveUrl(eventId, targetUrl, { preserveHash: true });
        if (check.valid && matchTargets.has(normalizeMatchUrl(check.url))) {
          matches = true;
        } else if (matchTargets.has(normalizeMatchUrl(eventId))) {
          matches = true;
        }
      }

      const mainEntity = node.mainEntityOfPage;
      if (typeof mainEntity === 'string') {
        const check = validateAndResolveUrl(mainEntity, targetUrl);
        if (check.valid && matchTargets.has(normalizeMatchUrl(check.url))) {
          matches = true;
        }
      } else if (isRecord(mainEntity)) {
        const mUrl = safeTrim(mainEntity['@id']) || safeTrim(mainEntity.url);
        if (mUrl) {
          const check = validateAndResolveUrl(mUrl, targetUrl);
          if (check.valid && matchTargets.has(normalizeMatchUrl(check.url))) {
            matches = true;
          }
        }
      }

      if (matches) {
        matchingEvents.push(item);
      }
    }

    if (matchingEvents.length === 1) {
      selectedEvent = matchingEvents[0];
    } else {
      issues.push({
        code: 'multiple_events',
        path: '',
        message: `Page contains ${uniqueEvents.length} events in JSON-LD; expected exactly one event`,
        severity: 'blocking',
        params: { eventCount: uniqueEvents.length },
      });
      return { candidate: {}, issues, evidence: [], eventCount: uniqueEvents.length };
    }
  }

  return convertSchemaOrgEvent(selectedEvent, {
    targetUrl,
    idMap: discovery.idMap,
    options,
    discoveredIssues: issues,
  });
}
