import { publicHttpsUrl } from '../../url-policy.js';

export const MEETUP_HOSTNAMES = new Set(['meetup.com', 'www.meetup.com']);

export const MEETUP_RESERVED_PATHS = new Set([
  '',
  '/',
  '/find',
  '/topics',
  '/apps',
  '/about',
  '/login',
  '/register',
  '/signup',
  '/pro',
  '/lp',
  '/home',
  '/messages',
  '/notifications',
  '/settings',
  '/account',
  '/create',
  '/cities',
  '/events',
  '/member',
  '/members',
  '/your-events',
  '/groups',
]);

export const MEETUP_RESERVED_EVENT_SEGMENTS = new Set([
  'ical',
  'calendar',
  'past',
  'rss',
  'upcoming',
  'drafts',
  'list',
  'json',
  'feed',
  'atom',
  'create',
  'edit',
]);

const LOCALE_PREFIX_PATTERN = /^\/[a-z]{2}-[a-z]{2}(?=\/)/i;
const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9]+$/;
const EVENT_PATH_PATTERN = /^\/([A-Za-z0-9._-]+)\/events\/([A-Za-z0-9]+)$/;
const GROUP_PATH_PATTERN = /^\/([A-Za-z0-9._-]+)(?:\/events(?:\/(?:calendar|ical))?)?$/i;

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

export function isMeetupHostname(hostname: string): boolean {
  return MEETUP_HOSTNAMES.has(normalizeHostname(hostname));
}

/** True for any Meetup domain, subdomain, or Meetup short link host. */
export function isMeetupUrl(rawUrl: string): boolean {
  try {
    const host = normalizeHostname(new URL(rawUrl).hostname);
    return host === 'meetup.com' || host.endsWith('.meetup.com') || host === 'meetu.ps';
  } catch {
    return false;
  }
}

export function isValidMeetupSlug(slug: string): boolean {
  if (!SLUG_PATTERN.test(slug)) return false;
  if (/^\.+$/.test(slug)) return false;
  return !MEETUP_RESERVED_PATHS.has(`/${slug.toLowerCase()}`);
}

export function parseMeetupEventId(raw: string): string | undefined {
  if (!EVENT_ID_PATTERN.test(raw)) return undefined;
  if (MEETUP_RESERVED_EVENT_SEGMENTS.has(raw.toLowerCase())) return undefined;
  return raw;
}

/**
 * Normalize a Meetup pathname by trimming trailing slashes before removing a
 * locale prefix, so group slugs like `/js-la/` are not mistaken for locales.
 */
export function stripMeetupLocalePrefix(pathname: string): string {
  const withoutTrailing = pathname.replace(/\/+$/, '') || '/';
  return withoutTrailing.replace(LOCALE_PREFIX_PATTERN, '') || '/';
}

export function parseMeetupEventPath(pathname: string): { group: string; id: string } | null {
  const normalized = stripMeetupLocalePrefix(pathname);
  const match = EVENT_PATH_PATTERN.exec(normalized);
  if (!match) return null;
  const [, rawGroup, rawId] = match;
  if (!isValidMeetupSlug(rawGroup)) return null;
  const id = parseMeetupEventId(rawId);
  if (!id) return null;
  return { group: rawGroup.toLowerCase(), id };
}

export function parseMeetupEventUrl(
  rawUrl: unknown,
): { group: string; id: string; url: string } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const checked = publicHttpsUrl(trimmed);
    if (!isMeetupHostname(checked.hostname)) return null;
    const parsed = parseMeetupEventPath(checked.pathname);
    if (!parsed) return null;
    return {
      group: parsed.group,
      id: parsed.id,
      url: `https://www.meetup.com/${parsed.group}/events/${parsed.id}/`,
    };
  } catch {
    return null;
  }
}

export function parseMeetupGroupPath(pathname: string): string | null {
  const normalized = stripMeetupLocalePrefix(pathname);
  const firstSegment = normalized.split('/').filter(Boolean)[0] ?? '';
  if (!firstSegment || MEETUP_RESERVED_PATHS.has(`/${firstSegment.toLowerCase()}`)) {
    return null;
  }
  const match = GROUP_PATH_PATTERN.exec(normalized);
  if (!match) return null;
  const slug = match[1];
  return isValidMeetupSlug(slug) ? slug.toLowerCase() : null;
}

export function parseMeetupGroupUrl(
  rawUrl: string | null | undefined,
  options?: { requireIcalSuffix?: boolean },
): { slug: string; url: string } | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const checked = publicHttpsUrl(trimmed);
    if (!isMeetupHostname(checked.hostname)) return null;
    const normalized = stripMeetupLocalePrefix(checked.pathname);
    if (options?.requireIcalSuffix && !/\/events\/ical$/i.test(normalized)) {
      return null;
    }
    const slug = parseMeetupGroupPath(normalized);
    if (!slug) return null;
    return {
      slug,
      url: `https://www.meetup.com/${slug}`,
    };
  } catch {
    return null;
  }
}
