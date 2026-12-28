/**
 * Parse public website HTML for schema.org JSON-LD Event metadata, with an OpenGraph fallback.
 *
 * JSON-LD discovery, same-document reference resolution, and field mapping come from the
 * shared Schema.org module. OpenGraph enrichment and fallback stay in this file.
 *
 * References:
 * - Schema.org Event specification (https://schema.org/Event)
 * - Open Graph protocol (https://ogp.me/)
 */

import * as cheerio from 'cheerio';
import {
  parseDateTime,
  parseSchemaOrg,
  safeTrim,
  stripHtml,
  validateAndResolveUrl,
} from '../../schema-org.js';
import type { Candidate, Extraction, FieldEvidence, Issue } from '../../types.js';
import { isCalendarFeedUrl } from '../ics/parser.js';

/**
 * Synchronous website parser.
 * Evaluates Schema.org JSON-LD first and falls back to OpenGraph metadata.
 * Does not perform any network calls or invoke LLMs.
 */
export function parseWebsite(html: string, url: string): Extraction {
  const pageUrlValidation = validateAndResolveUrl(url, url);
  const targetUrl = pageUrlValidation.valid ? pageUrlValidation.url : url;

  const jsonLdExtraction = parseSchemaOrg(html, targetUrl);

  if (
    jsonLdExtraction &&
    jsonLdExtraction.eventCount > 0 &&
    Object.keys(jsonLdExtraction.candidate).length > 0
  ) {
    const candidate = jsonLdExtraction.candidate;
    const evidence = jsonLdExtraction.evidence;
    const issues = jsonLdExtraction.issues;
    const $ = cheerio.load(html);

    // OpenGraph fills only the fields that JSON-LD left empty.
    const ogTitle = safeTrim(
      $('meta[property="og:title"]').attr('content') ?? $('meta[name="og:title"]').attr('content'),
    );
    if (!candidate.title && ogTitle) {
      candidate.title = stripHtml(ogTitle);
      evidence.push({
        path: '/title',
        sourceIndex: 0,
        locator: 'meta[property="og:title"]',
        excerpt: candidate.title,
        method: 'structured',
      });
    }

    const ogDesc = safeTrim(
      $('meta[property="og:description"]').attr('content') ??
        $('meta[name="og:description"]').attr('content'),
    );
    if (!candidate.description && ogDesc) {
      candidate.description = stripHtml(ogDesc);
      evidence.push({
        path: '/description',
        sourceIndex: 0,
        locator: 'meta[property="og:description"]',
        excerpt: candidate.description.slice(0, 150),
        method: 'structured',
      });
    }

    const ogImg = safeTrim(
      $('meta[property="og:image"]').attr('content') ?? $('meta[name="og:image"]').attr('content'),
    );
    if (!candidate.image && ogImg) {
      const check = validateAndResolveUrl(ogImg, targetUrl);
      if (check.valid) {
        candidate.image = { url: check.url };
        evidence.push({
          path: '/image',
          sourceIndex: 0,
          locator: 'meta[property="og:image"]',
          excerpt: check.url,
          method: 'structured',
        });
      }
    }

    const ogUrl = safeTrim(
      $('meta[property="og:url"]').attr('content') ?? $('meta[name="og:url"]').attr('content'),
    );
    if (!candidate.url && ogUrl) {
      const check = validateAndResolveUrl(ogUrl, targetUrl);
      if (check.valid) {
        candidate.url = check.url;
        evidence.push({
          path: '/url',
          sourceIndex: 0,
          locator: 'meta[property="og:url"]',
          excerpt: check.url,
          method: 'structured',
        });
      }
    }

    return { candidate, issues, evidence, eventCount: 1 };
  }

  // Multiple events block without an OpenGraph fallback.
  if (jsonLdExtraction && jsonLdExtraction.issues.some((i) => i.code === 'multiple_events')) {
    return jsonLdExtraction;
  }

  const issues: Issue[] = [...(jsonLdExtraction?.issues ?? [])];
  const evidence: FieldEvidence[] = [];
  const candidate: Candidate = {};

  const $ = cheerio.load(html);

  const ogTitle = safeTrim(
    $('meta[property="og:title"]').attr('content') ??
      $('meta[name="og:title"]').attr('content') ??
      $('meta[property="twitter:title"]').attr('content'),
  );

  // Require a useful OG title (not <title> alone)
  if (!ogTitle) {
    issues.push({
      code: 'unidentifiable_event',
      path: '',
      message: 'No event could be identified from the page',
      severity: 'warning',
    });
    return { candidate: {}, issues, evidence, eventCount: 0 };
  }

  candidate.title = stripHtml(ogTitle);
  evidence.push({
    path: '/title',
    sourceIndex: 0,
    locator: 'meta[property="og:title"]',
    excerpt: candidate.title,
    method: 'structured',
  });

  const ogDesc = safeTrim(
    $('meta[property="og:description"]').attr('content') ??
      $('meta[name="og:description"]').attr('content') ??
      $('meta[property="twitter:description"]').attr('content'),
  );
  if (ogDesc) {
    candidate.description = stripHtml(ogDesc);
    evidence.push({
      path: '/description',
      sourceIndex: 0,
      locator: 'meta[property="og:description"]',
      excerpt: candidate.description.slice(0, 150),
      method: 'structured',
    });
  }

  const ogImg = safeTrim(
    $('meta[property="og:image"]').attr('content') ??
      $('meta[name="og:image"]').attr('content') ??
      $('meta[property="twitter:image"]').attr('content'),
  );
  if (ogImg) {
    const check = validateAndResolveUrl(ogImg, targetUrl);
    if (check.valid) {
      candidate.image = { url: check.url };
      evidence.push({
        path: '/image',
        sourceIndex: 0,
        locator: 'meta[property="og:image"]',
        excerpt: check.url,
        method: 'structured',
      });
    }
  }

  const ogUrl = safeTrim(
    $('meta[property="og:url"]').attr('content') ?? $('meta[name="og:url"]').attr('content'),
  );
  if (ogUrl) {
    const check = validateAndResolveUrl(ogUrl, targetUrl);
    if (check.valid) {
      candidate.url = check.url;
      evidence.push({
        path: '/url',
        sourceIndex: 0,
        locator: 'meta[property="og:url"]',
        excerpt: check.url,
        method: 'structured',
      });
    }
  }

  const ogStartTime = safeTrim(
    $('meta[property="event:start_time"]').attr('content') ??
      $('meta[name="event:start_time"]').attr('content') ??
      $('meta[property="og:event:start_time"]').attr('content'),
  );
  if (ogStartTime) {
    candidate.starts_at = parseDateTime(
      ogStartTime,
      'starts_at',
      evidence,
      issues,
      'meta[property="event:start_time"]',
    );
  }

  const ogEndTime = safeTrim(
    $('meta[property="event:end_time"]').attr('content') ??
      $('meta[name="event:end_time"]').attr('content') ??
      $('meta[property="og:event:end_time"]').attr('content'),
  );
  if (ogEndTime) {
    candidate.ends_at = parseDateTime(
      ogEndTime,
      'ends_at',
      evidence,
      issues,
      'meta[property="event:end_time"]',
    );
  }

  // The OpenGraph-only result always needs review.
  issues.push({
    code: 'opengraph_only',
    path: '',
    message: 'Page only provides OpenGraph metadata without structured event data.',
    severity: 'blocking',
  });

  return { candidate, issues, evidence, eventCount: 1 };
}

/**
 * Public HTTPS iCalendar links on a page, in document order: alternate text/calendar links
 * first, then anchors to calendar feeds. webcal: links are read as HTTPS.
 */
export function findLinkedCalendars(html: string, pageUrl: string): string[] {
  const $ = cheerio.load(html);
  const hrefs: string[] = [];
  $('link[href]').each((_, el) => {
    const rel = ($(el).attr('rel') ?? '').toLowerCase().split(/\s+/);
    const type = ($(el).attr('type') ?? '').split(';')[0].trim().toLowerCase();
    if (rel.includes('alternate') && type === 'text/calendar') {
      hrefs.push($(el).attr('href') ?? '');
    }
  });
  const alternates = hrefs.length;
  $('a[href]').each((_, el) => {
    hrefs.push($(el).attr('href') ?? '');
  });

  const found: string[] = [];
  hrefs.forEach((href, index) => {
    const raw = href.trim().replace(/^webcals?:/i, 'https:');
    const check = validateAndResolveUrl(raw, pageUrl);
    if (!check.valid) return;
    const url = new URL(check.url);
    if (url.protocol !== 'https:') return;
    if (index >= alternates && !isCalendarFeedUrl(url)) return;
    if (!found.includes(url.href)) found.push(url.href);
  });
  return found;
}
