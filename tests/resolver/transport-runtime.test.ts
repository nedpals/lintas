import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { fetchSafePage } from '../../src/resolver/transport.js';

test('parent regression: pinned lookup supports Node autoSelectFamily all-address callbacks', async () => {
  const requestMock = mock.method(
    https,
    'request',
    (options: any, onResponse: (response: any) => void) => {
      options.lookup('luma.com', { all: true }, (error: Error | null, addresses: unknown) => {
        assert.equal(error, null);
        assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
      });
      const request = new EventEmitter() as any;
      request.destroy = () => {};
      request.end = () =>
        queueMicrotask(() => {
          const response = new EventEmitter() as any;
          response.statusCode = 200;
          response.headers = { 'content-type': 'text/html' };
          response.destroy = () => {};
          onResponse(response);
          response.emit('data', Buffer.from('<html>event</html>'));
          response.emit('end');
        });
      return request;
    },
  );
  syncBuiltinESMExports();
  try {
    const result = await fetchSafePage('https://luma.com/example', {
      dnsLookup: async () => [{ address: '8.8.8.8', family: 4 }],
    });
    assert.equal(result.html, '<html>event</html>');
  } finally {
    requestMock.mock.restore();
    syncBuiltinESMExports();
  }
});
