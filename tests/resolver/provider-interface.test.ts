import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_ID } from '@openajang/core';
import { createResolver, toProviderResult } from '../../src/resolver/core.js';
import { ProviderError } from '../../src/resolver/provider.js';
import type { ResolverProvider, ProviderResult } from '../../src/resolver/provider.js';

const url = 'https://source.example.org/one';
const now = () => new Date('2026-11-03T12:00:00Z');
const fetchPage = async (input: string) => ({
  html: '{"name":"Plugin Workshop"}',
  finalUrl: input,
});

function extracted(title = 'Plugin Workshop'): ProviderResult {
  return {
    outcome: 'extracted',
    candidate: {
      title,
      starts_at: '2026-12-01T10:00:00Z',
      organizer: { name: 'Plugin Community' },
      location: { type: 'physical', physical: { name: 'Plugin Hall' } },
    },
    eventCount: 1,
    issues: [],
    evidence: [],
  };
}

function provider(id = 'custom-calendar'): ResolverProvider {
  return {
    id,
    match: (input) =>
      input.hostname === 'source.example.org'
        ? {
            kind: 'announcement',
            canonicalUrl: input.href,
            id: input.pathname,
            redirectPolicy: 'same-resource',
          }
        : null,
    resolve: () => extracted(),
  };
}

test('provider interface: a new provider and resource kind work without built-ins', async () => {
  const custom = provider();
  custom.resolve = async (context) => {
    assert.equal(context.match.platform, 'custom-calendar');
    assert.equal(context.suppliedUrl, url);
    return extracted(JSON.parse(context.page.html).name);
  };
  const resolver = createResolver({ providers: [custom], fetchPage, now });
  const result = await resolver.resolveUrl(url);
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  assert.equal(result.sources[0].platform, 'custom-calendar');
  assert.equal(result.sources[0].kind, 'announcement');
  if (result.outcome === 'ready') {
    assert.equal(result.event.title, 'Plugin Workshop');
    assert.equal(result.event.updated_at, now().toISOString());
  }
});

test('provider interface: order is explicit and first match wins', async () => {
  let laterCalls = 0;
  const first = provider('first');
  first.resolve = () => extracted('First Workshop');
  const later = provider('later');
  later.resolve = () => {
    laterCalls++;
    return extracted('Later Workshop');
  };
  const result = await createResolver({ providers: [first, later], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'ready');
  if (result.outcome === 'ready') assert.equal(result.event.title, 'First Workshop');
  assert.equal(laterCalls, 0);
});

test('provider interface: declining a URL allows the next adapter to match', async () => {
  const decline = provider('decline');
  decline.match = () => null;
  const result = await createResolver({ providers: [decline, provider()], fetchPage }).resolveUrl(
    url,
  );
  assert.equal(result.outcome, 'ready');
  assert.equal(result.sources[0].platform, 'custom-calendar');
});

test('provider interface: explicit URL rejection does not fall through to a broad adapter', async () => {
  let fetched = false;
  const reject = provider('reject');
  reject.match = () => {
    throw new ProviderError('ERR_NOT_AN_EVENT', 'This path is a directory.');
  };
  const result = await createResolver({
    providers: [reject, provider()],
    fetchPage: async (input) => {
      fetched = true;
      return fetchPage(input);
    },
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_NOT_AN_EVENT');
  assert.equal(fetched, false);
});

test('provider interface: duplicate IDs fail during configuration', () => {
  assert.throws(
    () => createResolver({ providers: [provider('same'), provider('same')] }),
    /duplicate/i,
  );
});

test('provider interface: resolver instances retain their own provider lists', async () => {
  const list = [provider('one')];
  const first = createResolver({ providers: list, fetchPage });
  list.unshift(provider('two'));
  const second = createResolver({ providers: list, fetchPage });
  assert.equal((await first.resolveUrl(url)).sources[0].platform, 'one');
  assert.equal((await second.resolveUrl(url)).sources[0].platform, 'two');
});

test('provider interface: unclaimed input fails before retrieval', async () => {
  let fetched = false;
  const result = await createResolver({
    providers: [],
    fetchPage: async (input) => {
      fetched = true;
      return fetchPage(input);
    },
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(fetched, false);
});

test('provider interface: private URLs are rejected before invoking match callbacks', async () => {
  let matched = false;
  const custom = provider();
  custom.match = () => {
    matched = true;
    return { kind: 'event', canonicalUrl: url };
  };
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(
    'https://127.0.0.1/private',
  );
  assert.equal(result.outcome, 'failed');
  assert.equal(matched, false);
});

test('provider interface: all adapter candidates pass shared schema validation', async () => {
  const custom = provider();
  custom.resolve = () => ({
    ...extracted(),
    candidate: { ...(extracted() as any).candidate, starts_at: 'unknown' },
  });
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'needs_review');
  assert.ok(
    result.issues.some((issue) => issue.path === '/starts_at' && issue.severity === 'blocking'),
  );
});

test('provider interface: complete documents retain their publisher and timestamp', async () => {
  const document = {
    ...(extracted() as any).candidate,
    $schema: SCHEMA_ID,
    openajang: '0.1' as const,
    type: 'event' as const,
    url,
    status: 'cancelled' as const,
    publisher: { name: 'Original Publisher' },
    updated_at: '2026-09-01T10:00:00Z',
  };
  const custom = provider();
  custom.resolve = () => ({ ...extracted(), candidate: document, preserveDocument: true });
  const result = await createResolver({ providers: [custom], fetchPage, now }).resolveUrl(url);
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome === 'ready') assert.deepEqual(result.event, document);
});

test('provider interface: document preservation cannot bypass validation or fill missing fields', async () => {
  const custom = provider();
  custom.resolve = () => ({ ...extracted(), preserveDocument: true });
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'needs_review');
  if (result.outcome === 'needs_review') assert.equal(result.candidate.$schema, undefined);
});

test('provider interface: explicit failures stop resolution even with a valid candidate', async () => {
  const custom = provider();
  custom.resolve = () => ({
    outcome: 'failed',
    error: { code: 'ERR_PROVIDER_FAILURE', message: 'Upstream rejected this event.' },
  });
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_PROVIDER_FAILURE');
});

test('provider interface: empty outcome produces failed conversion result with normalized error', async () => {
  const custom = provider();
  custom.resolve = () => ({
    outcome: 'empty',
    error: { code: 'ERR_NO_EVENT_FOUND', message: 'No event here.' },
  });
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.sources[0].outcome, 'retrieved');
  assert.equal(result.error.code, 'ERR_NO_EVENT_FOUND');
});

test('provider interface: blocked outcome cannot produce a ready event and sets source outcome', async () => {
  const custom = provider();
  custom.resolve = () => ({
    outcome: 'blocked',
    error: { code: 'ERR_SOURCE_BLOCKED', message: 'Access denied.' },
  });
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.sources[0].outcome, 'blocked');
  assert.equal(result.error.code, 'ERR_SOURCE_BLOCKED');
});

test('provider interface: model attempts and blocked errors are provider-neutral', async () => {
  const custom = provider();
  custom.resolve = async (context) => {
    context.recordModelRun({ provider: 'another-model-vendor', model: 'example-model' });
    throw new ProviderError('ERR_UPSTREAM_BLOCKED', 'Access denied.', 'blocked');
  };
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.sources[0].outcome, 'blocked');
  assert.deepEqual(result.modelRuns, [
    { provider: 'another-model-vendor', model: 'example-model' },
  ]);
});

test('provider interface: custom resource identities are protected after retrieval', async () => {
  let resolved = false;
  const custom = provider();
  custom.resolve = () => {
    resolved = true;
    return extracted();
  };
  const result = await createResolver({
    providers: [custom],
    fetchPage: async () => ({ html: '', finalUrl: 'https://source.example.org/two' }),
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(resolved, false);
});

test('provider interface: malformed JavaScript adapter results fail without rejecting the call', async () => {
  const malformed = [
    null,
    { ...extracted(), outcome: 'unknown' },
    { ...extracted(), outcome: 'ready' },
    { ...extracted(), issues: [null] },
    { ...extracted(), eventCount: -1 },
    { ...extracted(), eventCount: 0 },
    { ...extracted(), issues: undefined },
    { ...extracted(), error: { code: 'ERR_CONTRADICTORY', message: 'Error on extracted' } },
    { outcome: 'empty', eventCount: 1 },
    { outcome: 'empty', error: { message: 'Missing error code' } },
    { outcome: 'blocked' },
    { outcome: 'blocked', eventCount: 1, error: { code: 'ERR_BLOCKED', message: 'Blocked' } },
    { outcome: 'failed' },
    { outcome: 'failed', eventCount: 1, error: { code: 'ERR_FAILED', message: 'Failed' } },
    { ...extracted(), failure: { code: 'ERR_OLD', message: 'Legacy failure property' } },
    { ...extracted(), source: { outcome: 'blocked' } },
  ];
  for (const value of malformed) {
    const custom = provider();
    Reflect.set(custom, 'resolve', () => value);
    const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
    assert.equal(result.outcome, 'failed', JSON.stringify(value));
    if (result.outcome === 'failed') {
      assert.equal(result.error.code, 'ERR_MALFORMED_PROVIDER_RESULT');
    }
  }
});

test('provider interface: toProviderResult converts pure extractions with empty and blocking error handling', () => {
  const goodExtraction = {
    candidate: { title: 'Pure Workshop' },
    eventCount: 1,
    issues: [],
    evidence: [],
  };
  const extractedResult = toProviderResult(goodExtraction, { preserveDocument: true });
  assert.equal(extractedResult.outcome, 'extracted');
  if (extractedResult.outcome === 'extracted') {
    assert.equal(extractedResult.candidate.title, 'Pure Workshop');
    assert.equal(extractedResult.preserveDocument, true);
  }

  const emptyExtraction = {
    candidate: {},
    eventCount: 0,
    issues: [
      {
        code: 'ERR_CUSTOM_EMPTY',
        path: '',
        message: 'No event identified',
        severity: 'blocking' as const,
      },
    ],
    evidence: [],
  };
  const emptyResult = toProviderResult(emptyExtraction);
  assert.equal(emptyResult.outcome, 'empty');
  if (emptyResult.outcome === 'empty') {
    assert.equal(emptyResult.error?.code, 'ERR_CUSTOM_EMPTY');
  }

  const blockedExtraction = {
    candidate: {},
    eventCount: 0,
    issues: [
      { code: 'login_wall', path: '', message: 'Login required', severity: 'blocking' as const },
    ],
    evidence: [],
  };
  const blockedResult = toProviderResult(blockedExtraction, {
    isBlocked: (issue) => issue.code === 'login_wall',
  });
  assert.equal(blockedResult.outcome, 'blocked');
  if (blockedResult.outcome === 'blocked') {
    assert.equal(blockedResult.error.code, 'login_wall');
  }
});

test('provider interface: thrown non-Error values become structured failures', async () => {
  const custom = provider();
  custom.resolve = () => {
    throw null;
  };
  const result = await createResolver({ providers: [custom], fetchPage }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
});

test('provider interface: unknown redirect policies are rejected before retrieval', async () => {
  let fetched = false;
  const custom = provider();
  Reflect.set(custom, 'match', (input: URL) => ({
    canonicalUrl: input.href,
    kind: 'event',
    redirectPolicy: 'unknown-policy',
  }));
  const result = await createResolver({
    providers: [custom],
    fetchPage: async (input) => {
      fetched = true;
      return fetchPage(input);
    },
  }).resolveUrl(url);
  assert.equal(result.outcome, 'failed');
  assert.equal(fetched, false);
});
