import {
  type ProviderContext,
  type ProviderMatch,
  type ProviderResult,
  type ResolverProvider,
} from '../../provider.js';
import type { ResolveOptions } from '../../types.js';
import { resolveNativeWebsite } from './resolver.js';

export interface NativeProviderOptions {
  nativeResolver?: ResolveOptions['nativeResolver'];
}

/**
 * Resolve advertised or direct OpenAjang documents for any public HTTPS page.
 * Pages without a native document decline so the next provider can read their metadata.
 * Advertised documents that are inaccessible or invalid end resolution with a terminal result.
 */
export function createNativeProvider(options?: NativeProviderOptions): ResolverProvider {
  return {
    id: 'native',
    match(url: URL): ProviderMatch {
      // Provisional: discovery needs the fetched page, so every public HTTPS page may match.
      return {
        kind: 'event',
        canonicalUrl: url.toString(),
        redirectPolicy: 'any-provider',
      };
    },

    async resolve(context: ProviderContext): Promise<ProviderResult> {
      const native = await resolveNativeWebsite(context.page, context.suppliedUrl, {
        nativeResolver: options?.nativeResolver,
        now: context.now,
      });
      return native ?? { outcome: 'declined' };
    },
  };
}

export const nativeProvider: ResolverProvider = createNativeProvider();
