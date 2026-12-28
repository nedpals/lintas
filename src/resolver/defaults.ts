// The bridge uses event-only Facebook matching; post extraction and OpenRouter are omitted.
import type { ResolverProvider } from './provider.js';
import { lumaProvider } from './providers/luma/provider.js';
import { createBevyProvider } from './providers/bevy/provider.js';
import { createFacebookProvider } from './providers/facebook/provider.js';
import { createIcsProvider } from './providers/ics/provider.js';
import { meetupProvider } from './providers/meetup/provider.js';
import { createNativeProvider } from './providers/native/provider.js';
import { createWebsiteProvider } from './providers/website/provider.js';
import { createProviderRegistry, type ProviderRegistry } from './registry.js';
import type { ResolveOptions } from './types.js';

export function createDefaultProviders(
  options?: Pick<ResolveOptions, 'nativeResolver'>,
): readonly ResolverProvider[] {
  return Object.freeze([
    lumaProvider,
    meetupProvider,
    createFacebookProvider(),
    createBevyProvider(),
    createIcsProvider(),
    createNativeProvider({ nativeResolver: options?.nativeResolver }),
    createWebsiteProvider(),
  ]);
}

export const defaultProviders: readonly ResolverProvider[] = Object.freeze(
  createDefaultProviders(),
);

export const defaultRegistry: ProviderRegistry = createProviderRegistry(defaultProviders);
