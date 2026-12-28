// The bridge resolves event URLs only; Facebook posts and OpenRouter options are omitted.
import { createResolver } from './core.js';
import { createDefaultProviders } from './defaults.js';
import type { ConversionResult, CoreResolveOptions } from './types.js';

/**
 * Resolve one public event URL and validate its OpenAjang candidate.
 */
export async function resolveUrl(
  url: string,
  options?: CoreResolveOptions,
): Promise<ConversionResult> {
  const resolver = createResolver({
    providers: createDefaultProviders(),
    fetchPage: options?.fetchPage,
    now: options?.now,
  });
  return resolver.resolveUrl(url);
}
