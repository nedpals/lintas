import { BridgeError } from '../errors.js';
import { fetchPublicPage, TransportError } from '../resolver/http.js';
import type { DnsLookupFn, RequestHandlerFn } from '../resolver/http.js';
import { DEFAULT_DISCOVERERS, matchListingUrl } from './index.js';
import type { DiscoverFetch, Discoverer, SourceRef } from './types.js';

export interface DiscoverTransportOptions {
  maxRedirects?: number;
  timeoutMs?: number;
  dnsLookup?: DnsLookupFn;
  requestHandler?: RequestHandlerFn;
}

/**
 * Fetch a listing through the SSRF-safe HTTPS transport. Every redirect hop must still
 * classify as a listing; same-platform sources cannot redirect to another platform.
 */
export function createDiscoverFetch(
  discoverers: readonly Discoverer[] = DEFAULT_DISCOVERERS,
  options: DiscoverTransportOptions = {},
): DiscoverFetch {
  return async (url, fetchOptions = {}) => {
    let initial: SourceRef | null = null;
    try {
      return await fetchPublicPage(url, {
        ...options,
        maxBytes: fetchOptions.maxBytes ?? 2 * 1024 * 1024,
        validateUrl(target) {
          let parsed: URL;
          try {
            parsed = new URL(target);
          } catch {
            throw new TransportError('ERR_INVALID_URL', 'Invalid redirect location URL');
          }
          const next = matchListingUrl(parsed, discoverers);
          if (!next) {
            throw new TransportError(
              'ERR_DISALLOWED_REDIRECT',
              `Listing redirect target is not a supported source: ${target}`,
            );
          }
          if (!initial) {
            initial = next;
            return;
          }
          if (initial.redirectPolicy === 'same-platform' && next.platform !== initial.platform) {
            throw new TransportError(
              'ERR_DISALLOWED_REDIRECT',
              `Listing redirect changed platform from "${initial.platform}" to "${next.platform}".`,
            );
          }
        },
      });
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (error instanceof TransportError) {
        throw new BridgeError(error.code, error.message, error.code === 'ERR_BLOCKED' ? 422 : 502);
      }
      throw error;
    }
  };
}
