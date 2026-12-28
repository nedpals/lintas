import { BridgeError } from '../errors.js';
import { parseSourceUrl } from '../util.js';
import { lumaDiscoverer } from './luma.js';
import { bevyDiscoverer } from './bevy.js';
import { facebookDiscoverer } from './facebook.js';
import { meetupDiscoverer } from './meetup.js';
import { icsDiscoverer } from './ics.js';
import { websiteDiscoverer } from './website.js';
import type { Discoverer, Platform, SourceRef } from './types.js';

export const DEFAULT_DISCOVERERS: readonly Discoverer[] = Object.freeze([
  lumaDiscoverer,
  bevyDiscoverer,
  facebookDiscoverer,
  meetupDiscoverer,
  icsDiscoverer,
  websiteDiscoverer,
]);

export const DISCOVERERS_BY_PLATFORM: Readonly<Record<Platform, Discoverer>> = Object.freeze({
  luma: lumaDiscoverer,
  bevy: bevyDiscoverer,
  facebook: facebookDiscoverer,
  meetup: meetupDiscoverer,
  ics: icsDiscoverer,
  website: websiteDiscoverer,
});

export function matchListingUrl(
  url: URL,
  discoverers: readonly Discoverer[] = DEFAULT_DISCOVERERS,
): SourceRef | null {
  for (const discoverer of discoverers) {
    const match = discoverer.match(url);
    if (match) return match;
  }
  return null;
}

export function matchSource(
  rawUrl: unknown,
  discoverers: readonly Discoverer[] = DEFAULT_DISCOVERERS,
): SourceRef {
  const url = parseSourceUrl(rawUrl);
  const ref = matchListingUrl(url, discoverers);
  if (!ref) {
    throw new BridgeError('ERR_UNSUPPORTED_SOURCE', 'No discoverer supports this URL.', 422);
  }
  return ref;
}

export function platformFromString(value: string): Platform | null {
  return Object.hasOwn(DISCOVERERS_BY_PLATFORM, value) ? (value as Platform) : null;
}

export {
  lumaDiscoverer,
  bevyDiscoverer,
  facebookDiscoverer,
  meetupDiscoverer,
  icsDiscoverer,
  websiteDiscoverer,
};
export type * from './types.js';
