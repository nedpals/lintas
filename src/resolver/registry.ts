import { publicHttpsUrl, UrlPolicyError } from './url-policy.js';
import type { ClassifiedUrl, ProviderMatch, ResolverProvider } from './provider.js';

export class ClassificationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ClassificationError';
    this.code = code;
  }
}

export interface ProviderSelection {
  provider: ResolverProvider;
  match: ClassifiedUrl;
}

export interface ProviderRegistry {
  select(url: string): ProviderSelection;
  /**
   * Yields every matching provider in registration order. Match callbacks run only as the
   * iterator advances, so a caller that stops early never evaluates later providers.
   */
  candidates(url: string): Generator<ProviderSelection, void, undefined>;
  classifyUrl(url: string): ClassifiedUrl;
}

/** Take the first selection from a candidate iterator, or fail when no provider matches. */
export function takeFirstSelection(
  candidates: Iterator<ProviderSelection>,
  url: string,
): ProviderSelection {
  const next = candidates.next();
  if (next.done) {
    throw new ClassificationError('ERR_UNSUPPORTED_PROVIDER', `No provider matches URL: "${url}"`);
  }
  return next.value;
}

/** A declined page can change provider, but it must retain its resource kind. */
export function assertCompatibleFallback(initial: ClassifiedUrl, next: ClassifiedUrl): void {
  if (next.kind !== initial.kind) {
    throw new ClassificationError(
      'ERR_DISALLOWED_FALLBACK',
      `Fallback provider "${next.platform}" changed resource kind from "${initial.kind}" to "${next.kind}".`,
    );
  }
}

export function assertCompatibleDestination(initial: ClassifiedUrl, next: ClassifiedUrl): void {
  if (next.kind !== initial.kind) {
    throw new ClassificationError('ERR_DISALLOWED_REDIRECT', 'Redirect changed resource kind.');
  }

  const policy = initial.redirectPolicy ?? 'same-provider';
  if (!['same-provider', 'same-resource', 'any-provider'].includes(policy))
    throw new ClassificationError('ERR_INVALID_REDIRECT_POLICY', 'Unknown redirect policy.');
  if (policy === 'same-provider' || policy === 'same-resource') {
    if (next.platform !== initial.platform) {
      throw new ClassificationError(
        'ERR_DISALLOWED_REDIRECT',
        'Redirect changed the selected platform.',
      );
    }
  }

  if (policy === 'same-resource') {
    if (!initial.id || next.id !== initial.id) {
      throw new ClassificationError('ERR_DISALLOWED_REDIRECT', 'Redirect changed target ID.');
    }
  }
}

export function createProviderRegistry(providers: readonly ResolverProvider[]): ProviderRegistry {
  // Snapshot the caller's order so later changes to the supplied array have no effect.
  const providerList: readonly ResolverProvider[] = Object.freeze([...providers]);
  const seenIds = new Set<string>();

  for (const provider of providerList) {
    if (!provider || typeof provider.id !== 'string' || provider.id.trim() === '') {
      throw new Error('Provider id must be a non-empty string');
    }
    if (seenIds.has(provider.id)) {
      throw new Error(`Duplicate provider ID: "${provider.id}"`);
    }
    seenIds.add(provider.id);
    if (typeof provider.match !== 'function' || typeof provider.resolve !== 'function') {
      throw new TypeError(`Provider "${provider.id}" must implement match and resolve functions`);
    }
  }

  function parseSupportedUrl(url: string): URL {
    try {
      return publicHttpsUrl(url);
    } catch (err: any) {
      if (err instanceof UrlPolicyError) {
        throw new ClassificationError(err.code, err.message);
      }
      throw err;
    }
  }

  function validateMatch(provider: ResolverProvider, matchResult: ProviderMatch): ClassifiedUrl {
    try {
      publicHttpsUrl(matchResult.canonicalUrl);
    } catch {
      throw new ClassificationError('ERR_INVALID_URL', 'Provider returned invalid canonicalUrl');
    }

    if (
      !matchResult.kind ||
      typeof matchResult.kind !== 'string' ||
      matchResult.kind.trim() === ''
    ) {
      throw new ClassificationError(
        'ERR_INVALID_URL_KIND',
        'Provider match kind must be a non-empty string',
      );
    }

    const redirectPolicy = matchResult.redirectPolicy ?? 'same-provider';
    if (!['same-provider', 'same-resource', 'any-provider'].includes(redirectPolicy)) {
      throw new ClassificationError(
        'ERR_INVALID_REDIRECT_POLICY',
        'Provider returned an unknown redirect policy.',
      );
    }
    if (redirectPolicy === 'same-resource') {
      if (!matchResult.id || typeof matchResult.id !== 'string' || matchResult.id.trim() === '') {
        throw new ClassificationError(
          'ERR_INVALID_EVENT_ID',
          'same-resource redirect policy requires a stable id',
        );
      }
    }

    return { ...matchResult, platform: provider.id, redirectPolicy };
  }

  function* candidates(url: string): Generator<ProviderSelection, void, undefined> {
    const parsedUrl = parseSupportedUrl(url);
    for (const provider of providerList) {
      const matchResult = provider.match(new URL(parsedUrl.href));
      if (matchResult !== null) {
        yield { provider, match: validateMatch(provider, matchResult) };
      }
    }
  }

  function select(url: string): ProviderSelection {
    return takeFirstSelection(candidates(url), url);
  }

  function classifyUrl(url: string): ClassifiedUrl {
    return select(url).match;
  }

  return { select, candidates, classifyUrl };
}
