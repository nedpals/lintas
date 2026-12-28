import { sourceIdFor } from '../util.js';
import type { ListingRedirectPolicy, Platform, SourceRef } from './types.js';

export function makeSourceRef(
  platform: Platform,
  canonicalSourceUrl: string,
  redirectPolicy: ListingRedirectPolicy,
): SourceRef {
  return {
    platform,
    sourceUrl: canonicalSourceUrl,
    sourceId: sourceIdFor(canonicalSourceUrl),
    redirectPolicy,
  };
}
