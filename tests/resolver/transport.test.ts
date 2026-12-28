import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pinnedLookup } from '../../src/resolver/http.js';
import { assertCompatibleDestination } from '../../src/resolver/registry.js';
import {
  validatePublicIp,
  resolveAndValidateDns,
  resolveAndValidateAllDns,
  fetchSafePage,
  TransportError,
} from '../../src/resolver/transport.js';

describe('Transport Security & Validation', () => {
  describe('validatePublicIp', () => {
    it('allows public IPv4 and IPv6 addresses in global unicast range', () => {
      assert.doesNotThrow(() => validatePublicIp('93.184.216.34'));
      assert.doesNotThrow(() => validatePublicIp('1.1.1.1'));
      assert.doesNotThrow(() => validatePublicIp('2606:4700:4700::1111'));
      assert.doesNotThrow(() => validatePublicIp('2001:4860:4860::8888'));
    });

    it('blocks loopback addresses', () => {
      assert.throws(
        () => validatePublicIp('127.0.0.1'),
        (err: any) => {
          return err instanceof TransportError && err.code === 'ERR_BLOCKED';
        },
      );
      assert.throws(
        () => validatePublicIp('::1'),
        (err: any) => {
          return err instanceof TransportError && err.code === 'ERR_BLOCKED';
        },
      );
    });

    it('blocks private RFC 1918 addresses', () => {
      assert.throws(
        () => validatePublicIp('10.0.0.1'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
      assert.throws(
        () => validatePublicIp('172.16.0.1'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
      assert.throws(
        () => validatePublicIp('192.168.1.100'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('blocks link-local and cloud metadata addresses', () => {
      assert.throws(
        () => validatePublicIp('169.254.169.254'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('blocks carrier-grade NAT and unspecified addresses', () => {
      assert.throws(
        () => validatePublicIp('100.64.0.1'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
      assert.throws(
        () => validatePublicIp('0.0.0.0'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('blocks unique-local IPv6 and IPv4-mapped loopback', () => {
      assert.throws(
        () => validatePublicIp('fc00::1'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
      assert.throws(
        () => validatePublicIp('::ffff:127.0.0.1'),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('blocks reserved IPv6 addresses outside global unicast 2000::/3', () => {
      assert.throws(
        () => validatePublicIp('4000::1'),
        (err: any) => {
          return err instanceof TransportError && err.code === 'ERR_BLOCKED';
        },
      );
      assert.throws(
        () => validatePublicIp('1fff::1'),
        (err: any) => {
          return err instanceof TransportError && err.code === 'ERR_BLOCKED';
        },
      );
    });
  });

  describe('resolveAndValidateDns', () => {
    it('rejects hostnames resolving to private IP', async () => {
      await assert.rejects(
        resolveAndValidateDns('lu.ma', async () => [{ address: '127.0.0.1', family: 4 }]),
        (err: any) => err instanceof TransportError && err.code === 'ERR_BLOCKED',
      );
    });

    it('returns public IP entry when resolution is safe', async () => {
      const entry = await resolveAndValidateDns('lu.ma', async () => [
        { address: '93.184.216.34', family: 4 },
      ]);
      assert.equal(entry.address, '93.184.216.34');
      assert.equal(entry.family, 4);
    });

    it('enforces DNS timeout when lookup hangs or exceeds timeoutMs', async () => {
      const slowLookup = () => new Promise<never>(() => {});
      await assert.rejects(
        resolveAndValidateDns('lu.ma', slowLookup, 50),
        (err: any) => err instanceof TransportError && err.code === 'ERR_TIMEOUT',
      );
    });
  });

  describe('resolveAndValidateAllDns', () => {
    it('returns every validated entry with IPv4 before IPv6', async () => {
      const entries = await resolveAndValidateAllDns('lu.ma', async () => [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '185.199.111.153', family: 4 },
        { address: '185.199.108.153', family: 4 },
      ]);
      assert.deepEqual(
        entries.map((e) => e.address),
        ['185.199.111.153', '185.199.108.153', '2606:4700:4700::1111'],
      );
    });

    it('rejects the whole set when any address is private', async () => {
      await assert.rejects(
        resolveAndValidateAllDns('lu.ma', async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.1', family: 4 },
        ]),
        (err: any) => err instanceof TransportError && err.code === 'ERR_BLOCKED',
      );
    });

    it('keeps resolveAndValidateDns returning the first entry', async () => {
      const entry = await resolveAndValidateDns('lu.ma', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '8.8.8.8', family: 4 },
      ]);
      assert.equal(entry.address, '93.184.216.34');
    });
  });

  describe('pinnedLookup', () => {
    const entries = [
      { address: '93.184.216.34', family: 4 },
      { address: '8.8.8.8', family: 4 },
    ];

    it('answers with every entry when all is requested', async () => {
      const result = await new Promise<unknown>((resolve) =>
        pinnedLookup(entries)!('x', { all: true }, ((_e: unknown, a: unknown) =>
          resolve(a)) as any),
      );
      assert.deepEqual(result, entries);
    });

    it('answers with the first entry otherwise', async () => {
      const result = await new Promise<unknown[]>((resolve) =>
        pinnedLookup(entries)!('x', {}, ((_e: unknown, a: string, f: number) =>
          resolve([a, f])) as any),
      );
      assert.deepEqual(result, ['93.184.216.34', 4]);
    });

    it('lets a real request fall back past an unreachable first address', async () => {
      const server = http.createServer((_req, res) => res.end('ok'));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      try {
        // Nothing listens on ::1 at this port, so autoSelectFamily has to move on to IPv4.
        const body = await new Promise<string>((resolve, reject) => {
          http
            .get(
              {
                hostname: 'pinned.test',
                port,
                autoSelectFamily: true,
                lookup: pinnedLookup([
                  { address: '::1', family: 6 },
                  { address: '127.0.0.1', family: 4 },
                ]),
              },
              (res) => {
                let data = '';
                res.on('data', (c) => (data += c));
                res.on('end', () => resolve(data));
              },
            )
            .on('error', reject);
        });
        assert.equal(body, 'ok');
      } finally {
        server.close();
      }
    });
  });

  describe('fetchSafePage with injected seams', () => {
    const mockPublicDns = async () => [{ address: '93.184.216.34', family: 4 }];

    it('rejects non-HTTPS URLs before fetching', async () => {
      await assert.rejects(
        fetchSafePage('http://lu.ma/my-event', { dnsLookup: mockPublicDns }),
        (err: any) => err.code === 'ERR_DISALLOWED_PROTOCOL',
      );
    });

    it('rejects URLs containing user credentials', async () => {
      await assert.rejects(
        fetchSafePage('https://admin:secret@lu.ma/my-event', { dnsLookup: mockPublicDns }),
        (err: any) => err.code === 'ERR_DISALLOWED_CREDENTIALS',
      );
    });

    it('rejects URLs with non-default ports', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma:8443/my-event', { dnsLookup: mockPublicDns }),
        (err: any) => err.code === 'ERR_DISALLOWED_PORT',
      );
    });

    it('blocks SSRF when host resolves to private IP', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: async () => [{ address: '10.20.30.40', family: 4 }],
        }),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('successfully fetches page content from 200 OK response', async () => {
      const page = await fetchSafePage('https://lu.ma/open-meetup', {
        dnsLookup: mockPublicDns,
        requestHandler: async () => ({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body><h1>Event Title</h1></body></html>',
        }),
      });

      assert.equal(page.html, '<html><body><h1>Event Title</h1></body></html>');
      assert.equal(page.finalUrl, 'https://lu.ma/open-meetup');
    });

    it('follows valid HTTPS redirect to allowlisted host of same platform/kind', async () => {
      let callCount = 0;
      const page = await fetchSafePage('https://luma.com/event-slug', {
        dnsLookup: mockPublicDns,
        requestHandler: async (url) => {
          callCount++;
          if (callCount === 1) {
            return {
              statusCode: 301,
              headers: { location: 'https://lu.ma/event-slug' },
              body: '',
            };
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><body>Luma Final</body></html>',
          };
        },
      });

      assert.equal(callCount, 2);
      assert.equal(page.finalUrl, 'https://lu.ma/event-slug');
      assert.equal(page.html, '<html><body>Luma Final</body></html>');
    });

    it('blocks unsupported redirect status codes (e.g. 300, 304)', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 300,
            headers: { location: 'https://lu.ma/my-event-redirect' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_UNSUPPORTED_REDIRECT',
      );
    });

    it('blocks redirect that changes platform (e.g. luma to facebook)', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://www.facebook.com/events/123456789012345' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_DISALLOWED_REDIRECT' && err.message.includes('platform'),
      );
    });

    it('blocks redirect from facebook event to post page and rejects kind changes', async () => {
      await assert.rejects(
        fetchSafePage('https://www.facebook.com/events/123456789012345', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://www.facebook.com/permalink.php?story_fbid=999&id=111' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () =>
          assertCompatibleDestination(
            {
              platform: 'facebook',
              kind: 'event',
              canonicalUrl: 'https://www.facebook.com/events/123456789012345',
              id: '123456789012345',
              redirectPolicy: 'same-resource',
            },
            {
              platform: 'facebook',
              kind: 'post',
              canonicalUrl: 'https://www.facebook.com/permalink.php?story_fbid=999&id=111',
              id: '999',
              redirectPolicy: 'same-resource',
            },
          ),
        (err: any) => err.code === 'ERR_DISALLOWED_REDIRECT' && err.message.includes('kind'),
      );
    });

    it('blocks redirect that changes numeric Facebook event target ID', async () => {
      await assert.rejects(
        fetchSafePage('https://www.facebook.com/events/123456789012345', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://www.facebook.com/events/987654321098765' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_DISALLOWED_REDIRECT' && err.message.includes('target ID'),
      );
    });

    it('keeps provider redirects within the selected platform', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://attacker.example.com/steal' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_DISALLOWED_REDIRECT',
      );
    });

    it('blocks redirect to non-HTTPS protocol', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'http://lu.ma/unencrypted' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_DISALLOWED_PROTOCOL',
      );
    });

    it('blocks redirect resolving to private IP', async () => {
      let step = 0;
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          dnsLookup: async () => {
            step++;
            if (step === 1) return [{ address: '93.184.216.34', family: 4 }];
            return [{ address: '127.0.0.1', family: 4 }];
          },
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://lu.ma/internal-step' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_BLOCKED',
      );
    });

    it('enforces redirect hop cap', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/my-event', {
          maxRedirects: 2,
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 302,
            headers: { location: 'https://lu.ma/my-event' },
            body: '',
          }),
        }),
        (err: any) => err.code === 'ERR_TOO_MANY_REDIRECTS',
      );
    });

    it('throws on non-2xx status code', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/nonexistent', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 404,
            headers: {},
            body: 'Not Found',
          }),
        }),
        (err: any) => err.code === 'ERR_HTTP_STATUS' && err.statusCode === 404,
      );
    });

    it('enforces maxBytes limit on requestHandler response seam', async () => {
      const hugeBody = 'x'.repeat(200);
      await assert.rejects(
        fetchSafePage('https://lu.ma/huge-page', {
          maxBytes: 100,
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: hugeBody,
          }),
        }),
        (err: any) => err.code === 'ERR_BODY_TOO_LARGE',
      );
    });

    it('rejects unsupported response content encoding (e.g. gzip)', async () => {
      await assert.rejects(
        fetchSafePage('https://lu.ma/compressed', {
          dnsLookup: mockPublicDns,
          requestHandler: async () => ({
            statusCode: 200,
            headers: { 'content-encoding': 'gzip' },
            body: 'compressed-bytes',
          }),
        }),
        (err: any) => err.code === 'ERR_UNSUPPORTED_ENCODING',
      );
    });

    it('enforces total fetch timeout across the operation', async () => {
      const hangingHandler = () => new Promise<never>(() => {});
      await assert.rejects(
        fetchSafePage('https://lu.ma/slow-page', {
          timeoutMs: 50,
          dnsLookup: mockPublicDns,
          requestHandler: hangingHandler,
        }),
        (err: any) => err.code === 'ERR_TIMEOUT',
      );
    });
  });
});
