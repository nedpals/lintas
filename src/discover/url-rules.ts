export const LUMA_HOSTNAMES = new Set(['lu.ma', 'www.lu.ma', 'luma.com', 'www.luma.com']);

export const LUMA_RESERVED_PATHS = new Set([
  '',
  '/',
  '/create',
  '/pricing',
  '/login',
  '/signin',
  '/signup',
  '/register',
  '/settings',
  '/calendar',
  '/discover',
  '/explore',
  '/about',
  '/legal',
  '/terms',
  '/privacy',
  '/home',
  '/download',
  '/ios',
  '/android',
]);

export const FACEBOOK_HOSTNAMES = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'mbasic.facebook.com',
]);

export {
  isMeetupHostname,
  MEETUP_HOSTNAMES,
  MEETUP_RESERVED_PATHS,
} from '../resolver/providers/meetup/url.js';

export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

export function isLumaHostname(hostname: string): boolean {
  return LUMA_HOSTNAMES.has(normalizeHostname(hostname));
}

export function isFacebookHostname(hostname: string): boolean {
  return FACEBOOK_HOSTNAMES.has(normalizeHostname(hostname));
}
