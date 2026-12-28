import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_ID } from '@openajang/core';
import type { OpenAjangEvent } from '@openajang/core';
import type { ResolvedEvent } from '@openajang/resolver';
import { createResolver, ProviderError } from '../../src/resolver/core.js';
import { createDefaultProviders } from '../../src/resolver/defaults.js';
import { createNativeProvider } from '../../src/resolver/providers/native/provider.js';
import { createWebsiteProvider } from '../../src/resolver/providers/website/provider.js';
import { ClassificationError, createProviderRegistry } from '../../src/resolver/registry.js';
import type {
  ProviderContext,
  ProviderMatch,
  ProviderResult,
  ResolverProvider,
} from '../../src/resolver/provider.js';

const url = 'https://source.example.org/one';
const now = () => new Date('2026-11-03T12:00:00Z');
const page = { html: '<html></html>', finalUrl: url };

function extracted(title = 'Fallback Workshop'): ProviderResult {
  return {
    outcome: 'extracted',
    candidate: {
      title,
      starts_at: '2026-12-01T10:00:00Z',
      organizer: { name: 'Fallback Community' },
      location: { type: 'physical', physical: { name: 'Fallback Hall' } },
    },
    eventCount: 1,
    issues: [],
    evidence: [],
  };
}

/** A provider that matches every URL with the given kind and redirect policy. */
function provider(
  id: string,
  resolve: (context: ProviderContext) => ProviderResult | Promise<ProviderResult>,
  overrides: Partial<ProviderMatch> = {},
): ResolverProvider & { matchCalls: number; resolveCalls: number } {
  const instance = {
    id,
    matchCalls: 0,
    resolveCalls: 0,
    match(input: URL): ProviderMatch {
      instance.matchCalls++;
      return {
        kind: 'event',
        canonicalUrl: input.href,
        redirectPolicy: 'any-provider',
        ...overrides,
      };
    },
    resolve(context: ProviderContext) {
      instance.resolveCalls++;
      return resolve(context);
    },
  };
  return instance;
}

const declined = (): ProviderResult => ({ outcome: 'declined' });

test('fallback: a decline reuses the same fetched page for the next provider', async () => {
  let fetches = 0;
  const seen: ProviderContext['page'][] = [];
  const first = provider('first', (context) => {
    seen.push(context.page);
    return declined();
  });
  const second = provider('second', (context) => {
    seen.push(context.page);
    return extracted();
  });
  const result = await createResolver({
    providers: [first, second],
    fetchPage: async () => {
      fetches++;
      return page;
    },
    now,
  }).resolveUrl(url);

  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  assert.equal(fetches, 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.equal(result.sources[0].platform, 'second');
});

test('fallback: later providers are matched only when a decline needs them', async () => {
  const accepting = provider('accepting', () => extracted());
  const never = provider('never', () => extracted('Never Workshop'));
  const result = await createResolver({
    providers: [provider('first', () => extracted()), accepting, never],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'ready');
  assert.equal(never.matchCalls, 0);

  const declining = provider('declining', declined);
  // Matches nothing, so the fallback walks past it without resolving it.
  const skipping = {
    id: 'skipping',
    matchCalls: 0,
    match(): null {
      skipping.matchCalls++;
      return null;
    },
    resolve: () => extracted('Skipped Workshop'),
  };
  const target = provider('target', () => extracted('Target Workshop'));
  const lazy = await createResolver({
    providers: [declining, skipping, target],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(lazy.outcome, 'ready', JSON.stringify(lazy));
  if (lazy.outcome === 'ready') assert.equal(lazy.event.title, 'Target Workshop');
  // The initial and post-fetch selections stop at the first provider; the fallback resumes after it.
  assert.equal(declining.matchCalls, 2);
  assert.equal(skipping.matchCalls, 1);
  assert.equal(target.matchCalls, 1);
});

test('fallback: empty, blocked, and failed results are terminal', async () => {
  const terminal: [ProviderResult, string][] = [
    [{ outcome: 'empty', error: { code: 'ERR_EMPTY', message: 'Nothing here.' } }, 'ERR_EMPTY'],
    [
      { outcome: 'blocked', error: { code: 'ERR_BLOCKED_SOURCE', message: 'Access denied.' } },
      'ERR_BLOCKED_SOURCE',
    ],
    [{ outcome: 'failed', error: { code: 'ERR_BROKEN', message: 'Parser failed.' } }, 'ERR_BROKEN'],
  ];
  for (const [value, code] of terminal) {
    const later = provider('later', () => extracted());
    const result = await createResolver({
      providers: [provider('first', () => value), later],
      fetchPage: async () => page,
      now,
    }).resolveUrl(url);
    assert.equal(result.outcome, 'failed', JSON.stringify(value));
    assert.equal(result.error.code, code);
    assert.equal(later.resolveCalls, 0);
    assert.equal(result.sources[0].platform, 'first');
  }
});

test('fallback: extracted candidates that need review stop without trying later providers', async () => {
  const later = provider('later', () => extracted('Later Workshop'));
  const result = await createResolver({
    providers: [
      provider('first', () => ({
        ...extracted(),
        candidate: { ...(extracted() as any).candidate, starts_at: 'unknown' },
      })),
      later,
    ],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'needs_review');
  assert.equal(later.resolveCalls, 0);
});

test('fallback: thrown errors stop resolution without trying later providers', async () => {
  const later = provider('later', () => extracted());
  const result = await createResolver({
    providers: [
      provider('first', () => {
        throw new ProviderError('ERR_UPSTREAM', 'Upstream exploded.');
      }),
      later,
    ],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_UPSTREAM');
  assert.equal(later.resolveCalls, 0);
});

test('fallback: malformed or contradictory declines stop resolution', async () => {
  const malformed = [
    null,
    { outcome: 'declined', error: { code: 'ERR_X', message: 'Not a decline.' } },
    { outcome: 'declined', candidate: {} },
    { outcome: 'declined', eventCount: 1 },
    { outcome: 'declined', issues: [] },
    { outcome: 'declined', source: { finalUrl: url } },
  ];
  for (const value of malformed) {
    const later = provider('later', () => extracted());
    const result = await createResolver({
      providers: [provider('first', () => value as unknown as ProviderResult), later],
      fetchPage: async () => page,
      now,
    }).resolveUrl(url);
    assert.equal(result.outcome, 'failed', JSON.stringify(value));
    assert.equal(result.error.code, 'ERR_MALFORMED_PROVIDER_RESULT', JSON.stringify(value));
    assert.equal(later.resolveCalls, 0);
  }
});

test('fallback: when every provider declines the result is a structured failure', async () => {
  const result = await createResolver({
    providers: [provider('first', declined), provider('second', declined)],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_NO_PROVIDER_ACCEPTED');
  assert.match(result.error.message, /first, second/);
  assert.equal(result.issues[0].code, 'ERR_NO_PROVIDER_ACCEPTED');
  assert.equal(result.sources[0].platform, 'second');
  assert.equal(result.sources[0].outcome, 'retrieved');
  assert.equal(result.sources[0].finalUrl, url);
});

test('fallback: the resource kind may not change after a decline', async () => {
  const post = provider('post', () => extracted(), { kind: 'post' });
  const result = await createResolver({
    providers: [provider('first', declined, { kind: 'event' }), post],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_DISALLOWED_FALLBACK');
  assert.equal(post.resolveCalls, 0);
});

test('fallback: redirect policies do not prevent inspection of the same page after a decline', async () => {
  for (const redirectPolicy of ['same-provider', 'same-resource'] as const) {
    const initial = provider('site', declined, { redirectPolicy, id: 'target' });
    const result = await createResolver({
      providers: [initial, provider('metadata', () => extracted())],
      fetchPage: async () => page,
    }).resolveUrl(url);
    assert.equal(result.outcome, 'ready');
    assert.equal(result.sources[0].platform, 'metadata');
  }
});

test('fallback: model attempts from declining and accepting providers are all retained', async () => {
  const result = await createResolver({
    providers: [
      provider('first', (context) => {
        context.recordModelRun({ provider: 'vendor-a', model: 'model-a' });
        return declined();
      }),
      provider('second', (context) => {
        context.recordModelRun({ provider: 'vendor-b', model: 'model-b' });
        return extracted();
      }),
    ],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(result.modelRuns, [
    { provider: 'vendor-a', model: 'model-a' },
    { provider: 'vendor-b', model: 'model-b' },
  ]);
});

test('fallback: a match error during fallback is structured and stops resolution', async () => {
  const laterMatch = provider('later', () => extracted());
  const rejecting: ResolverProvider = {
    id: 'rejecting',
    match() {
      throw new ClassificationError('ERR_DISALLOWED_PAGE', 'Directory page.');
    },
    resolve: () => extracted(),
  };
  const result = await createResolver({
    providers: [provider('first', declined), rejecting, laterMatch],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_DISALLOWED_PAGE');
  assert.equal(laterMatch.matchCalls, 0);
});

test('fallback: an unexpected match exception is structured rather than a rejection', async () => {
  const broken: ResolverProvider = {
    id: 'broken',
    match() {
      throw new TypeError('bug in match');
    },
    resolve: () => extracted(),
  };
  const result = await createResolver({
    providers: [provider('first', declined), broken],
    fetchPage: async () => page,
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_PROVIDER_MATCH_FAILED');
});

test('fallback: provider order is snapshotted when the resolver is created', async () => {
  const list = [provider('first', declined), provider('second', () => extracted())];
  const resolver = createResolver({ providers: list, fetchPage: async () => page, now });
  list.reverse();
  const result = await resolver.resolveUrl(url);
  assert.equal(result.outcome, 'ready');
  assert.equal(result.sources[0].platform, 'second');
});

test('registry candidates match only when the iterator advances', () => {
  const calls: string[] = [];
  const recording = (id: string, matches: boolean): ResolverProvider => ({
    id,
    match(input) {
      calls.push(id);
      return matches ? { kind: 'event', canonicalUrl: input.href } : null;
    },
    resolve: () => extracted(),
  });
  const registry = createProviderRegistry([
    recording('a', false),
    recording('b', true),
    recording('c', true),
  ]);
  const candidates = registry.candidates(url);
  assert.deepEqual(calls, []);
  assert.equal(candidates.next().value?.provider.id, 'b');
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(candidates.next().value?.provider.id, 'c');
  assert.deepEqual(calls, ['a', 'b', 'c']);
  assert.equal(candidates.next().done, true);
});

test('native provider: a page without an advertised document declines to website metadata', async () => {
  let nativeCalls = 0;
  const result = await createResolver({
    providers: createDefaultProviders({
      nativeResolver: async () => {
        nativeCalls++;
        throw new Error('unexpected native call');
      },
    }),
    fetchPage: async () => ({
      html: `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: 'Community Workshop',
        url,
        startDate: '2026-12-01T10:00:00+08:00',
        organizer: { '@type': 'Organization', name: 'Example Community' },
        location: { '@type': 'Place', name: 'Community Hall' },
      })}</script>`,
      finalUrl: url,
    }),
    now,
  }).resolveUrl(url);
  assert.equal(nativeCalls, 0);
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  assert.equal(result.sources[0].platform, 'website');
});

const nativeEvent: OpenAjangEvent = {
  $schema: SCHEMA_ID,
  openajang: '0.1',
  type: 'event',
  url,
  title: 'Native Workshop',
  starts_at: '2026-12-01T10:00:00Z',
  status: 'cancelled',
  organizer: { name: 'Example Community' },
  location: { type: 'physical', physical: { name: 'Community Hall' } },
  updated_at: '2026-10-01T10:00:00Z',
  publisher: { name: 'Original Publisher' },
};
const documentUrl = url + '.openajang.json';
const advertised = `<html><head><link rel="alternate" type="application/vnd.openajang+json" href="/one.openajang.json"><meta property="og:title" content="Preview Title"></head></html>`;
function resolvedNative(event: OpenAjangEvent = nativeEvent): ResolvedEvent {
  return {
    event,
    sourceRelationship: 'source-linked',
    relationshipWarnings: [],
    validationWarnings: [],
    provenance: {
      suppliedUrl: url,
      finalFetchedUrl: url,
      documentUrl,
      declaredEventUrl: url,
      retrievedAt: '2026-11-03T12:00:00Z',
      sourceHost: 'source.example.org',
      redirectHistory: [],
      viaDiscovery: true,
      contentType: 'application/vnd.openajang+json',
      validators: {},
    },
  };
}

test('native provider: a valid advertised document keeps its exact fields and provenance', async () => {
  const result = await createResolver({
    providers: createDefaultProviders({ nativeResolver: async () => resolvedNative() }),
    fetchPage: async () => ({ html: advertised, finalUrl: url }),
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome === 'ready') assert.deepEqual(result.event, nativeEvent);
  assert.deepEqual(result.nativeProvenance, resolvedNative().provenance);
  assert.equal(result.sources[0].platform, 'native');
  assert.deepEqual(result.modelRuns, []);
});

test('native provider: an invalid advertised document never falls back to page metadata', async () => {
  const result = await createResolver({
    providers: createDefaultProviders({
      nativeResolver: async () =>
        resolvedNative({ ...nativeEvent, starts_at: 'not-a-time' } as OpenAjangEvent),
    }),
    fetchPage: async () => ({
      html: `${advertised}<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: 'Metadata Workshop',
        startDate: '2026-12-01T10:00:00+08:00',
      })}</script>`,
      finalUrl: url,
    }),
    now,
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_NATIVE_INVALID_DOCUMENT');
  assert.equal(result.sources[0].platform, 'native');
  assert.equal(
    result.outcome === 'failed' && 'candidate' in result,
    false,
    'failed results carry no candidate',
  );
});

test('native provider: factory configuration replaces the ResolveOptions convenience path', async () => {
  let nativeCalls = 0;
  const providers = [
    createNativeProvider({
      nativeResolver: async () => {
        nativeCalls++;
        return resolvedNative();
      },
    }),
    createWebsiteProvider(),
  ];
  const advertisedResult = await createResolver({
    providers,
    fetchPage: async () => ({ html: advertised, finalUrl: url }),
    now,
  }).resolveUrl(url);
  assert.equal(advertisedResult.outcome, 'ready');
  assert.equal(nativeCalls, 1);

  const plainResult = await createResolver({
    providers,
    fetchPage: async () => ({ html: '<title>Plain</title>', finalUrl: url }),
    now,
  }).resolveUrl(url);
  assert.equal(nativeCalls, 1);
  assert.equal(plainResult.sources[0].platform, 'website');
  assert.equal(plainResult.outcome, 'failed');
  assert.equal(plainResult.error.code, 'ERR_NO_EVENT_FOUND');
});

test('native provider: a native decline returns only the explicit declined result', async () => {
  const context = {
    suppliedUrl: url,
    page: { html: '<html></html>', finalUrl: url },
    match: { kind: 'event', canonicalUrl: url, platform: 'native', redirectPolicy: 'any-provider' },
    now,
    recordModelRun: () => {},
  } as ProviderContext;
  const result = await createNativeProvider({
    nativeResolver: async () => {
      throw new Error('should not be called');
    },
  }).resolve(context);
  assert.deepEqual(result, { outcome: 'declined' });
});

test('redirects: a Luma URL cannot be handed to a generic website after its page is fetched', async () => {
  let nativeCalls = 0;
  const result = await createResolver({
    providers: createDefaultProviders({
      nativeResolver: async () => {
        nativeCalls++;
        return resolvedNative();
      },
    }),
    fetchPage: async () => ({ html: advertised, finalUrl: url }),
    now,
  }).resolveUrl('https://lu.ma/one-event');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error.code, 'ERR_DISALLOWED_REDIRECT');
  assert.equal(nativeCalls, 0);
});
