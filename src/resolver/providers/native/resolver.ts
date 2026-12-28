import { MEDIA_TYPE, OpenAjangValidationError, validateSafe } from '@openajang/core';
import { discoverOpenAjangUrl, resolveOpenAjang, ResolverSecurityError } from '@openajang/resolver';
import type { ProviderResult } from '../../provider.js';
import type { FieldEvidence, Issue, ResolveOptions, RetrievedPage } from '../../types.js';
import { publicHttpsUrl, UrlPolicyError } from '../../url-policy.js';

/**
 * Use the SDK for advertised or direct native documents.
 * Returns provider-level native adaptation or null when no native document is advertised.
 */
export async function resolveNativeWebsite(
  page: RetrievedPage,
  suppliedUrl: string,
  options: ResolveOptions = {},
): Promise<ProviderResult | null> {
  const retrievedAt = (options.now?.() ?? new Date()).toISOString();

  try {
    const mime = page.contentType?.split(';')[0].trim().toLowerCase();
    const directJson =
      mime === MEDIA_TYPE || mime === 'application/json' || /^[\s\uFEFF]*[\[{]/.test(page.html);
    if (!directJson) {
      const documentUrl = discoverOpenAjangUrl(page.html, page.finalUrl, 2 * 1024 * 1024);
      if (!documentUrl) return null;
      publicHttpsUrl(documentUrl);
    }
    const initialContentType = page.contentType ?? (directJson ? 'application/json' : 'text/html');
    const resolved = await (options.nativeResolver ?? resolveOpenAjang)(suppliedUrl, {
      allowPrivateIps: false,
      maxRedirects: 5,
      timeoutMs: 10_000,
      maxHtmlBytes: 2 * 1024 * 1024,
      maxJsonBytes: 2 * 1024 * 1024,
      initialResponse: {
        url: page.finalUrl,
        contentType: initialContentType,
        text: page.html,
      },
    });
    const validation = validateSafe(resolved.event);
    if (!validation.valid)
      throw new OpenAjangValidationError('Invalid native OpenAjang document.', validation.errors);

    const issues: Issue[] = resolved.relationshipWarnings.map((message) => ({
      code: 'native_relationship_warning',
      path: '/url',
      message,
      severity: 'blocking',
    }));

    const evidence: FieldEvidence[] = Object.entries(resolved.event).map(([key, value]) => ({
      path: `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`,
      sourceIndex: 0,
      locator:
        resolved.provenance.documentUrl + '#/' + key.replace(/~/g, '~0').replace(/\//g, '~1'),
      excerpt: typeof value === 'string' ? value : JSON.stringify(value),
      method: 'structured' as const,
    }));

    return {
      outcome: 'extracted',
      candidate: resolved.event,
      eventCount: 1,
      issues,
      evidence,
      preserveDocument: true,
      nativeProvenance: resolved.provenance,
      sourceRelationship: resolved.sourceRelationship,
      source: {
        finalUrl: resolved.provenance.finalFetchedUrl,
        retrievedAt: resolved.provenance.retrievedAt,
      },
    };
  } catch (error) {
    const blocked = error instanceof ResolverSecurityError || error instanceof UrlPolicyError;
    const code =
      error instanceof OpenAjangValidationError
        ? 'ERR_NATIVE_INVALID_DOCUMENT'
        : blocked
          ? 'ERR_NATIVE_BLOCKED'
          : 'ERR_NATIVE_RESOLUTION';
    const message = error instanceof Error ? error.message : 'Native OpenAjang resolution failed.';
    const issues: Issue[] =
      error instanceof OpenAjangValidationError
        ? error.diagnostics.map((diagnostic) => ({ ...diagnostic, severity: 'blocking' }))
        : [{ code, path: '', message, severity: 'blocking' }];

    const source = {
      finalUrl: page.finalUrl,
      retrievedAt,
    };

    if (blocked) {
      return {
        outcome: 'blocked',
        error: { code, message },
        issues,
        evidence: [],
        source,
      };
    }

    return {
      outcome: 'failed',
      error: { code, message },
      issues,
      evidence: [],
      source,
    };
  }
}
