/**
 * Pure normalization helpers shared across resolver providers.
 */

const OFFSET_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const UTC_TIME_ZONES = new Set([
  'utc',
  'etc/utc',
  'etc/uct',
  'etc/gmt',
  'etc/gmt0',
  'etc/gmt+0',
  'etc/gmt-0',
  'gmt',
  'gmt0',
  'gmt+0',
  'gmt-0',
  'uct',
  'universal',
  'zulu',
]);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function isValidIanaTimeZone(value: string): boolean {
  if (!value || /^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/**
 * Convert an RFC 3339 timestamp with an explicit offset (`Z` or `±HH:MM`)
 * into the local date-time and numeric offset of the given IANA `timeZone`
 * at that exact instant.
 *
 * - Date-only values, offsetless clock times, and invalid inputs are returned unchanged.
 * - Fractional seconds that are all zeros (e.g. `.000`) are dropped; non-zero
 *   fractional seconds are preserved verbatim.
 * - Explicit UTC zones (`UTC`, `Etc/UTC`, `Etc/GMT`, etc.) keep `Z` when the
 *   input already uses `Z`. Non-UTC zero-offset zones (e.g. `Europe/London` in
 *   winter) emit `+00:00`.
 */
export function formatTimestampInTimeZone(raw: string, timeZone: string | undefined): string {
  const tz = timeZone?.trim();
  if (!tz || !isValidIanaTimeZone(tz)) return raw;

  const match = OFFSET_DATETIME_PATTERN.exec(raw);
  if (!match) return raw;

  const [
    ,
    yearStr,
    monthStr,
    dayStr,
    hourStr,
    minuteStr,
    secondStr,
    fracStr,
    offsetToken,
    offsetSign,
    offsetHoursStr,
    offsetMinutesStr,
  ] = match;

  if (offsetToken === 'Z' && UTC_TIME_ZONES.has(tz.toLowerCase())) {
    return raw;
  }

  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);

  // Verify the calendar date and wall clock components are real (reject e.g. Feb 30).
  const nominalUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    nominalUtc.getUTCFullYear() !== year ||
    nominalUtc.getUTCMonth() !== month - 1 ||
    nominalUtc.getUTCDate() !== day ||
    nominalUtc.getUTCHours() !== hour ||
    nominalUtc.getUTCMinutes() !== minute ||
    nominalUtc.getUTCSeconds() !== second
  ) {
    return raw;
  }

  let encodedOffsetMinutes = 0;
  if (offsetToken !== 'Z') {
    const oh = Number(offsetHoursStr);
    const om = Number(offsetMinutesStr);
    if (oh > 23 || om > 59) return raw;
    encodedOffsetMinutes = (offsetSign === '-' ? -1 : 1) * (oh * 60 + om);
  }

  const instantSeconds = Math.floor(nominalUtc.getTime() / 1000) - encodedOffsetMinutes * 60;
  const instant = new Date(instantSeconds * 1000);

  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      numberingSystem: 'latn',
    }).formatToParts(instant);
  } catch {
    return raw;
  }

  const values: Record<string, string> = {};
  for (const part of parts) {
    values[part.type] = part.value;
  }

  if (
    !values.year ||
    !values.month ||
    !values.day ||
    !values.hour ||
    !values.minute ||
    !values.second
  ) {
    return raw;
  }

  const localYear = Number(values.year);
  const localMonth = Number(values.month);
  const localDay = Number(values.day);
  // Some runtimes/locales emit "24" for midnight even with hourCycle: 'h23'.
  const localHour = Number(values.hour) % 24;
  const localMinute = Number(values.minute);
  const localSecond = Number(values.second);

  const localSeconds = Math.floor(
    Date.UTC(localYear, localMonth - 1, localDay, localHour, localMinute, localSecond) / 1000,
  );
  const zoneOffsetMinutes = Math.round((localSeconds - instantSeconds) / 60);

  const fracSuffix = fracStr && /[^0]/.test(fracStr) ? `.${fracStr}` : '';
  const formattedOffset =
    zoneOffsetMinutes === 0 && UTC_TIME_ZONES.has(tz.toLowerCase())
      ? 'Z'
      : formatUtcOffset(zoneOffsetMinutes);

  return (
    `${String(localYear).padStart(4, '0')}-${pad2(localMonth)}-${pad2(localDay)}` +
    `T${pad2(localHour)}:${pad2(localMinute)}:${pad2(localSecond)}` +
    `${fracSuffix}${formattedOffset}`
  );
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00B7',
  copy: '\u00A9',
};

const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const HR_PATTERN = /^\s{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX_HEADING_PATTERN = /^\s{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const BLOCKQUOTE_PREFIX_PATTERN = /^\s{0,3}>[ \t]?/;
const UNORDERED_LIST_PATTERN = /^([ \t]*)[*+-][ \t]+(.*)$/;
const ORDERED_LIST_PATTERN = /^([ \t]*)(\d+)[.)][ \t]+(.*)$/;
const HTML_TAG_PATTERN = /<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/gi;
const AUTOLINK_PATTERN =
  /<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/gi;
const UNSAFE_LINK_SCHEME_PATTERN = /^(?:javascript|data|vbscript):/i;
const BARE_URL_PATTERN = /https?:\/\/[^\s<>]+/gi;
const ESCAPABLE_MARKDOWN_CHAR_PATTERN = /\\([\\`*_{}[\]()#+\-.!~|:<>&])/g;

function isValidHtmlCodePoint(codePoint: number): boolean {
  return (
    Number.isInteger(codePoint) &&
    codePoint > 0 &&
    codePoint <= 0x10ffff &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const codePoint = Number.parseInt(lower.slice(2), 16);
      return isValidHtmlCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    if (lower.startsWith('#')) {
      const codePoint = Number.parseInt(lower.slice(1), 10);
      return isValidHtmlCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    return NAMED_HTML_ENTITIES[lower] ?? match;
  });
}

function normalizeUrlForComparison(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function stripInlineEmphasis(input: string): string {
  let out = input;
  for (let pass = 0; pass < 3; pass++) {
    const prev = out;
    // Strikethrough: ~~text~~
    out = out.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
    // Strong+emphasis: ***text*** and ___text___
    out = out.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, '$1');
    out = out.replace(/(?<![A-Za-z0-9_])___(?=\S)([\s\S]*?\S)___(?![A-Za-z0-9_])/g, '$1');
    // Strong: **text** and __text__
    out = out.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1');
    out = out.replace(/(?<![A-Za-z0-9_])__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9_])/g, '$1');
    // Emphasis: *text* and _text_ (avoid "2 * 3 = 6" and "snake_case_name")
    out = out.replace(/(?<!\*)\*(?=[^\s*])((?:[^*\n]|\*\*)*?[^\s*])\*(?!\*)/g, '$1');
    out = out.replace(/(?<![A-Za-z0-9_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![A-Za-z0-9_])/g, '$1');
    if (out === prev) break;
  }
  return out;
}

function findMatchingBracket(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function cleanLinkDestination(rawTarget: string): string {
  let target = rawTarget.trim();
  if (!target) return '';
  // Angle-bracketed destination: <https://example.com/foo_(bar)>
  if (target.startsWith('<')) {
    const closeAngle = target.indexOf('>');
    if (closeAngle !== -1) {
      return target.slice(1, closeAngle).trim();
    }
  }
  // Optional link title after URL: https://example.com "Title"
  const titleMatch = /^(\S+)\s+["'][\s\S]*["']$/.exec(target);
  if (titleMatch) {
    target = titleMatch[1];
  }
  return target.trim();
}

function formatLinkText(label: string, destination: string): string {
  if (!destination || UNSAFE_LINK_SCHEME_PATTERN.test(destination)) {
    return label;
  }
  if (!label) {
    return destination;
  }
  if (label.includes(destination)) {
    return label;
  }
  const normLabel = normalizeUrlForComparison(label);
  const normDest = normalizeUrlForComparison(destination);
  if (normLabel && normLabel === normDest) {
    return destination;
  }
  return `${label} (${destination})`;
}

function replaceInlineCodeSpans(text: string, putStash: (value: string) => string): string {
  if (!text.includes('`')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      out += text[i];
      i++;
      continue;
    }
    let tickEnd = i;
    while (tickEnd < text.length && text[tickEnd] === '`') tickEnd++;
    const tickLen = tickEnd - i;

    let search = tickEnd;
    let closeStart = -1;
    while (search < text.length) {
      const nextTick = text.indexOf('`', search);
      if (nextTick === -1) break;
      let nextEnd = nextTick;
      while (nextEnd < text.length && text[nextEnd] === '`') nextEnd++;
      if (nextEnd - nextTick === tickLen) {
        closeStart = nextTick;
        break;
      }
      search = nextEnd;
    }

    if (closeStart === -1) {
      out += text.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }

    let body = text.slice(tickEnd, closeStart);
    if (body.length >= 2 && body.startsWith(' ') && body.endsWith(' ') && /[^ ]/.test(body)) {
      body = body.slice(1, -1);
    }
    out += putStash(body);
    i = closeStart + tickLen;
  }
  return out;
}

/**
 * Convert Markdown (and optional mixed HTML/entities) to clean plain text while
 * preserving paragraph breaks (`\n\n`), identifiers with underscores, arithmetic
 * asterisks, code block bodies, and balanced-parenthesis URLs.
 */
export function markdownToPlainText(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  // Choose sentinel delimiters guaranteed not to appear in the input.
  let sentinel = '\uE000';
  while (normalized.includes(sentinel)) {
    sentinel += '\uE000';
    if (sentinel.length > 16) break;
  }
  let endSentinel = '\uE001';
  while (normalized.includes(endSentinel)) {
    endSentinel += '\uE001';
    if (endSentinel.length > 16) break;
  }

  const stash: string[] = [];
  const putStash = (value: string): string => {
    const token = `${sentinel}${stash.length}${endSentinel}`;
    stash.push(value);
    return token;
  };
  const restorePattern = new RegExp(`${sentinel}(\\d+)${endSentinel}`, 'g');
  const restoreStash = (text: string): string => {
    let out = text;
    // Nested stash items (e.g. escaped chars or code spans inside links) may require multiple passes.
    for (let pass = 0; pass < 4; pass++) {
      const next = out.replace(
        restorePattern,
        (_match, idxStr: string) => stash[Number(idxStr)] ?? '',
      );
      if (next === out) break;
      out = next;
    }
    return out;
  };

  const replaceInlineCodeAndEscapes = (text: string): string => {
    // Inline code spans first (supports multi-backtick spans with embedded backticks).
    let out = replaceInlineCodeSpans(text, putStash);
    // Backslash-escaped Markdown punctuation outside code spans.
    out = out.replace(ESCAPABLE_MARKDOWN_CHAR_PATTERN, (_match, ch: string) => putStash(ch));
    // Markdown autolinks before HTML tag stripping so <https://...> is not deleted.
    out = out.replace(AUTOLINK_PATTERN, (_match, inner: string) =>
      putStash(inner.toLowerCase().startsWith('mailto:') ? inner.slice(7) : inner),
    );
    return out;
  };

  const protectBareUrls = (text: string): string => {
    if (!text.includes('://')) return text;
    return text.replace(BARE_URL_PATTERN, (match) => {
      // Keep trailing emphasis markers (and sentence punctuation after them) outside the stash
      // so **https://example.com/**. unwraps cleanly.
      const trailing = /([*~]+)([.,;:!?)]*)$/.exec(match);
      if (!trailing) return putStash(match);
      return `${putStash(match.slice(0, trailing.index))}${trailing[0]}`;
    });
  };

  const stripHtmlTagsAndEntities = (text: string): string => {
    if (!text.includes('<') && !text.includes('&')) return text;
    let out = text
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/li>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|blockquote|tr)>/gi, '\n\n')
      .replace(HTML_TAG_PATTERN, '');
    out = decodeHtmlEntities(out);
    return out;
  };

  const processLinksAndImages = (text: string): string => {
    if (!text.includes('](')) return text;
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (text.indexOf('](', i) === -1) {
        out += text.slice(i);
        break;
      }
      const isImage = text[i] === '!' && text[i + 1] === '[';
      const bracketStart = isImage ? i + 1 : text[i] === '[' ? i : -1;
      if (bracketStart === -1) {
        out += text[i];
        i++;
        continue;
      }

      const bracketEnd = findMatchingBracket(text, bracketStart);
      if (bracketEnd === -1 || text[bracketEnd + 1] !== '(') {
        out += text[i];
        i++;
        continue;
      }

      const parenEnd = findMatchingParen(text, bracketEnd + 1);
      if (parenEnd === -1) {
        out += text[i];
        i++;
        continue;
      }

      const rawLabel = text.slice(bracketStart + 1, bracketEnd);
      const rawDest = text.slice(bracketEnd + 2, parenEnd);
      const cleanedLabel = stripInlineEmphasis(processLinksAndImages(rawLabel)).trim();

      if (isImage) {
        if (cleanedLabel) {
          out += putStash(cleanedLabel);
        }
      } else {
        const dest = cleanLinkDestination(restoreStash(rawDest));
        const formatted = formatLinkText(restoreStash(cleanedLabel), dest);
        out += putStash(formatted);
      }

      i = parenEnd + 1;
    }
    return out;
  };

  const processInline = (line: string): string => {
    const withLinks = processLinksAndImages(line);
    const withProtectedUrls = protectBareUrls(withLinks);
    const withoutEmphasis = stripInlineEmphasis(withProtectedUrls);
    return restoreStash(withoutEmphasis);
  };

  // Phase 1: split fenced code blocks from normal Markdown lines.
  const segments: Array<{ kind: 'code' | 'text'; lines: string[] }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let currentLines: string[] = [];

  const flushSegment = (kind: 'code' | 'text') => {
    if (currentLines.length > 0) {
      segments.push({ kind, lines: currentLines });
      currentLines = [];
    }
  };

  for (const line of normalized.split('\n')) {
    if (inFence) {
      const closePattern = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closePattern.test(line)) {
        flushSegment('code');
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      } else {
        currentLines.push(line);
      }
      continue;
    }

    const openMatch = FENCE_OPEN_PATTERN.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      if (marker[0] !== '`' || !info.includes('`')) {
        flushSegment('text');
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
    }

    currentLines.push(line);
  }
  flushSegment(inFence ? 'code' : 'text');

  // Phase 2: transform text segments line-by-line; leave fenced code verbatim.
  const outLines: string[] = [];

  for (const segment of segments) {
    if (segment.kind === 'code') {
      outLines.push(...segment.lines);
      continue;
    }

    // Protect code spans, escapes, and autolinks before stripping HTML tags.
    const prepared = segment.lines
      .map((line) => stripHtmlTagsAndEntities(replaceInlineCodeAndEscapes(line)))
      .join('\n');

    for (const rawLine of prepared.split('\n')) {
      const trimmedRight = rawLine.replace(/[ \t]+$/, '');
      if (!trimmedRight.trim()) {
        outLines.push('');
        continue;
      }

      if (HR_PATTERN.test(trimmedRight)) {
        outLines.push('');
        continue;
      }

      // Strip leading blockquote markers (supports nested "> > ").
      let line = trimmedRight;
      while (BLOCKQUOTE_PREFIX_PATTERN.test(line)) {
        line = line.replace(BLOCKQUOTE_PREFIX_PATTERN, '');
      }

      if (!line.trim()) {
        outLines.push('');
        continue;
      }

      const headingMatch = ATX_HEADING_PATTERN.exec(line);
      if (headingMatch) {
        outLines.push(processInline(headingMatch[1]).trim());
        continue;
      }

      const unorderedMatch = UNORDERED_LIST_PATTERN.exec(line);
      if (unorderedMatch) {
        const [, indent, content] = unorderedMatch;
        outLines.push(`${indent}- ${processInline(content).trim()}`);
        continue;
      }

      const orderedMatch = ORDERED_LIST_PATTERN.exec(line);
      if (orderedMatch) {
        const [, indent, num, content] = orderedMatch;
        outLines.push(`${indent}${num}. ${processInline(content).trim()}`);
        continue;
      }

      outLines.push(processInline(line).trim());
    }
  }

  return outLines
    .join('\n')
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

const COUNTRY_ALIASES: Record<string, string[]> = {
  US: ['usa', 'u.s.', 'u.s.a.', 'united states', 'united states of america'],
  GB: [
    'uk',
    'u.k.',
    'united kingdom',
    'united kingdom of great britain and northern ireland',
    'great britain',
    'england',
    'scotland',
    'wales',
    'northern ireland',
  ],
  PH: ['philippines', 'republic of the philippines'],
  SG: ['singapore', 'republic of singapore'],
  AE: ['uae', 'u.a.e.', 'united arab emirates'],
  KR: ['south korea', 'republic of korea', 'korea'],
  CN: ['china', 'prc', 'peoples republic of china'],
  TW: ['taiwan', 'republic of china'],
  RU: ['russia', 'russian federation'],
  NL: ['netherlands', 'the netherlands', 'holland'],
  CZ: ['czechia', 'czech republic'],
};

let regionDisplayNames: Intl.DisplayNames | null | undefined;

function getRegionDisplayName(code: string): string | undefined {
  if (regionDisplayNames === undefined) {
    try {
      regionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
    } catch {
      regionDisplayNames = null;
    }
  }
  if (!regionDisplayNames) return undefined;
  try {
    return regionDisplayNames.of(code);
  } catch {
    return undefined;
  }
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
    const display = getRegionDisplayName(upper);
    if (display) tokens.add(normalizeAddressToken(display));
    for (const alias of COUNTRY_ALIASES[upper] ?? []) {
      tokens.add(normalizeAddressToken(alias));
    }
  }
  return tokens;
}

/**
 * Strip structured token occurrences from a normalized segment and check if
 * nothing meaningful remains (handles e.g. "Singapore 138567", "CA 94105",
 * "San Francisco CA 94105", "CA - 94105", "United States 94105").
 */
function classifyStructuredSegment(
  segmentNorm: string,
  allTokensSorted: string[],
  countryTokens: Set<string>,
  regionToken: string | undefined,
): { matched: boolean; isAnchor: boolean } {
  if (!segmentNorm) {
    return { matched: false, isAnchor: false };
  }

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

  // Only treat as structured if removing matched tokens left only whitespace/punctuation.
  const leftover = remainder.replace(/[\s.,;:/-]+/g, '');
  if (matchedAny && leftover.length === 0) {
    return { matched: true, isAnchor };
  }
  return { matched: false, isAnchor: false };
}

function isPostalLikeCode(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parts = trimmed.split(/\s+/);
  let alnumLen = 0;
  for (const part of parts) {
    if (!/^[a-z0-9-]+$/.test(part) || !/\d/.test(part)) return false;
    alnumLen += part.replace(/-/g, '').length;
  }
  return alnumLen >= 4 && alnumLen <= 12;
}

function segmentMatchesLocality(
  segmentNorm: string,
  localityToken: string,
  postalToken: string | undefined,
): boolean {
  if (segmentNorm === localityToken) return true;
  if (postalToken) {
    const combo1 = `${localityToken} ${postalToken}`;
    const combo2 = `${postalToken} ${localityToken}`;
    if (segmentNorm === combo1 || segmentNorm === combo2) return true;
  }
  if (segmentNorm.startsWith(`${localityToken} `)) {
    const tail = segmentNorm.slice(localityToken.length + 1);
    if (isPostalLikeCode(tail)) return true;
  }
  if (segmentNorm.endsWith(` ${localityToken}`)) {
    const head = segmentNorm.slice(0, segmentNorm.length - localityToken.length - 1);
    if (isPostalLikeCode(head)) return true;
  }
  return false;
}

/**
 * Remove leading duplicated venue name segments and trailing structured address
 * segments (`locality`, `region`, `postalCode`, `country`, and intermediate
 * administrative segments between `locality` and a trailing `country`/`region`)
 * from a raw street/full_address string.
 *
 * Returns `undefined` when nothing remains after stripping or when the input is blank.
 * Leaves the street untouched when no structured context is provided.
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

  const hasContext =
    nameToken !== undefined ||
    localityToken !== undefined ||
    regionToken !== undefined ||
    postalToken !== undefined ||
    countryTokens.size > 0;
  if (!hasContext) return trimmed;

  const segments = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (segments.length === 0) return undefined;

  // 1. Strip exact leading venue name duplication.
  if (nameToken) {
    while (segments.length > 0 && normalizeAddressToken(segments[0]) === nameToken) {
      segments.shift();
    }
  }

  // 2. Strip trailing structured segments (country, region, locality, postalCode combos).
  const trailingTokensSet = new Set<string>(countryTokens);
  if (localityToken) trailingTokensSet.add(localityToken);
  if (regionToken) trailingTokensSet.add(regionToken);
  if (postalToken) trailingTokensSet.add(postalToken);
  const trailingTokensSorted = [...trailingTokensSet].sort((a, b) => b.length - a.length);

  let hadTrailingAnchor = false;
  if (trailingTokensSorted.length > 0) {
    while (segments.length > 0) {
      const lastNorm = normalizeAddressToken(segments[segments.length - 1]);
      if (localityToken && segmentMatchesLocality(lastNorm, localityToken, postalToken)) {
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

  // 3. When a trailing country/region anchor was stripped, also strip locality
  //    plus up to 2 intermediate administrative segments (e.g. "Davao City, Davao del Sur, Philippines").
  if (hadTrailingAnchor && localityToken && segments.length > 0) {
    let locIndex = -1;
    const minSearchIndex = Math.max(0, segments.length - 3);
    for (let i = segments.length - 1; i >= minSearchIndex; i--) {
      if (segmentMatchesLocality(normalizeAddressToken(segments[i]), localityToken, postalToken)) {
        locIndex = i;
        break;
      }
    }
    if (locIndex !== -1 && segments.length - 1 - locIndex <= 2) {
      segments.splice(locIndex);
    }
  }

  if (segments.length === 0) return undefined;
  return segments.join(', ');
}
