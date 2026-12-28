import assert from 'node:assert/strict';
import test from 'node:test';
import { createResolver, toProviderResult } from '../../src/resolver/core.js';
import type { ProviderResult, ResolverProvider } from '../../src/resolver/core.js';

const url = 'https://events.example.org/one';
const candidate = {
  title: 'Community workshop',
  starts_at: '2026-12-01T10:00:00Z',
  organizer: { name: 'Community' },
  location: { type: 'physical' as const, physical: { name: 'Hall' } },
};
const extracted = (): ProviderResult => ({
  outcome: 'extracted',
  candidate,
  eventCount: 1,
  issues: [],
  evidence: [],
});

async function resolve(value: unknown) {
  const provider: ResolverProvider = {
    id: 'parent-check',
    match: (input) => ({ kind: 'event', canonicalUrl: input.href }),
    resolve: () => extracted(),
  };
  Reflect.set(provider, 'resolve', (context: Parameters<ResolverProvider['resolve']>[0]) => {
    context.recordModelRun({ provider: 'test', model: 'recorded-attempt' });
    return value;
  });
  return createResolver({
    providers: [provider],
    now: () => new Date('2026-11-03T12:00:00Z'),
    fetchPage: async () => ({ html: '', finalUrl: url }),
  }).resolveUrl(url);
}

test('parent outcomes: terminal variants map directly to source outcomes', async () => {
  for (const [outcome, sourceOutcome] of [
    ['empty', 'retrieved'],
    ['blocked', 'blocked'],
    ['failed', 'failed'],
  ]) {
    const result = await resolve({
      outcome,
      error: { code: 'ERR_EXPLICIT', message: 'Explicit reason' },
    });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.sources[0].outcome, sourceOutcome);
    if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_EXPLICIT');
    assert.deepEqual(result.modelRuns, [{ provider: 'test', model: 'recorded-attempt' }]);
  }
  const empty = await resolve({ outcome: 'empty' });
  if (empty.outcome === 'failed') assert.equal(empty.error.code, 'ERR_NO_EVENT_FOUND');
});

test('parent outcomes: malformed variants cannot hide contradictory fields', async () => {
  for (const value of [
    { outcome: 'empty', eventCount: -1 },
    { outcome: 'empty', candidate: {} },
    { outcome: 'empty', preserveDocument: true },
    { ...extracted(), nativeProvenance: [] },
    { ...extracted(), source: { outcome: undefined } },
  ]) {
    const result = await resolve(value);
    assert.equal(result.outcome, 'failed', JSON.stringify(value));
    if (result.outcome === 'failed')
      assert.equal(result.error.code, 'ERR_MALFORMED_PROVIDER_RESULT');
    assert.equal(result.modelRuns.length, 1);
  }
});

test('parent outcomes: schema parsing preserves diagnostic text, params, and evidence', async () => {
  const issue = {
    code: 'missing_fact',
    path: '/title',
    message: ' Keep the source wording. ',
    severity: 'blocking' as const,
    params: { missing: ['venue'], nested: { source: true } },
  };
  const evidence = {
    path: '/title',
    sourceIndex: 0,
    locator: ' /source/title ',
    excerpt: 'Community workshop',
    method: 'structured' as const,
  };
  const result = await resolve({ ...extracted(), issues: [issue], evidence: [evidence] });
  assert.equal(result.outcome, 'needs_review');
  assert.deepEqual(result.issues, [issue]);
  assert.deepEqual(result.evidence, [evidence]);
  assert.equal(candidate.title, 'Community workshop');
});

test('parent outcomes: a later access block wins over an unrelated blocking diagnostic', async () => {
  const result = await resolve(
    toProviderResult(
      {
        candidate: {},
        eventCount: 0,
        evidence: [],
        issues: [
          { code: 'missing_title', path: '/title', message: 'Missing title', severity: 'blocking' },
          { code: 'login_wall', path: '', message: 'Login required', severity: 'blocking' },
        ],
      },
      { isBlocked: (issue) => issue.code === 'login_wall' },
    ),
  );
  assert.equal(result.sources[0].outcome, 'blocked');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'login_wall');
});

test('parent outcomes: negative parser counts are malformed rather than empty', async () => {
  const result = await resolve(
    toProviderResult({ candidate: {}, eventCount: -1, evidence: [], issues: [] }),
  );
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_MALFORMED_PROVIDER_RESULT');
});
