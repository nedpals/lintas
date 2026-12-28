import { defaultRegistry } from './defaults.js';
import { assertCompatibleDestination, ClassificationError } from './registry.js';
import {
  fetchPublicPage,
  TransportError,
  validatePublicIp,
  resolveAndValidateDns,
  resolveAndValidateAllDns,
  type DnsEntry,
  type DnsLookupFn,
  type MockResponse,
  type RequestHandlerFn,
} from './http.js';
import type { RetrievedPage } from './types.js';
import type { ClassifiedUrl } from './provider.js';

export {
  TransportError,
  validatePublicIp,
  resolveAndValidateDns,
  resolveAndValidateAllDns,
  type DnsEntry,
  type DnsLookupFn,
  type MockResponse,
  type RequestHandlerFn,
};

export interface SafeTransportOptions {
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  dnsLookup?: DnsLookupFn;
  requestHandler?: RequestHandlerFn;
}

/**
 * Fetch a public HTTPS page with default provider classification and redirect checks.
 */
export async function fetchSafePage(
  initialUrl: string,
  options?: SafeTransportOptions,
): Promise<RetrievedPage> {
  let initialClassified: ClassifiedUrl | undefined;

  try {
    return await fetchPublicPage(initialUrl, {
      ...options,
      validateUrl(url) {
        try {
          if (!initialClassified) {
            initialClassified = defaultRegistry.classifyUrl(url);
          } else {
            const nextClassified = defaultRegistry.classifyUrl(url);
            assertCompatibleDestination(initialClassified, nextClassified);
          }
        } catch (err: any) {
          if (err instanceof ClassificationError) {
            throw new TransportError(err.code, err.message);
          }
          throw err;
        }
      },
    });
  } catch (err: any) {
    if (err instanceof ClassificationError) {
      throw new TransportError(err.code, err.message);
    }
    throw err;
  }
}
