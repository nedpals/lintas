/**
 * Parse public Luma event HTML from __NEXT_DATA__, with a schema.org JSON-LD fallback.
 *
 * References:
 * - https://github.com/getcebby/cebby (services/luma/supabase/functions/_shared/lumautils.ts)
 * - Schema.org Event specification (https://schema.org/Event)
 */

import * as cheerio from 'cheerio';
import type { OpenAjangEvent } from '@openajang/core';
import type { Extraction, Candidate, Issue, FieldEvidence } from '../../types.js';
import { formatTimestampInTimeZone, normalizeAddressStreet } from '../../normalize.js';
import { parseSchemaOrg } from '../../schema-org.js';

const LUMA_HOSTNAMES = new Set(['lu.ma', 'www.lu.ma', 'luma.com', 'www.luma.com']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeTrim(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function isValidTimeZone(value: unknown): value is string {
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

function stripHtml(input: string): string {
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

/**
 * Accept canonical URLs on allowlisted Luma hosts over HTTPS,
 * without credentials or a non-default port.
 */
function validateCanonicalLumaUrl(
  rawUrl: string,
): { valid: true; url: string } | { valid: false; reason: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: `Invalid URL format: "${trimmed}"` };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `Unsupported scheme "${parsed.protocol}". Only HTTPS is allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URLs containing credentials are not allowed.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { valid: false, reason: `Non-default port "${parsed.port}" is not allowed.` };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!LUMA_HOSTNAMES.has(host)) {
    return { valid: false, reason: `Host "${host}" is not an allowed Luma domain.` };
  }

  return { valid: true, url: parsed.toString() };
}

/**
 * Read ProseMirror description_mirror nodes as plain text paragraphs.
 */
function extractDescriptionMirror(nodes: unknown): string {
  if (!Array.isArray(nodes)) return '';
  const blocks: string[] = [];

  function collectInline(node: unknown): string {
    if (!isRecord(node)) return '';
    let text = typeof node.text === 'string' ? node.text : '';
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        text += collectInline(child);
      }
    }
    return text;
  }

  function walk(nodeList: unknown[]) {
    for (const node of nodeList) {
      if (!isRecord(node)) continue;
      const type = safeTrim(node.type);
      if (
        type === 'paragraph' ||
        type === 'heading' ||
        type === 'listItem' ||
        type === 'codeBlock'
      ) {
        const text = collectInline(node).trim();
        if (text) blocks.push(text);
      } else if (Array.isArray(node.content)) {
        walk(node.content);
      } else if (typeof node.text === 'string' && node.text.trim()) {
        blocks.push(node.text.trim());
      }
    }
  }

  walk(nodes);
  return blocks.join('\n\n');
}

/**
 * Preserve date and timestamp precision. Keep offsetless clock times
 * for review without converting them to UTC or date-only values.
 */
function parseDateTime(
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

  if (hasOffset || isDateOnly) {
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
    code: 'malformed_datetime',
    path: `/${fieldName}`,
    message: `${fieldName} is not a valid date or timestamp (${raw})`,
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

/**
 * Read coordinates from event.coordinate, geo_address_info.place_coordinate,
 * geo_address_info.coordinate, or geo_address_info latitude/longitude fields.
 */
function extractCoordinates(
  event: Record<string, unknown>,
  geo: Record<string, unknown> | undefined,
  evidence: FieldEvidence[],
  issues: Issue[],
): { latitude: number; longitude: number } | undefined {
  const geoObj = isRecord(geo) ? geo : undefined;
  let fallbackCoord: { latitude: unknown; longitude: unknown } | undefined;
  if (geoObj) {
    const rawLat = geoObj.latitude ?? (geoObj as any).lat;
    const rawLng = geoObj.longitude ?? (geoObj as any).lng ?? (geoObj as any).lon;
    if (rawLat !== undefined && rawLng !== undefined) {
      fallbackCoord = { latitude: rawLat, longitude: rawLng };
    }
  }

  const sources: Array<{ obj: unknown; locator: string }> = [
    { obj: event.coordinate, locator: 'props.pageProps.initialData.data.event.coordinate' },
    {
      obj: geoObj?.place_coordinate,
      locator: 'props.pageProps.initialData.data.event.geo_address_info.place_coordinate',
    },
    {
      obj: geoObj?.coordinate,
      locator: 'props.pageProps.initialData.data.event.geo_address_info.coordinate',
    },
    { obj: fallbackCoord, locator: 'props.pageProps.initialData.data.event.geo_address_info' },
  ];

  for (const item of sources) {
    if (isRecord(item.obj)) {
      const rec = item.obj;
      const rawLat = rec.latitude ?? (rec as any).lat;
      const rawLng = rec.longitude ?? (rec as any).lng ?? (rec as any).lon;
      const lat =
        typeof rawLat === 'number'
          ? rawLat
          : typeof rawLat === 'string' && rawLat.trim()
            ? Number(rawLat)
            : NaN;
      const lng =
        typeof rawLng === 'number'
          ? rawLng
          : typeof rawLng === 'string' && rawLng.trim()
            ? Number(rawLng)
            : NaN;

      if (!isNaN(lat) && !isNaN(lng)) {
        if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
          evidence.push({
            path: '/location/physical/coordinates',
            sourceIndex: 0,
            locator: item.locator,
            excerpt: JSON.stringify({ latitude: lat, longitude: lng }),
            method: 'structured',
          });
          return { latitude: lat, longitude: lng };
        } else {
          issues.push({
            code: 'invalid_coordinates',
            path: '/location/physical/coordinates',
            message: `Coordinates out of valid range: lat=${lat}, lng=${lng}`,
            severity: 'warning',
          });
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * Map location fields to physical, virtual, or hybrid attendance.
 */
function parseLocation(
  event: Record<string, unknown>,
  canonicalUrl: string | undefined,
  evidence: FieldEvidence[],
  issues: Issue[],
): Candidate['location'] | undefined {
  const locType =
    typeof event.location_type === 'string' ? event.location_type.toLowerCase().trim() : undefined;
  const geo = isRecord(event.geo_address_info) ? event.geo_address_info : undefined;
  const rawLoc = typeof event.location === 'string' ? event.location.trim() : undefined;
  const vInfo = isRecord(event.virtual_info) ? event.virtual_info : undefined;

  let isPhysical = false;
  let isVirtual = false;

  if (locType === 'offline' || locType === 'physical') {
    isPhysical = true;
  } else if (
    locType === 'online' ||
    locType === 'zoom' ||
    locType === 'meet' ||
    locType === 'teams' ||
    locType === 'virtual'
  ) {
    isVirtual = true;
  } else if (locType === 'hybrid') {
    isPhysical = true;
    isVirtual = true;
  } else if (
    geo &&
    (safeTrim(geo.name) ||
      safeTrim(geo.address) ||
      safeTrim(geo.full_address) ||
      safeTrim(geo.city) ||
      safeTrim(geo.country_code))
  ) {
    isPhysical = true;
  } else if (rawLoc && /^https?:\/\//i.test(rawLoc)) {
    isVirtual = true;
  }

  if (!isPhysical && !isVirtual) {
    issues.push({
      code: 'unknown_attendance_mode',
      path: '/location',
      message: 'Attendance mode (physical or virtual) could not be determined without guessing',
      severity: 'warning',
    });
    return undefined;
  }

  const locationType: 'physical' | 'virtual' | 'hybrid' =
    isPhysical && isVirtual ? 'hybrid' : isPhysical ? 'physical' : 'virtual';
  const result: Candidate['location'] = { type: locationType };

  if (isPhysical) {
    const physical: NonNullable<Candidate['location']>['physical'] = {};

    let venueName: string | undefined;
    if (safeTrim(geo?.name)) {
      venueName = safeTrim(geo!.name);
    } else if (safeTrim(geo?.address)) {
      venueName = safeTrim(geo!.address);
    } else if (rawLoc && !/^https?:\/\//i.test(rawLoc)) {
      venueName = rawLoc;
    } else if (safeTrim(geo?.full_address)) {
      venueName = safeTrim(geo!.full_address);
    }

    const isPlaceholder = venueName && /^(tba|tbd|to be announced)$/i.test(venueName);

    if (venueName && !isPlaceholder) {
      physical.name = venueName;
    } else {
      physical.status = 'to_be_announced';
    }

    const address: Record<string, string> = {};
    const city = safeTrim(geo?.city);
    if (city) address.locality = city;
    const region = safeTrim(geo?.region);
    if (region) address.region = region;
    const postal = safeTrim(geo?.postal_code) || safeTrim(geo?.zip);
    if (postal) address.postal_code = postal;

    const countryRaw =
      safeTrim(geo?.country_code) ||
      (safeTrim(geo?.country)?.length === 2 ? safeTrim(geo?.country) : undefined);
    const countryCode = countryRaw?.toUpperCase();
    if (countryCode && /^[A-Z]{2}$/.test(countryCode)) {
      address.country = countryCode;
    }

    const fullAddr = safeTrim(geo?.full_address);
    const addr = safeTrim(geo?.address);
    const addressContext = {
      name: physical.name,
      locality: address.locality,
      region: address.region,
      postalCode: address.postal_code,
      country: address.country,
    };
    const cleanedStreet =
      normalizeAddressStreet(fullAddr, addressContext) ??
      (addr && addr !== venueName ? normalizeAddressStreet(addr, addressContext) : undefined);
    if (cleanedStreet) {
      address.street = cleanedStreet;
    }

    if (Object.keys(address).length > 0) {
      physical.address = address;
    }

    const coords = extractCoordinates(event, geo, evidence, issues);
    if (coords) {
      physical.coordinates = coords;
    }

    result.physical = physical;
    evidence.push({
      path: '/location',
      sourceIndex: 0,
      locator: geo
        ? 'props.pageProps.initialData.data.event.geo_address_info'
        : 'props.pageProps.initialData.data.event.location_type',
      excerpt: venueName || 'offline',
      method: 'structured',
    });
  }

  if (isVirtual) {
    const virtual: Record<string, string> = {};

    let explicitMeetingUrl: string | undefined;
    let meetingLocator: string | undefined;

    const candidates: Array<{ url: unknown; locator: string }> = [
      {
        url: vInfo?.meeting_url,
        locator: 'props.pageProps.initialData.data.event.virtual_info.meeting_url',
      },
      { url: vInfo?.url, locator: 'props.pageProps.initialData.data.event.virtual_info.url' },
      { url: event.zoom_url, locator: 'props.pageProps.initialData.data.event.zoom_url' },
      { url: event.meeting_url, locator: 'props.pageProps.initialData.data.event.meeting_url' },
    ];

    for (const c of candidates) {
      const u = safeTrim(c.url);
      if (u && /^https?:\/\//i.test(u)) {
        explicitMeetingUrl = u;
        meetingLocator = c.locator;
        break;
      }
    }

    if (explicitMeetingUrl) {
      virtual.url = explicitMeetingUrl;
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: meetingLocator!,
        excerpt: explicitMeetingUrl,
        method: 'structured',
      });
    } else if (rawLoc && /^https?:\/\//i.test(rawLoc)) {
      virtual.url = rawLoc;
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: 'props.pageProps.initialData.data.event.location',
        excerpt: rawLoc,
        method: 'structured',
      });
    } else if (canonicalUrl && /^https?:\/\//i.test(canonicalUrl)) {
      issues.push({
        code: 'missing_virtual_access_info',
        path: '/location/virtual/url',
        message:
          'The page establishes online attendance but exposes no public access-information URL; review the source page before publishing.',
        severity: 'blocking',
      });
      virtual.status = 'to_be_announced';
      evidence.push({
        path: '/location',
        sourceIndex: 0,
        locator: 'props.pageProps.initialData.data.event.url',
        excerpt: canonicalUrl,
        method: 'structured',
      });
    }

    if (locType === 'zoom' || (virtual.url && /zoom\.us/i.test(virtual.url)))
      virtual.platform = 'Zoom';
    else if (locType === 'meet' || (virtual.url && /meet\.google\.com/i.test(virtual.url)))
      virtual.platform = 'Google Meet';
    else if (locType === 'teams' || (virtual.url && /teams\.microsoft\.com/i.test(virtual.url)))
      virtual.platform = 'Microsoft Teams';
    else if (locType === 'online') virtual.platform = 'Online';

    if (rawLoc && !/^https?:\/\//i.test(rawLoc)) {
      virtual.instructions = rawLoc;
    }

    result.virtual = virtual as NonNullable<Candidate['location']>['virtual'];
  }

  return result;
}

/**
 * Read the organizer from calendar or host data.
 * The resolver assigns the publisher for its generated representation.
 */
function parseOrganizer(
  calendar: unknown,
  hosts: unknown,
  evidence: FieldEvidence[],
  issues: Issue[],
): Candidate['organizer'] | undefined {
  const cal = isRecord(calendar) ? calendar : undefined;
  const calName = safeTrim(cal?.name);
  const calSlug = safeTrim(cal?.slug);
  const isPersonal = cal?.is_personal === true;

  // A non-personal calendar is the presenting organization.
  if (calName && !isPersonal) {
    const organizer: Candidate['organizer'] = { name: calName };
    if (calSlug) {
      organizer.url = `https://luma.com/${calSlug}`;
    }
    evidence.push({
      path: '/organizer',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.calendar.name',
      excerpt: calName,
      method: 'structured',
    });
    return organizer;
  }

  if (Array.isArray(hosts) && hosts.length > 0) {
    for (let i = 0; i < hosts.length; i++) {
      const entry = hosts[i];
      if (!entry) continue;
      const host =
        isRecord(entry) && isRecord(entry.user) ? entry.user : isRecord(entry) ? entry : undefined;
      const hostName = safeTrim(host?.name);
      if (hostName) {
        const organizer: Candidate['organizer'] = { name: hostName };
        const hostUsername = safeTrim(host?.username);
        if (hostUsername) {
          organizer.url = `https://luma.com/user/${hostUsername}`;
        }
        const locator =
          isRecord(entry) && entry.user
            ? `props.pageProps.initialData.data.hosts[${i}].user.name`
            : `props.pageProps.initialData.data.hosts[${i}].name`;
        evidence.push({
          path: '/organizer',
          sourceIndex: 0,
          locator,
          excerpt: hostName,
          method: 'structured',
        });
        return organizer;
      }
    }
  }

  // Use a personal calendar name only when no host has a name.
  if (calName) {
    const organizer: Candidate['organizer'] = { name: calName };
    if (calSlug) {
      organizer.url = `https://luma.com/${calSlug}`;
    }
    evidence.push({
      path: '/organizer',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.calendar.name',
      excerpt: calName,
      method: 'structured',
    });
    return organizer;
  }

  issues.push({
    code: 'missing_organizer',
    path: '/organizer',
    message: 'Organizer not found in page metadata',
    severity: 'warning',
  });
  return undefined;
}

/**
 * Read explicit lifecycle status, including cancellation and completion.
 */
function parseStatus(
  event: Record<string, unknown>,
  evidence: FieldEvidence[],
): OpenAjangEvent['status'] | undefined {
  if (event.is_canceled === true || event.is_cancelled === true) {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator:
        event.is_canceled !== undefined
          ? 'props.pageProps.initialData.data.event.is_canceled'
          : 'props.pageProps.initialData.data.event.is_cancelled',
      excerpt: 'true',
      method: 'structured',
    });
    return 'cancelled';
  }

  if (safeTrim(event.canceled_at) || safeTrim(event.cancelled_at)) {
    const val = String(event.canceled_at || event.cancelled_at);
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: event.canceled_at
        ? 'props.pageProps.initialData.data.event.canceled_at'
        : 'props.pageProps.initialData.data.event.cancelled_at',
      excerpt: val,
      method: 'structured',
    });
    return 'cancelled';
  }

  const raw = safeTrim(event.status)?.toLowerCase();
  if (raw === 'cancelled' || raw === 'canceled') {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.event.status',
      excerpt: String(event.status),
      method: 'structured',
    });
    return 'cancelled';
  }

  if (raw === 'postponed') {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.event.status',
      excerpt: String(event.status),
      method: 'structured',
    });
    return 'postponed';
  }

  if (raw === 'rescheduled') {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.event.status',
      excerpt: String(event.status),
      method: 'structured',
    });
    return 'rescheduled';
  }

  if (raw === 'scheduled') {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.event.status',
      excerpt: String(event.status),
      method: 'structured',
    });
    return 'scheduled';
  }

  if (raw === 'completed' || raw === 'past' || raw === 'ended') {
    evidence.push({
      path: '/status',
      sourceIndex: 0,
      locator: 'props.pageProps.initialData.data.event.status',
      excerpt: String(event.status),
      method: 'structured',
    });
    return 'completed';
  }

  return undefined;
}

function parseLumaJsonLd(html: string, url: string): Extraction {
  const fallbackVal = validateCanonicalLumaUrl(url);
  const fallbackCanonicalUrl = fallbackVal.valid ? fallbackVal.url : undefined;

  const extraction = parseSchemaOrg(html, url, {
    targetUrl: url,
    validateCanonicalUrl: (claimedUrl: string) => {
      const isRelative = !claimedUrl.includes(':') && !claimedUrl.startsWith('//');
      const testUrl = isRelative
        ? `https://luma.com/${claimedUrl.replace(/^\/+/, '')}`
        : claimedUrl;
      return validateCanonicalLumaUrl(testUrl);
    },
    fallbackCanonicalUrl,
    selectEvent: (events) => {
      if (events.length === 0) {
        return {
          eventCount: 0,
          issues: [
            {
              code: 'unidentifiable_event',
              path: '',
              message: 'No event could be identified from the page',
              severity: 'warning',
            },
          ],
        };
      }
      if (events.length > 1) {
        return {
          eventCount: events.length,
          issues: [
            {
              code: 'multiple_events',
              path: '',
              message: `Page contains ${events.length} events in JSON-LD; expected exactly one event`,
              severity: 'blocking',
              params: { eventCount: events.length },
            },
          ],
        };
      }
      return { selected: events[0], eventCount: 1 };
    },
  });

  if (extraction) {
    if (extraction.candidate.time_zone) {
      if (extraction.candidate.starts_at) {
        extraction.candidate.starts_at = formatTimestampInTimeZone(
          extraction.candidate.starts_at,
          extraction.candidate.time_zone,
        );
      }
      if (extraction.candidate.ends_at) {
        extraction.candidate.ends_at = formatTimestampInTimeZone(
          extraction.candidate.ends_at,
          extraction.candidate.time_zone,
        );
      }
      if (extraction.candidate.previous_starts_at) {
        extraction.candidate.previous_starts_at = extraction.candidate.previous_starts_at.map(
          (stamp) => formatTimestampInTimeZone(stamp, extraction.candidate.time_zone),
        );
      }
    }
    if (extraction.candidate.location?.physical?.address?.street) {
      const physical = extraction.candidate.location.physical;
      const addr = physical.address!;
      const cleanedStreet = normalizeAddressStreet(addr.street, {
        name: physical.name,
        locality: addr.locality,
        region: addr.region,
        postalCode: addr.postal_code,
        country: addr.country,
      });
      if (cleanedStreet) {
        addr.street = cleanedStreet;
      } else {
        const { street: _dropped, ...restAddress } = addr;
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
    if (!extraction.candidate.url && !fallbackVal.valid) {
      extraction.issues.push({
        code: 'unsafe_url_claim',
        path: '/url',
        message: `Supplied URL is invalid or unsafe: ${fallbackVal.reason}`,
        severity: 'blocking',
        params: { url },
      });
    }
    return extraction;
  }

  return {
    candidate: {},
    issues: [
      {
        code: 'unidentifiable_event',
        path: '',
        message: 'No event could be identified from the page',
        severity: 'warning',
      },
    ],
    evidence: [],
    eventCount: 0,
  };
}

/**
 * Parse Luma HTML into an event candidate with issues and field evidence.
 */
export function parseLuma(html: string, url: string): Extraction {
  const issues: Issue[] = [];
  const evidence: FieldEvidence[] = [];

  try {
    const $ = cheerio.load(html);

    let nextData: any = null;
    const scriptTag = $('script#__NEXT_DATA__');
    if (scriptTag.length > 0) {
      try {
        const rawJson = scriptTag.text().trim();
        if (rawJson) {
          nextData = JSON.parse(rawJson);
        }
      } catch {
        issues.push({
          code: 'malformed_hydration_json',
          path: '',
          message: 'Found script#__NEXT_DATA__ but JSON parsing failed',
          severity: 'warning',
        });
      }
    } else {
      const match = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
      if (match) {
        try {
          nextData = JSON.parse(match[1].trim());
        } catch {
          issues.push({
            code: 'malformed_hydration_json',
            path: '',
            message: 'Found __NEXT_DATA__ regex match but JSON parsing failed',
            severity: 'warning',
          });
        }
      }
    }

    const pageProps = isRecord(nextData?.props?.pageProps) ? nextData.props.pageProps : undefined;
    const initialData = isRecord(pageProps?.initialData) ? pageProps.initialData : undefined;
    const data = isRecord(initialData?.data) ? initialData.data : undefined;

    if (data && !data.event && Array.isArray(data.featured_items)) {
      const featured = data.featured_items.filter(
        (item: any) => isRecord(item) && isRecord(item.event),
      );
      if (featured.length > 1) {
        issues.push({
          code: 'multiple_events',
          path: '',
          message: `Page contains ${featured.length} events in calendar listing; expected exactly one event`,
          severity: 'blocking',
          params: { eventCount: featured.length },
        });
        return { candidate: {}, issues, evidence, eventCount: featured.length };
      }
    }

    const event = isRecord(data?.event) ? data.event : undefined;

    if (event) {
      const eventCount = 1;
      const candidate: Candidate = {};

      const urlClaim = safeTrim(event.url);
      if (urlClaim) {
        const isRelative = !urlClaim.includes(':') && !urlClaim.startsWith('//');
        const testUrl = isRelative ? `https://luma.com/${urlClaim.replace(/^\/+/, '')}` : urlClaim;
        const val = validateCanonicalLumaUrl(testUrl);
        if (val.valid) {
          candidate.url = val.url;
          evidence.push({
            path: '/url',
            sourceIndex: 0,
            locator: 'props.pageProps.initialData.data.event.url',
            excerpt: urlClaim,
            method: 'structured',
          });
        } else {
          issues.push({
            code: 'unsafe_url_claim',
            path: '/url',
            message: `Rejected unsafe canonical URL claim: ${val.reason}`,
            severity: 'blocking',
            params: { claimedUrl: urlClaim },
          });
        }
      }

      if (!candidate.url) {
        const fallbackVal = validateCanonicalLumaUrl(url);
        if (fallbackVal.valid) {
          candidate.url = fallbackVal.url;
        } else {
          issues.push({
            code: 'unsafe_url_claim',
            path: '/url',
            message: `Supplied URL is invalid or unsafe: ${fallbackVal.reason}`,
            severity: 'blocking',
            params: { url },
          });
        }
      }

      // The API ID keeps identity stable when the slug changes.
      const apiId = safeTrim(event.api_id);
      if (apiId) {
        candidate.id = `https://luma.com/event/${encodeURIComponent(apiId)}`;
        evidence.push({
          path: '/id',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.event.api_id',
          excerpt: apiId,
          method: 'structured',
        });
      }

      const eventTitle = safeTrim(event.name);
      if (eventTitle) {
        candidate.title = eventTitle;
        evidence.push({
          path: '/title',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.event.name',
          excerpt: eventTitle,
          method: 'structured',
        });
      } else {
        issues.push({
          code: 'missing_title',
          path: '/title',
          message: 'Event title is missing',
          severity: 'warning',
        });
      }

      const descMirrorContent = isRecord(data?.description_mirror)
        ? data.description_mirror.content
        : undefined;
      const richDescription = extractDescriptionMirror(descMirrorContent);
      if (richDescription) {
        candidate.description = richDescription;
        evidence.push({
          path: '/description',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.description_mirror',
          excerpt: richDescription.slice(0, 150),
          method: 'structured',
        });
      } else if (safeTrim(event.description)) {
        const plain = stripHtml(safeTrim(event.description)!);
        candidate.description = plain;
        evidence.push({
          path: '/description',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.event.description',
          excerpt: plain.slice(0, 150),
          method: 'structured',
        });
      }

      if (event.start_at) {
        candidate.starts_at = parseDateTime(
          event.start_at,
          'starts_at',
          evidence,
          issues,
          'props.pageProps.initialData.data.event.start_at',
        );
      } else {
        issues.push({
          code: 'missing_starts_at',
          path: '/starts_at',
          message: 'Event starts_at is missing',
          severity: 'warning',
        });
      }

      if (event.end_at) {
        candidate.ends_at = parseDateTime(
          event.end_at,
          'ends_at',
          evidence,
          issues,
          'props.pageProps.initialData.data.event.end_at',
        );
      }

      const tz = safeTrim(event.timezone);
      if (tz) {
        if (isValidTimeZone(tz)) {
          candidate.time_zone = tz;
          evidence.push({
            path: '/time_zone',
            sourceIndex: 0,
            locator: 'props.pageProps.initialData.data.event.timezone',
            excerpt: tz,
            method: 'structured',
          });
          if (candidate.starts_at) {
            candidate.starts_at = formatTimestampInTimeZone(candidate.starts_at, tz);
          }
          if (candidate.ends_at) {
            candidate.ends_at = formatTimestampInTimeZone(candidate.ends_at, tz);
          }
        } else {
          issues.push({
            code: 'invalid_timezone',
            path: '/time_zone',
            message: `Invalid IANA timezone identifier: ${tz}`,
            severity: 'warning',
            params: { timezone: tz },
          });
        }
      }

      const loc = parseLocation(event, candidate.url, evidence, issues);
      if (loc) {
        candidate.location = loc;
      }

      const organizer = parseOrganizer(
        data?.calendar ?? event.calendar,
        data?.hosts ?? event.hosts,
        evidence,
        issues,
      );
      if (organizer) {
        candidate.organizer = organizer;
      }

      const coverUrl = safeTrim(event.cover_url);
      if (coverUrl && /^https?:\/\//i.test(coverUrl)) {
        candidate.image = { url: coverUrl };
        evidence.push({
          path: '/image',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.event.cover_url',
          excerpt: coverUrl,
          method: 'structured',
        });
      }

      const status = parseStatus(event, evidence);
      if (status) {
        candidate.status = status;
      }

      const rawUpdated = safeTrim(event.updated_at) || safeTrim(event.modified_at);
      if (
        rawUpdated &&
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(rawUpdated)
      ) {
        candidate.updated_at = rawUpdated;
        evidence.push({
          path: '/updated_at',
          sourceIndex: 0,
          locator: 'props.pageProps.initialData.data.event.updated_at',
          excerpt: rawUpdated,
          method: 'structured',
        });
      }

      return { candidate, issues, evidence, eventCount };
    }

    const jsonLdExtraction = parseLumaJsonLd(html, url);
    return {
      candidate: jsonLdExtraction.candidate,
      issues: [...issues, ...jsonLdExtraction.issues],
      evidence: [...evidence, ...jsonLdExtraction.evidence],
      eventCount: jsonLdExtraction.eventCount,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    issues.push({
      code: 'parser_crashed',
      path: '',
      message: `Parser encountered unexpected error: ${message}`,
      severity: 'warning',
    });
    return { candidate: {}, issues, evidence, eventCount: 0 };
  }
}
