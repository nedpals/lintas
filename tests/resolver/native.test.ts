import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dns from 'node:dns';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { test, mock } from 'node:test';
import { SCHEMA_ID } from '@openajang/core';
import { ResolverSecurityError } from '@openajang/resolver';
import type { OpenAjangEvent } from '@openajang/core';
import type { ResolvedEvent } from '@openajang/resolver';
import { createResolver } from '../../src/resolver/core.js';
import { createDefaultProviders } from '../../src/resolver/defaults.js';
import { resolveNativeWebsite } from '../../src/resolver/providers/native/resolver.js';
import type { CoreResolveOptions } from '../../src/resolver/types.js';
import type { ResolverOptions, ResolvedEvent } from '@openajang/resolver';

function resolveUrl(
  url: string,
  options?: CoreResolveOptions & {
    nativeResolver?: (url: string, options: ResolverOptions) => Promise<ResolvedEvent>;
  },
) {
  return createResolver({
    providers: createDefaultProviders({ nativeResolver: options?.nativeResolver }),
    fetchPage: options?.fetchPage,
    now: options?.now,
  }).resolveUrl(url);
}

const url = 'https://events.example.org/workshop';
const documentUrl = url + '.openajang.json';
const html =
  '<html><head><link rel="alternate" type="application/vnd.openajang+json" href="/workshop.openajang.json"></head><body></body></html>';
const event: OpenAjangEvent = {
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
function resolved(relationshipWarnings: string[] = []): ResolvedEvent {
  return {
    event,
    sourceRelationship: relationshipWarnings.length === 0 ? 'source-linked' : 'unverified',
    relationshipWarnings,
    validationWarnings: [],
    provenance: {
      suppliedUrl: url,
      finalFetchedUrl: url,
      documentUrl,
      declaredEventUrl: url,
      retrievedAt: '2026-11-03T12:00:00Z',
      sourceHost: 'events.example.org',
      redirectHistory: [],
      viaDiscovery: true,
      contentType: 'application/vnd.openajang+json',
      validators: {},
    },
  };
}

test('native: pages without discovery links continue to metadata extraction', async () => {
  let calls = 0;
  assert.equal(
    await resolveNativeWebsite(
      { html: '<meta property="og:title" content="Workshop">', finalUrl: url },
      url,
      {
        nativeResolver: async () => {
          calls++;
          return resolved();
        },
      },
    ),
    null,
  );
  assert.equal(calls, 0);
});

test('native: preserves original timestamps, publisher, lifecycle, and SDK provenance', async () => {
  const result = await resolveNativeWebsite({ html, finalUrl: url }, url, {
    nativeResolver: async (input, options) => {
      assert.equal(input, url);
      assert.equal(options.allowPrivateIps, false);
      return resolved();
    },
  });
  assert.equal(result?.outcome, 'extracted');
  if (result?.outcome === 'extracted') {
    assert.deepEqual(result.candidate, event);
    assert.equal(result.preserveDocument, true);
  }
  assert.deepEqual(result?.nativeProvenance, resolved().provenance);
  assert.equal(result?.sourceRelationship, 'source-linked');
});

test('native: direct JSON invokes the SDK without HTML discovery', async () => {
  let calls = 0;
  const result = await resolveNativeWebsite(
    { html: JSON.stringify(event), finalUrl: documentUrl, contentType: 'application/json' },
    documentUrl,
    {
      nativeResolver: async (input) => {
        assert.equal(input, documentUrl);
        calls++;
        return resolved();
      },
    },
  );
  assert.equal(result?.outcome, 'extracted');
  assert.equal(calls, 1);
});

test('native: SDK relationship warnings require review without rewriting the event', async () => {
  const result = await resolveNativeWebsite({ html, finalUrl: url }, url, {
    nativeResolver: async () => resolved(['Page and declared event URL differ.']),
  });
  assert.equal(result?.outcome, 'extracted');
  if (result?.outcome === 'extracted') {
    assert.deepEqual(result.candidate, event);
    assert.ok(
      result.issues.some(
        (issue) => issue.code === 'native_relationship_warning' && issue.severity === 'blocking',
      ),
    );
    assert.equal(result.sourceRelationship, 'unverified');
  }
});

test('native: invalid advertised documents fail without falling through to metadata', async () => {
  const result = await resolveNativeWebsite({ html, finalUrl: url }, url, {
    nativeResolver: async () => ({ ...resolved(), event: { ...event, starts_at: 'unknown' } }),
  });
  assert.equal(result?.outcome, 'failed');
  if (result?.outcome === 'failed') {
    assert.equal(result.error.code, 'ERR_NATIVE_INVALID_DOCUMENT');
    assert.ok(result.issues && result.issues.length > 0);
  }
});

test('native: private discovery links are rejected before invoking the SDK', async () => {
  let called = false;
  const result = await resolveNativeWebsite(
    { html: html.replace('/workshop.openajang.json', 'https://127.0.0.1/private'), finalUrl: url },
    url,
    {
      nativeResolver: async () => {
        called = true;
        return resolved();
      },
    },
  );
  assert.equal(result?.outcome, 'blocked');
  if (result?.outcome === 'blocked') {
    assert.equal(result.error.code, 'ERR_NATIVE_BLOCKED');
  }
  assert.equal(called, false);
});

test('native: SDK security failures stop resolution', async () => {
  const result = await resolveNativeWebsite({ html, finalUrl: url }, url, {
    nativeResolver: async () => {
      throw new ResolverSecurityError('Private DNS destination.');
    },
  });
  assert.equal(result?.outcome, 'blocked');
  if (result?.outcome === 'blocked') {
    assert.equal(result.error.code, 'ERR_NATIVE_BLOCKED');
  }
});

test('native: real SDK resolves the advertised JSON endpoint through its public API', async () => {
  const requests: string[] = [];
  const lookupMock = mock.method(dns, 'lookup', (_host: string, _options: any, callback: any) =>
    callback(null, [{ address: '93.184.216.34', family: 4 }]),
  );
  const requestMock = mock.method(
    https,
    'request',
    (options: any, onResponse: (response: any) => void) => {
      requests.push(options.path);
      assert.equal(options.headers['User-Agent'], 'OpenAjang-Resolver/0.1.0');
      const request = new EventEmitter() as any;
      request.destroy = () => {};
      request.end = () =>
        queueMicrotask(() => {
          const response = new EventEmitter() as any;
          response.statusCode = 200;
          response.headers = {
            'content-type': options.path.endsWith('.json')
              ? 'application/vnd.openajang+json'
              : 'text/html',
          };
          response.destroy = () => {};
          onResponse(response);
          response.emit(
            'data',
            Buffer.from(options.path.endsWith('.json') ? JSON.stringify(event) : html),
          );
          response.emit('end');
        });
      return request;
    },
  );
  syncBuiltinESMExports();
  try {
    const result = await resolveNativeWebsite({ html, finalUrl: url }, url);
    assert.equal(result?.outcome, 'extracted', JSON.stringify(result));
    assert.deepEqual(requests, ['/workshop.openajang.json']);
    assert.equal(result?.nativeProvenance?.documentUrl, documentUrl);
    if (result?.outcome === 'extracted') assert.deepEqual(result.candidate, event);
  } finally {
    requestMock.mock.restore();
    lookupMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('native: direct JSON uses initialResponse with zero HTTP requests', async () => {
  const requests: string[] = [];
  const lookupMock = mock.method(dns, 'lookup', (_host: string, _options: any, callback: any) =>
    callback(null, [{ address: '93.184.216.34', family: 4 }]),
  );
  const requestMock = mock.method(https, 'request', (options: any) => {
    requests.push(options.path);
    throw new Error('Unexpected HTTP request for direct JSON');
  });
  syncBuiltinESMExports();
  try {
    const result = await resolveNativeWebsite(
      { html: JSON.stringify(event), finalUrl: documentUrl, contentType: 'application/json' },
      documentUrl,
    );
    assert.equal(result?.outcome, 'extracted', JSON.stringify(result));
    assert.deepEqual(requests, []);
    assert.equal(result?.nativeProvenance?.documentUrl, documentUrl);
    if (result?.outcome === 'extracted') assert.deepEqual(result.candidate, event);
  } finally {
    requestMock.mock.restore();
    lookupMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('native integration parity: valid native document yields ready ConversionResult', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html, finalUrl: url }),
    nativeResolver: async () => resolved(),
  });
  assert.equal(result.outcome, 'ready');
  if (result.outcome === 'ready') {
    assert.deepEqual(result.event, event);
    assert.equal(result.nativeProvenance?.documentUrl, documentUrl);
    assert.equal(result.sourceRelationship, 'source-linked');
  }
});

test('native integration parity: relationship warnings yield needs_review ConversionResult', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html, finalUrl: url }),
    nativeResolver: async () => resolved(['URL mismatch warning.']),
  });
  assert.equal(result.outcome, 'needs_review');
  if (result.outcome === 'needs_review') {
    assert.deepEqual(result.candidate, event);
    assert.ok(result.issues.some((i) => i.code === 'native_relationship_warning'));
  }
});

test('native integration parity: invalid native document yields failed ConversionResult with ERR_NATIVE_INVALID_DOCUMENT', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html, finalUrl: url }),
    nativeResolver: async () => ({ ...resolved(), event: { ...event, starts_at: 'invalid' } }),
  });
  assert.equal(result.outcome, 'failed');
  if (result.outcome === 'failed') {
    assert.equal(result.error.code, 'ERR_NATIVE_INVALID_DOCUMENT');
    assert.ok(result.issues.length > 0);
  }
});

test('native integration parity: private discovery link yields blocked source outcome', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({
      html: html.replace('/workshop.openajang.json', 'https://127.0.0.1/private'),
      finalUrl: url,
    }),
  });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.sources[0].outcome, 'blocked');
  if (result.outcome === 'failed') {
    assert.equal(result.error.code, 'ERR_NATIVE_BLOCKED');
  }
});
