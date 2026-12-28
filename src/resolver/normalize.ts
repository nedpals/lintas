/**
 * Shared normalization helpers backed by established libraries:
 * - `luxon` for IANA timezone offset conversion
 * - `marked` + `html-to-text` + `entities` for Markdown/HTML to plain text
 * - `i18n-iso-countries` + `postcode-validator` for structured address deduplication
 */

import { decodeHTML } from 'entities';
import { convert, type HtmlToTextOptions } from 'html-to-text';
import countries from 'i18n-iso-countries';
import { DateTime } from 'luxon';
import { marked, type Token } from 'marked';
import { postcodeValidator, postcodeValidatorExistsForCountry } from 'postcode-validator';
import type { Candidate } from './types.js';

const OFFSET_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$/;
const EXPLICIT_UTC_ZONE_PATTERN =
  /^(?:utc|uct|gmt|zulu|universal|etc\/(?:utc|uct|gmt(?:[+-]?0)?))$/i;
const UNSAFE_LINK_SCHEME_PATTERN = /^(?:javascript|data|vbscript):/i;
const AUTOLINK_IN_HTML_PATTERN =
  /<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/gi;

export { decodeHTML as decodeHtmlEntities };

/**
 * Convert an RFC 3339 timestamp with an explicit offset (`Z` or `±HH:MM`)
 * into the local date-time and numeric offset of `timeZone` at that instant.
 */
export function formatTimestampInTimeZone(raw: string, timeZone: string | undefined): string {
  const tz = timeZone?.trim();
  if (!tz) return raw;
  const match = OFFSET_DATETIME_PATTERN.exec(raw);
  if (!match) return raw;

  const dt = DateTime.fromISO(raw, { setZone: true });
  if (!dt.isValid) return raw;
  const zoned = dt.setZone(tz);
  if (!zoned.isValid) return raw;

  if (raw.endsWith('Z') && zoned.offset === 0 && EXPLICIT_UTC_ZONE_PATTERN.test(tz)) {
    return raw;
  }
  const iso = zoned.toISO({ includeOffset: true, suppressMilliseconds: true });
  if (!iso) return raw;

  const frac = match[1];
  return frac && /[^0]/.test(frac)
    ? iso.replace(/(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/, `.${frac}$1`)
    : iso;
}

function normalizeUrlForComparison(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:mailto:|https?:\/\/)/, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

interface DomNodeLike {
  type?: string;
  data?: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: unknown[];
}

function extractInlineText(node: DomNodeLike): string {
  if (node.type === 'text') return node.data ?? '';
  if (node.type !== 'tag') return '';
  if (node.name === 'img') return node.attribs?.alt?.trim() ?? '';
  return (node.children ?? []).map((child) => extractInlineText(child as DomNodeLike)).join('');
}

const HEADING_SELECTORS = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const).map((selector) => ({
  selector,
  options: { uppercase: false },
}));

const PLAIN_TEXT_OPTIONS: HtmlToTextOptions = {
  wordwrap: false,
  formatters: {
    plainLink(elem, _walk, builder) {
      const hrefRaw = (elem.attribs?.href ?? '').trim();
      const href = hrefRaw.replace(/^mailto:/i, '');
      const label = extractInlineText(elem as DomNodeLike)
        .replace(/\s+/g, ' ')
        .trim();

      if (!href || UNSAFE_LINK_SCHEME_PATTERN.test(hrefRaw)) {
        if (label) builder.addInline(label);
        return;
      }
      if (!label || normalizeUrlForComparison(label) === normalizeUrlForComparison(href)) {
        builder.addInline(href);
        return;
      }
      builder.addInline(label.includes(href) ? label : `${label} (${href})`);
    },
    imgAltOnly(elem, _walk, builder) {
      const alt = elem.attribs?.alt?.trim();
      if (alt) builder.addInline(alt);
    },
  },
  selectors: [
    { selector: 'a', format: 'plainLink' },
    { selector: 'img', format: 'imgAltOnly' },
    { selector: 'blockquote', format: 'block' },
    ...HEADING_SELECTORS,
    { selector: 'ul', options: { itemPrefix: '- ' } },
    { selector: 'hr', format: 'skip' },
  ],
};

function unwrapHtmlBlocks(markdown: string): string {
  const tokens: Token[] = marked.lexer(markdown, { gfm: true });
  if (!tokens.some((token) => token.type === 'html' && token.block)) return markdown;
  return tokens
    .map((token) => {
      if (token.type !== 'html' || !token.block) return token.raw;
      const unwrapped = token.raw.replace(AUTOLINK_IN_HTML_PATTERN, (_m, inner: string) =>
        inner.replace(/^mailto:/i, ''),
      );
      return `${convert(unwrapped, PLAIN_TEXT_OPTIONS)}\n\n`;
    })
    .join('');
}

/**
 * Convert Markdown (and optional mixed HTML/entities) to plain text while
 * preserving paragraph breaks (`\n\n`), code blocks, identifiers, and links.
 */
export function markdownToPlainText(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';
  const html = marked.parse(unwrapHtmlBlocks(normalized), { async: false, gfm: true });
  return convert(html, PLAIN_TEXT_OPTIONS)
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface AddressContext {
  name?: string;
  locality?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

function normalizeToken(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCountryTokens(rawCountry: string | undefined): Set<string> {
  const tokens = new Set<string>();
  const trimmed = rawCountry?.trim();
  if (!trimmed) return tokens;

  tokens.add(normalizeToken(trimmed));
  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    const names = countries.getName(upper, 'en', { select: 'all' });
    for (const name of Array.isArray(names) ? names : names ? [names] : []) {
      tokens.add(normalizeToken(name));
    }
  }
  return tokens;
}

function isPostalCode(candidate: string, countryCode: string | undefined): boolean {
  const value = candidate.trim().toUpperCase();
  if (!value) return false;
  const upper = countryCode?.trim().toUpperCase();
  return upper && /^[A-Z]{2}$/.test(upper) && postcodeValidatorExistsForCountry(upper)
    ? postcodeValidator(value, upper)
    : postcodeValidator(value, 'INTL');
}

function matchStructuredSegment(
  segmentNorm: string,
  tokensSorted: string[],
  countryTokens: Set<string>,
  localityToken: string | undefined,
  regionToken: string | undefined,
  countryCode: string | undefined,
): { matched: boolean; isAnchor: boolean; hasLocality: boolean } {
  let remainder = segmentNorm;
  let matchedAny = false;
  let isAnchor = false;
  let hasLocality = false;

  for (const token of tokensSorted) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?:^|[\\s.,;:/-])${escaped}(?=$|[\\s.,;:/-])`, 'g');
    if (pattern.test(remainder)) {
      matchedAny = true;
      if (countryTokens.has(token) || token === regionToken) isAnchor = true;
      if (token === localityToken) hasLocality = true;
      remainder = remainder.replace(pattern, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const leftover = remainder.replace(/^[\s.,;:/-]+|[\s.,;:/-]+$/g, '');
  const matched =
    matchedAny && (leftover.length === 0 || (hasLocality && isPostalCode(leftover, countryCode)));
  return { matched, isAnchor, hasLocality };
}

/**
 * Strip leading duplicated venue names and trailing structured address segments
 * (`locality`, `region`, `postalCode`, `country`, plus up to 2 intermediate admin
 * segments between `locality` and a trailing `country`/`region`) from a street string.
 */
export function normalizeAddressStreet(
  rawStreet: string | undefined,
  context: AddressContext,
): string | undefined {
  const trimmed = rawStreet?.trim();
  if (!trimmed) return undefined;

  const nameToken = context.name?.trim() ? normalizeToken(context.name) : undefined;
  const localityToken = context.locality?.trim() ? normalizeToken(context.locality) : undefined;
  const regionToken = context.region?.trim() ? normalizeToken(context.region) : undefined;
  const postalToken = context.postalCode?.trim() ? normalizeToken(context.postalCode) : undefined;
  const countryTokens = buildCountryTokens(context.country);

  const tokensSorted = [
    ...new Set([
      ...countryTokens,
      ...[localityToken, regionToken, postalToken].filter((t): t is string => Boolean(t)),
    ]),
  ].sort((a, b) => b.length - a.length);

  if (!nameToken && tokensSorted.length === 0) return trimmed;

  const segments = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  while (nameToken && segments.length > 0 && normalizeToken(segments[0]) === nameToken) {
    segments.shift();
  }

  const classify = (segment: string) =>
    matchStructuredSegment(
      normalizeToken(segment),
      tokensSorted,
      countryTokens,
      localityToken,
      regionToken,
      context.country,
    );

  let hadTrailingAnchor = false;
  while (tokensSorted.length > 0 && segments.length > 0) {
    const result = classify(segments[segments.length - 1]);
    if (!result.matched) break;
    if (result.isAnchor) hadTrailingAnchor = true;
    segments.pop();
  }

  if (hadTrailingAnchor && localityToken && segments.length > 0) {
    for (let i = segments.length - 1; i >= Math.max(0, segments.length - 3); i--) {
      const result = classify(segments[i]);
      if (result.matched && result.hasLocality) {
        segments.splice(i);
        break;
      }
    }
  }

  return segments.length > 0 ? segments.join(', ') : undefined;
}

/**
 * Deduplicate `physical.address.street` in place against `physical`'s venue name
 * and structured address fields, dropping `street` (or empty `address`) if nothing remains.
 */
export function normalizePhysicalAddress(
  physical: NonNullable<NonNullable<Candidate['location']>['physical']>,
): void {
  const addr = physical.address;
  if (!addr?.street) return;

  const cleaned = normalizeAddressStreet(addr.street, {
    name: physical.name,
    locality: addr.locality,
    region: addr.region,
    postalCode: addr.postal_code,
    country: addr.country,
  });
  if (cleaned) {
    physical.address = { ...addr, street: cleaned };
    return;
  }

  const { street: _dropped, ...rest } = addr;
  if (Object.keys(rest).length > 0) {
    physical.address = rest;
  } else {
    delete physical.address;
  }
  if (!physical.name) {
    physical.status = 'to_be_announced';
  }
}
