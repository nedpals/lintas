import { createHash } from 'node:crypto';
import stringify from 'safe-stable-stringify';
import { publicHttpsUrl, UrlPolicyError } from './resolver/url-policy.js';
import { BridgeError } from './errors.js';

export const MAX_SOURCE_URL_LENGTH = 2048;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function stableStringify(value: unknown): string {
  return stringify(value) ?? 'null';
}

export function fingerprint(value: unknown): string {
  return sha256Hex(stableStringify(value)).slice(0, 24);
}

/** Material content hash: ignores the directory-managed updated_at and schema hint. */
export function canonicalDocumentHash(document: Record<string, unknown>): string {
  const { updated_at: _updatedAt, $schema: _schema, ...material } = document;
  return sha256Hex(stableStringify(material));
}

export function utcSeconds(stamp: string): string {
  const ms = Date.parse(stamp);
  if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp: ${stamp}`);
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export function httpDate(stamp: string): string {
  const ms = Date.parse(stamp);
  if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp: ${stamp}`);
  return new Date(ms).toUTCString();
}

/** Advance the published second strictly when a material change lands within the same second. */
export function nextStamp(previous: string | undefined, now: Date): string {
  const nowMs = now.getTime();
  if (!previous) return now.toISOString();
  const previousMs = Date.parse(previous);
  if (!Number.isFinite(previousMs)) return now.toISOString();
  const previousSecond = Math.floor(previousMs / 1000);
  const nowSecond = Math.floor(nowMs / 1000);
  if (nowSecond > previousSecond) return new Date(nowMs).toISOString();
  return new Date((previousSecond + 1) * 1000).toISOString();
}

export function eventKeyFor(platform: string, sourceId: string, identity: string): string {
  return sha256Hex(`${platform}\n${sourceId}\n${identity}`).slice(0, 24);
}

export function etagFor(body: string): string {
  return `"${sha256Hex(body)}"`;
}

export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BridgeError('ERR_INVALID_BASE_URL', 'Public base URL must be an absolute URL.', 500);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BridgeError('ERR_INVALID_BASE_URL', 'Public base URL must use HTTP or HTTPS.', 500);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new BridgeError(
      'ERR_INVALID_BASE_URL',
      'Public base URL must not contain credentials, a query, or a fragment.',
      500,
    );
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return url.origin + (pathname === '' || pathname === '/' ? '' : pathname);
}

export function parseSourceUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new BridgeError('ERR_INVALID_REQUEST', 'A source URL string is required.', 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SOURCE_URL_LENGTH) {
    throw new BridgeError(
      'ERR_INVALID_REQUEST',
      `The source URL must be at most ${MAX_SOURCE_URL_LENGTH} characters.`,
      400,
    );
  }
  try {
    return publicHttpsUrl(trimmed);
  } catch (error) {
    if (error instanceof UrlPolicyError) {
      const status = error.code === 'ERR_BLOCKED' ? 422 : 400;
      throw new BridgeError(error.code, error.message, status);
    }
    throw error;
  }
}

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 40) || 'source';
}

export function sourceIdFor(canonicalSourceUrl: string): string {
  const url = new URL(canonicalSourceUrl);
  const host = url.hostname.replace(/^www\./, '');
  const path = url.pathname === '/' ? '' : url.pathname;
  const readable = slugify(`${host}${path}`);
  const hash = sha256Hex(canonicalSourceUrl).slice(0, 8);
  return `${readable}-${hash}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
