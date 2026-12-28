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
 * into the local date-time and numeric offset of the given IANA `timeZone`
 * at that exact instant.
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
  if (!frac || !/[^0]/.test(frac)) {
    return iso;
  }
  return iso.replace(/(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/, `.${frac}$1`);
}

function normalizeUrlForComparison(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^mailto:/, '')
    .replace(/^https?:\/\//, '')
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
  if (node.type === 'tag') {
    if (node.name === 'img') return node.attribs?.alt?.trim() ?? '';
    return (node.children ?? []).map((child) => extractInlineText(child as DomNodeLike)).join('');
  }
  return '';
}

const PLAIN_TEXT_OPTIONS: HtmlToTextOptions = {
  wordwrap: false,
  formatters: {
    plainLink(elem, _walk, builder) {
      const hrefRaw = (elem.attribs?.href ?? '').trim();
      const href = hrefRaw.toLowerCase().startsWith('mailto:') ? hrefRaw.slice(7) : hrefRaw;
      const innerText = extractInlineText(elem as DomNodeLike)
        .replace(/\s+/g, ' ')
        .trim();

      if (!href || UNSAFE_LINK_SCHEME_PATTERN.test(hrefRaw)) {
        if (innerText) builder.addInline(innerText);
        return;
      }
      if (!innerText) {
        builder.addInline(href);
        return;
      }
      const normLabel = normalizeUrlForComparison(innerText);
      const normHref = normalizeUrlForComparison(href);
      if (normLabel && normLabel === normHref) {
        builder.addInline(href);
        return;
      }
      if (innerText.includes(href)) {
        builder.addInline(innerText);
        return;
      }
      builder.addInline(`${innerText} (${href})`);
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
    { selector: 'h1', options: { uppercase: false } },
    { selector: 'h2', options: { uppercase: false } },
    { selector: 'h3', options: { uppercase: false } },
    { selector: 'h4', options: { uppercase: false } },
    { selector: 'h5', options: { uppercase: false } },
    { selector: 'h6', options: { uppercase: false } },
    { selector: 'ul', options: { itemPrefix: '- ' } },
    { selector: 'hr', format: 'skip' },
  ],
};

function preprocessHtmlBlockTokens(markdown: string): string {
  const tokens: Token[] = marked.lexer(markdown, { gfm: true });
  let hasHtmlBlock = false;
  for (const token of tokens) {
    if (token.type === 'html' && token.block) {
      hasHtmlBlock = true;
      break;
    }
  }
  if (!hasHtmlBlock) return markdown;

  return tokens
    .map((token) => {
      if (token.type !== 'html' || !token.block) return token.raw;
      const unwrapped = token.raw.replace(AUTOLINK_IN_HTML_PATTERN, (_m, inner: string) =>
        inner.toLowerCase().startsWith('mailto:') ? inner.slice(7) : inner,
      );
      return `${convert(unwrapped, PLAIN_TEXT_OPTIONS)}\n\n`;
    })
    .join('');
}

/**
 * Convert Markdown (and optional mixed HTML/entities) to clean plain text while
 * preserving paragraph breaks (`\n\n`), code blocks, identifiers, and links.
 */
export function markdownToPlainText(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  const prepared = preprocessHtmlBlockTokens(normalized);
  const html = marked.parse(prepared, { async: false, gfm: true });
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

function normalizeAddressToken(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCountryTokens(rawCountry: string | undefined): Set<string> {
  const tokens = new Set<string>();
  const trimmed = rawCountry?.trim();
  if (!trimmed) return tokens;

  tokens.add(normalizeAddressToken(trimmed));
  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    const names = countries.getName(upper, 'en', { select: 'all' });
    if (Array.isArray(names)) {
      for (const name of names) tokens.add(normalizeAddressToken(name));
    } else if (typeof names === 'string') {
      tokens.add(normalizeAddressToken(names));
    }
  }
  return tokens;
}

function isCountryPostalCode(candidate: string, countryCode: string | undefined): boolean {
  const value = candidate.trim().toUpperCase();
  if (!value) return false;
  const upper = countryCode?.trim().toUpperCase();
  if (upper && /^[A-Z]{2}$/.test(upper) && postcodeValidatorExistsForCountry(upper)) {
    return postcodeValidator(value, upper);
  }
  return postcodeValidator(value, 'INTL');
}

function classifyStructuredSegment(
  segmentNorm: string,
  allTokensSorted: string[],
  countryTokens: Set<string>,
  regionToken: string | undefined,
): { matched: boolean; isAnchor: boolean } {
  if (!segmentNorm) return { matched: false, isAnchor: false };

  let remainder = segmentNorm;
  let matchedAny = false;
  let isAnchor = false;

  for (const token of allTokensSorted) {
    if (!token) continue;
    const tokenPattern = new RegExp(
      `(?:^|[\\s.,;:/-])${escapeRegExp(token)}(?=$|[\\s.,;:/-])`,
      'g',
    );
    if (tokenPattern.test(remainder)) {
      matchedAny = true;
      if (countryTokens.has(token) || (regionToken !== undefined && token === regionToken)) {
        isAnchor = true;
      }
      remainder = remainder.replace(tokenPattern, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const leftover = remainder.replace(/[\s.,;:/-]+/g, '');
  if (matchedAny && leftover.length === 0) {
    return { matched: true, isAnchor };
  }
  return { matched: false, isAnchor: false };
}

function segmentMatchesLocality(
  segmentNorm: string,
  localityToken: string,
  postalToken: string | undefined,
  countryCode: string | undefined,
): boolean {
  if (segmentNorm === localityToken) return true;
  if (postalToken) {
    if (
      segmentNorm === `${localityToken} ${postalToken}` ||
      segmentNorm === `${postalToken} ${localityToken}`
    ) {
      return true;
    }
  }
  if (segmentNorm.startsWith(`${localityToken} `)) {
    const tail = segmentNorm.slice(localityToken.length + 1);
    if (isCountryPostalCode(tail, countryCode)) return true;
  }
  if (segmentNorm.endsWith(` ${localityToken}`)) {
    const head = segmentNorm.slice(0, segmentNorm.length - localityToken.length - 1);
    if (isCountryPostalCode(head, countryCode)) return true;
  }
  return false;
}

/**
 * Remove leading duplicated venue name segments and trailing structured address
 * segments (`locality`, `region`, `postalCode`, `country`, and intermediate
 * administrative segments between `locality` and a trailing `country`/`region`)
 * from a raw street/full_address string.
 */
export function normalizeAddressStreet(
  rawStreet: string | undefined,
  context: AddressContext,
): string | undefined {
  const trimmed = rawStreet?.trim();
  if (!trimmed) return undefined;

  const nameToken = context.name?.trim() ? normalizeAddressToken(context.name) : undefined;
  const localityToken = context.locality?.trim()
    ? normalizeAddressToken(context.locality)
    : undefined;
  const regionToken = context.region?.trim() ? normalizeAddressToken(context.region) : undefined;
  const postalToken = context.postalCode?.trim()
    ? normalizeAddressToken(context.postalCode)
    : undefined;
  const countryTokens = buildCountryTokens(context.country);

  if (!nameToken && !localityToken && !regionToken && !postalToken && countryTokens.size === 0) {
    return trimmed;
  }

  const segments = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (segments.length === 0) return undefined;

  if (nameToken) {
    while (segments.length > 0 && normalizeAddressToken(segments[0]) === nameToken) {
      segments.shift();
    }
  }

  const trailingTokens = new Set<string>(countryTokens);
  if (localityToken) trailingTokens.add(localityToken);
  if (regionToken) trailingTokens.add(regionToken);
  if (postalToken) trailingTokens.add(postalToken);
  const trailingTokensSorted = [...trailingTokens].sort((a, b) => b.length - a.length);

  let hadTrailingAnchor = false;
  if (trailingTokensSorted.length > 0) {
    while (segments.length > 0) {
      const lastNorm = normalizeAddressToken(segments[segments.length - 1]);
      if (
        localityToken &&
        segmentMatchesLocality(lastNorm, localityToken, postalToken, context.country)
      ) {
        segments.pop();
        continue;
      }
      const result = classifyStructuredSegment(
        lastNorm,
        trailingTokensSorted,
        countryTokens,
        regionToken,
      );
      if (!result.matched) break;
      if (result.isAnchor) hadTrailingAnchor = true;
      segments.pop();
    }
  }

  if (hadTrailingAnchor && localityToken && segments.length > 0) {
    let locIndex = -1;
    const minSearchIndex = Math.max(0, segments.length - 3);
    for (let i = segments.length - 1; i >= minSearchIndex; i--) {
      if (
        segmentMatchesLocality(
          normalizeAddressToken(segments[i]),
          localityToken,
          postalToken,
          context.country,
        )
      ) {
        locIndex = i;
        break;
      }
    }
    if (locIndex !== -1 && segments.length - 1 - locIndex <= 2) {
      segments.splice(locIndex);
    }
  }

  return segments.length > 0 ? segments.join(', ') : undefined;
}
