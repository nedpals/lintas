import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { createResolver } from '../../src/resolver/core.js';
import type { ProviderResult, ResolverProvider } from '../../src/resolver/provider.js';

const initialUrl = 'https://custom.example.org/one';
const extraction: ProviderResult = {
  outcome: 'extracted',
  candidate: {
    title: 'Custom Workshop',
    starts_at: '2026-12-01T10:00:00Z',
    organizer: { name: 'Custom Community' },
    location: { type: 'physical', physical: { name: 'Community Hall' } },
  },
  eventCount: 1,
  issues: [],
  evidence: [],
};

async function withRedirect(
  target: string,
  run: (requests: string[], lookups: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const lookups: string[] = [];
  const dnsMock = mock.method(dns, 'lookup', async (host: string) => {
    lookups.push(host);
    return [{ address: '8.8.8.8', family: 4 }];
  });
  const requestMock = mock.method(
    https,
    'request',
    (options: any, onResponse: (response: any) => void) => {
      requests.push(`https://${options.hostname}${options.path}`);
      const request = new EventEmitter() as any;
      request.destroy = () => {};
      request.end = () =>
        queueMicrotask(() => {
          const response = new EventEmitter() as any;
          response.statusCode = requests.length === 1 ? 302 : 200;
          response.headers =
            requests.length === 1 ? { location: target } : { 'content-type': 'text/html' };
          response.destroy = () => {};
          onResponse(response);
          response.emit('data', Buffer.from(''));
          response.emit('end');
        });
      return request;
    },
  );
  syncBuiltinESMExports();
  try {
    await run(requests, lookups);
  } finally {
    requestMock.mock.restore();
    dnsMock.mock.restore();
    syncBuiltinESMExports();
  }
}

test('custom provider transport: resource policy runs before requesting a redirected target', async () => {
  let extracted = false;
  const custom: ResolverProvider = {
    id: 'custom-source',
    match: (input) => ({
      canonicalUrl: input.href,
      kind: 'announcement',
      id: input.pathname,
      redirectPolicy: 'same-resource',
    }),
    resolve: () => {
      extracted = true;
      return extraction;
    },
  };
  await withRedirect('https://custom.example.org/two', async (requests, lookups) => {
    const result = await createResolver({ providers: [custom] }).resolveUrl(initialUrl);
    assert.equal(result.outcome, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(lookups.length, 1);
    assert.equal(extracted, false);
  });
});

test('custom provider transport: any-provider policy selects the final registered adapter', async () => {
  let initialExtracted = false;
  const start: ResolverProvider = {
    id: 'start',
    match: (input) =>
      input.hostname === 'custom.example.org'
        ? { canonicalUrl: input.href, kind: 'announcement', redirectPolicy: 'any-provider' }
        : null,
    resolve: () => {
      initialExtracted = true;
      return extraction;
    },
  };
  const finish: ResolverProvider = {
    id: 'finish',
    match: (input) =>
      input.hostname === 'final.example.org'
        ? { canonicalUrl: input.href, kind: 'announcement' }
        : null,
    resolve: () => extraction,
  };
  await withRedirect('https://final.example.org/one', async (requests, lookups) => {
    const result = await createResolver({ providers: [start, finish] }).resolveUrl(initialUrl);
    assert.equal(result.outcome, 'ready', JSON.stringify(result));
    assert.equal(result.sources[0].platform, 'finish');
    assert.equal(requests.length, 2);
    assert.equal(lookups.length, 2);
    assert.equal(initialExtracted, false);
  });
});

test('custom provider transport: broad matching cannot allow a private redirect', async () => {
  const broad: ResolverProvider = {
    id: 'broad',
    match: (input) => ({ canonicalUrl: input.href, kind: 'event', redirectPolicy: 'any-provider' }),
    resolve: () => extraction,
  };
  await withRedirect('https://127.0.0.1/private', async (requests, lookups) => {
    const result = await createResolver({ providers: [broad] }).resolveUrl(initialUrl);
    assert.equal(result.outcome, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(lookups.length, 1);
  });
});
