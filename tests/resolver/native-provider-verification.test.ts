import assert from 'node:assert/strict';
import test from 'node:test';
import { ResolverSecurityError } from '@openajang/resolver';
import { createResolver } from '../../src/resolver/core.js';
import { createNativeProvider } from '../../src/resolver/providers/native/provider.js';
import { createWebsiteProvider } from '../../src/resolver/providers/website/provider.js';
import type { ResolverProvider } from '../../src/resolver/provider.js';

const url = 'https://events.example.org/workshop';
const metadata = '<meta property="og:title" content="Workshop">';
const nativeLink =
  '<link rel="alternate" type="application/vnd.openajang+json" href="/event.json">';

test('parent native: default redirect policy permits a same-page decline', async () => {
  let fetches = 0;
  const probe: ResolverProvider = {
    id: 'probe',
    match: (input) => ({ kind: 'event', canonicalUrl: input.href }),
    resolve: () => ({ outcome: 'declined' }),
  };
  const result = await createResolver({
    providers: [probe, createWebsiteProvider()],
    fetchPage: async () => {
      fetches++;
      return { html: metadata, finalUrl: url };
    },
  }).resolveUrl(url);
  assert.equal(result.outcome, 'needs_review');
  assert.equal(result.sources[0].platform, 'website');
  assert.equal(fetches, 1);
});

test('parent native: a redirect is rejected before a decline can relax URL ownership', async () => {
  let attempts = 0;
  const probe: ResolverProvider = {
    id: 'probe',
    match: (input) =>
      input.hostname === 'events.example.org' ? { kind: 'event', canonicalUrl: input.href } : null,
    resolve: () => {
      attempts++;
      return { outcome: 'declined' };
    },
  };
  const result = await createResolver({
    providers: [probe, createWebsiteProvider()],
    fetchPage: async () => ({ html: metadata, finalUrl: 'https://other.example.org/workshop' }),
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_DISALLOWED_REDIRECT');
  assert.equal(attempts, 0);
});

test('parent native: SDK access failures stop before matching lower-priority metadata', async () => {
  let laterMatches = 0;
  const website = createWebsiteProvider();
  const result = await createResolver({
    providers: [
      createNativeProvider({
        nativeResolver: async () => {
          throw new ResolverSecurityError('Blocked destination');
        },
      }),
      {
        ...website,
        match: (input) => {
          laterMatches++;
          return website.match(input);
        },
      },
    ],
    fetchPage: async () => ({
      html: `<html><head>${nativeLink}${metadata}</head></html>`,
      finalUrl: url,
    }),
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_NATIVE_BLOCKED');
  assert.equal(result.sources[0].platform, 'native');
  assert.equal(result.sources[0].outcome, 'blocked');
  assert.equal(laterMatches, 0);
});

test('parent native: a native-only resolver reports exhausted providers without invoking the SDK', async () => {
  let sdkCalls = 0;
  const result = await createResolver({
    providers: [
      createNativeProvider({
        nativeResolver: async () => {
          sdkCalls++;
          throw new Error('Unexpected SDK call');
        },
      }),
    ],
    fetchPage: async () => ({ html: metadata, finalUrl: url }),
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_NO_PROVIDER_ACCEPTED');
  assert.equal(result.sources[0].outcome, 'retrieved');
  assert.equal(sdkCalls, 0);
});
