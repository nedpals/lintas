import { ADDRCONFIG } from 'node:dns';
import * as dns from 'node:dns/promises';
import * as https from 'node:https';
import { isPublicIp, publicHttpsUrl, UrlPolicyError } from './url-policy.js';
import type { RetrievedPage } from './types.js';

export class TransportError extends Error {
  code: string;
  statusCode?: number;
  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface DnsEntry {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsEntry[]>;

export interface MockResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type RequestHandlerFn = (url: URL, options: https.RequestOptions) => Promise<MockResponse>;

export interface PublicFetchOptions {
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  dnsLookup?: DnsLookupFn;
  requestHandler?: RequestHandlerFn;
  validateUrl?: (url: string) => void;
}

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const SUPPORTED_REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * Accept a public unicast IP address. IPv6 must also be in 2000::/3.
 * Throw TransportError with ERR_BLOCKED for private or reserved addresses.
 */
export function validatePublicIp(ipString: string): void {
  if (!isPublicIp(ipString)) {
    throw new TransportError('ERR_BLOCKED', `Resolved address is private or reserved: ${ipString}`);
  }
}

/**
 * Check every DNS address and return the first one.
 * Apply timeoutMs when supplied.
 */
export async function resolveAndValidateDns(
  hostname: string,
  customLookup?: DnsLookupFn,
  timeoutMs?: number,
): Promise<DnsEntry> {
  const entries = await resolveAndValidateAllDns(hostname, customLookup, timeoutMs);
  return entries[0];
}

/**
 * Check every DNS address and return all of them, IPv4 first, for connection pinning.
 * Connecting may only use these addresses, so one unreachable address can fall back
 * to the next. ADDRCONFIG skips address families the host has no route for.
 * Apply timeoutMs when supplied.
 */
export async function resolveAndValidateAllDns(
  hostname: string,
  customLookup?: DnsLookupFn,
  timeoutMs?: number,
): Promise<DnsEntry[]> {
  let entries: DnsEntry[];

  const lookupPromise = (async () => {
    if (customLookup) {
      return await customLookup(hostname);
    }
    const results = await dns.lookup(hostname, { all: true, hints: ADDRCONFIG });
    return results.map((r) => ({ address: r.address, family: r.family }));
  })();

  if (timeoutMs !== undefined && timeoutMs > 0) {
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TransportError('ERR_TIMEOUT', `DNS resolution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      entries = await Promise.race([lookupPromise, timeoutPromise]);
    } catch (err: any) {
      if (err instanceof TransportError) throw err;
      throw new TransportError(
        'ERR_DNS_RESOLUTION',
        `DNS resolution failed for "${hostname}": ${err.message}`,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    try {
      entries = await lookupPromise;
    } catch (err: any) {
      throw new TransportError(
        'ERR_DNS_RESOLUTION',
        `DNS resolution failed for "${hostname}": ${err.message}`,
      );
    }
  }

  if (!entries || entries.length === 0) {
    throw new TransportError('ERR_DNS_RESOLUTION', `No DNS records found for "${hostname}"`);
  }

  for (const entry of entries) {
    validatePublicIp(entry.address);
  }

  return [...entries].sort((a, b) => a.family - b.family);
}

/**
 * Build a `lookup` option that answers only with already validated addresses.
 * Node's autoSelectFamily asks for all of them and tries each in turn.
 */
export function pinnedLookup(entries: DnsEntry[]): https.RequestOptions['lookup'] {
  return (_hostname, opts: any, callback: any) => {
    if (typeof opts === 'function') {
      callback = opts;
      opts = {};
    }
    if (opts && opts.all) {
      callback(
        null,
        entries.map((entry) => ({ address: entry.address, family: entry.family })),
      );
    } else {
      callback(null, entries[0].address, entries[0].family);
    }
  };
}

/**
 * Fetch a public HTTPS page with public DNS pinning and redirect checks.
 * Limit body size and apply one deadline across DNS, redirects, and streaming.
 */
export async function fetchPublicPage(
  url: string,
  options?: PublicFetchOptions,
): Promise<RetrievedPage> {
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const deadline = Date.now() + timeoutMs;

  function getRemainingTimeoutMs(): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new TransportError('ERR_TIMEOUT', `Request timed out after ${timeoutMs}ms`);
    }
    return remaining;
  }

  let currentUrl = url;
  let redirectCount = 0;

  while (true) {
    getRemainingTimeoutMs();

    try {
      publicHttpsUrl(currentUrl);
    } catch (err: any) {
      if (err instanceof UrlPolicyError) {
        throw new TransportError(err.code, err.message);
      }
      throw err;
    }

    if (options?.validateUrl) {
      options.validateUrl(currentUrl);
    }

    const parsedUrl = new URL(currentUrl);

    const dnsRemaining = getRemainingTimeoutMs();
    const pinned = await resolveAndValidateAllDns(
      parsedUrl.hostname.replace(/^\[|\]$/g, ''),
      options?.dnsLookup,
      dnsRemaining,
    );

    // The request shares the same deadline as DNS and earlier redirects.
    const reqRemaining = getRemainingTimeoutMs();
    let response: MockResponse;

    if (options?.requestHandler) {
      let timer: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TransportError('ERR_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
        }, reqRemaining);
      });

      try {
        response = await Promise.race([
          options.requestHandler(parsedUrl, {
            hostname: parsedUrl.hostname,
            port: 443,
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'GET',
            headers: {
              'Accept-Encoding': 'identity',
            },
          }),
          timeoutPromise,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      response = await executeHttpsRequest(parsedUrl, pinned, maxBytes, reqRemaining);
    }

    const contentEncoding = response.headers['content-encoding'];
    if (contentEncoding && contentEncoding !== 'identity') {
      throw new TransportError(
        'ERR_UNSUPPORTED_ENCODING',
        `Unsupported Content-Encoding "${contentEncoding}". Only identity is supported.`,
      );
    }

    if (response.body && Buffer.byteLength(response.body, 'utf-8') > maxBytes) {
      throw new TransportError(
        'ERR_BODY_TOO_LARGE',
        `Response body exceeded limit of ${maxBytes} bytes`,
      );
    }

    if (response.statusCode >= 300 && response.statusCode < 400) {
      if (!SUPPORTED_REDIRECT_CODES.has(response.statusCode)) {
        throw new TransportError(
          'ERR_UNSUPPORTED_REDIRECT',
          `Unsupported redirect status code ${response.statusCode}`,
        );
      }

      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new TransportError(
          'ERR_TOO_MANY_REDIRECTS',
          `Exceeded maximum redirect limit of ${maxRedirects} hops`,
        );
      }

      const rawLocation = Array.isArray(response.headers.location)
        ? response.headers.location[0]
        : response.headers.location;

      if (!rawLocation) {
        throw new TransportError('ERR_FETCH_FAILED', 'Redirect response missing location header');
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(rawLocation, currentUrl).toString();
      } catch {
        throw new TransportError('ERR_INVALID_URL', 'Invalid redirect location URL');
      }

      currentUrl = nextUrl;
      continue;
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new TransportError(
        'ERR_HTTP_STATUS',
        `HTTP request to "${currentUrl}" failed with status ${response.statusCode}`,
        response.statusCode,
      );
    }

    return {
      html: response.body,
      finalUrl: currentUrl,
      contentType: Array.isArray(response.headers['content-type'])
        ? response.headers['content-type'][0]
        : response.headers['content-type'],
    };
  }
}

function executeHttpsRequest(
  url: URL,
  pinnedDns: DnsEntry[],
  maxBytes: number,
  timeoutMs: number,
): Promise<MockResponse> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    let bytesReceived = 0;
    const chunks: Buffer[] = [];
    let completed = false;

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      completed = true;
    }

    const req = https.request(
      {
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: 443,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'identity',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
        },
        lookup: pinnedLookup(pinnedDns),
      },
      (res) => {
        const contentEncoding = res.headers['content-encoding'];
        if (contentEncoding && contentEncoding !== 'identity') {
          cleanup();
          res.destroy();
          req.destroy();
          return reject(
            new TransportError(
              'ERR_UNSUPPORTED_ENCODING',
              `Unsupported Content-Encoding "${contentEncoding}". Only identity is supported.`,
            ),
          );
        }

        const contentLength = res.headers['content-length'];
        if (contentLength && parseInt(contentLength, 10) > maxBytes) {
          cleanup();
          res.destroy();
          req.destroy();
          return reject(
            new TransportError(
              'ERR_BODY_TOO_LARGE',
              `Content-Length ${contentLength} exceeds limit of ${maxBytes} bytes`,
            ),
          );
        }

        res.on('data', (chunk: Buffer) => {
          bytesReceived += chunk.length;
          if (bytesReceived > maxBytes) {
            cleanup();
            res.destroy();
            req.destroy();
            return reject(
              new TransportError(
                'ERR_BODY_TOO_LARGE',
                `Response body exceeded limit of ${maxBytes} bytes`,
              ),
            );
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          cleanup();
          const body = Buffer.concat(chunks).toString('utf-8');
          resolve({
            statusCode: res.statusCode || 200,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body,
          });
        });

        res.on('error', (err) => {
          cleanup();
          reject(new TransportError('ERR_FETCH_FAILED', `Response stream error: ${err.message}`));
        });
      },
    );

    req.on('error', (err) => {
      cleanup();
      reject(new TransportError('ERR_FETCH_FAILED', `Request error: ${err.message}`));
    });

    timer = setTimeout(() => {
      if (!completed) {
        cleanup();
        req.destroy();
        reject(new TransportError('ERR_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    req.end();
  });
}
