import { SERVICE_NAME, SERVICE_VERSION } from '../identity.js';

export const OPENAPI_DOCUMENT = {
  openapi: '3.1.0',
  info: {
    title: SERVICE_NAME,
    version: SERVICE_VERSION,
    description:
      'Turns public event listings into OpenAjang Atom feeds, hosts OpenAjang JSON documents, and resolves single public event URLs.',
  },
  servers: [{ url: '/' }],
  paths: {
    '/healthz': {
      get: {
        summary: 'Health check',
        responses: {
          '200': {
            description: 'Service is ready',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } },
          },
        },
      },
    },
    '/api': {
      get: {
        summary: 'API index',
        responses: {
          '200': {
            description: 'Endpoint links',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/api/openapi.json': {
      get: {
        summary: 'This OpenAPI description',
        responses: {
          '200': {
            description: 'OpenAPI 3.1 document',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/api/resolve': {
      get: {
        summary: 'Resolve a single public event URL without mutating stored feeds',
        description:
          'Performs a read-only SQLite lookup for events already resolved from tracked feeds before falling back to a 60s in-memory cache and live resolution.',
        parameters: [
          {
            name: 'url',
            in: 'query',
            required: true,
            description: 'Public event URL to resolve.',
            schema: { type: 'string', format: 'uri' },
          },
          {
            name: 'fresh',
            in: 'query',
            required: false,
            description: 'When true, bypass stored TTL and in-memory cache and resolve live.',
            schema: { type: 'boolean', default: false },
          },
        ],
        responses: {
          '200': {
            description: 'Resolved event result (outcome ready or needs_review)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ResolveResponse' },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '422': {
            description: 'Resolution failed (outcome failed)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ResolveResponse' },
              },
            },
          },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
      post: {
        summary: 'Resolve a single public event URL without mutating stored feeds',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['url'],
                additionalProperties: false,
                properties: {
                  url: { type: 'string', format: 'uri' },
                  fresh: { type: 'boolean', default: false },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Resolved event result (outcome ready or needs_review)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ResolveResponse' },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '422': {
            description: 'Resolution failed (outcome failed)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ResolveResponse' },
              },
            },
          },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/api/feeds': {
      get: {
        summary: 'List stored feeds or build one from a source URL',
        parameters: [
          {
            name: 'source',
            in: 'query',
            required: false,
            description: 'Public listing URL to convert into a feed. Omit to list stored feeds.',
            schema: { type: 'string', format: 'uri' },
          },
        ],
        responses: {
          '200': {
            description: 'Stored feed list or a built feed summary',
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    { $ref: '#/components/schemas/FeedList' },
                    { $ref: '#/components/schemas/FeedResult' },
                    { $ref: '#/components/schemas/ExternalFeedResult' },
                  ],
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
      post: {
        summary: 'Build or refresh a feed from a source URL',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['sourceUrl'],
                properties: { sourceUrl: { type: 'string', format: 'uri' } },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Built feed summary',
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    { $ref: '#/components/schemas/FeedResult' },
                    { $ref: '#/components/schemas/ExternalFeedResult' },
                  ],
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/api/feeds/{platform}/{sourceId}': {
      get: {
        summary: 'Build and summarize a stored feed',
        parameters: [
          {
            name: 'platform',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
              enum: ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website'],
            },
          },
          { name: 'sourceId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Built feed summary',
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    { $ref: '#/components/schemas/FeedResult' },
                    { $ref: '#/components/schemas/ExternalFeedResult' },
                  ],
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '404': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/feed': {
      get: {
        summary: 'Resolve a source URL and redirect to its canonical Atom feed',
        parameters: [
          {
            name: 'source',
            in: 'query',
            required: true,
            schema: { type: 'string', format: 'uri' },
          },
        ],
        responses: {
          '301': { description: 'Canonical Atom feed URL in Location' },
          '400': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/feed/{targetUrl}': {
      get: {
        summary: 'Resolve an appended public source URL and redirect to its canonical Atom feed',
        description:
          'Append any public source URL after /feed/, for example https://lintas.example/feed/https://luma.com/citytech or https://lintas.example/feed/https%3A%2F%2Fluma.com%2Fcitytech.',
        parameters: [
          {
            name: 'targetUrl',
            in: 'path',
            required: true,
            description: 'Public source URL appended after /feed/, raw or percent-encoded.',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '301': { description: 'Canonical Atom feed URL in Location' },
          '400': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/feeds/{platform}/{sourceId}.atom': {
      get: {
        summary: 'Canonical Atom feed',
        description:
          'Returns the current OpenAjang Atom feed for a stored source. Includes an RFC 5005 prev-archive link when archive mode is enabled and older entries have been archived.',
        parameters: [
          {
            name: 'platform',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
              enum: ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website'],
            },
          },
          { name: 'sourceId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Atom XML',
            content: { 'application/atom+xml': { schema: { type: 'string' } } },
          },
          '302': { description: 'Site publishes its own /events.atom feed in Location' },
          '304': { description: 'Not modified' },
          '404': { $ref: '#/components/responses/Error' },
          '429': { $ref: '#/components/responses/RateLimited' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/feeds/{platform}/{sourceId}/archive/{seq}.atom': {
      get: {
        summary: 'RFC 5005 archived Atom feed document',
        description:
          'Opt-in RFC 5005 section 4 archived feed document containing <fh:archive/> along with current, prev-archive, and next-archive links when available.',
        parameters: [
          {
            name: 'platform',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
              enum: ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website'],
            },
          },
          { name: 'sourceId', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'seq',
            in: 'path',
            required: true,
            schema: { type: 'integer', minimum: 1 },
          },
        ],
        responses: {
          '200': {
            description: 'Archived Atom XML document',
            content: { 'application/atom+xml': { schema: { type: 'string' } } },
          },
          '304': { description: 'Not modified' },
          '404': {
            description: 'Archive disabled, unknown, or expired by retention',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/feeds.opml': {
      get: {
        summary: 'All stored feeds as an OPML 2.0 subscription list',
        responses: {
          '200': {
            description: 'OPML XML',
            content: { 'text/x-opml': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/events/{platform}/{key}.json': {
      get: {
        summary: 'Hosted OpenAjang event document',
        parameters: [
          {
            name: 'platform',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
              enum: ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website'],
            },
          },
          { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'OpenAjang event document',
            content: { 'application/vnd.openajang+json': { schema: { type: 'object' } } },
          },
          '304': { description: 'Not modified' },
          '404': {
            description: 'Event document not found or pruned by retention',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '410': {
            description: 'Event document retired and superseded by a newer identity',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/admin/refresh': {
      post: {
        summary: 'Force discovery and re-resolution for a source',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'source',
            in: 'query',
            required: false,
            description: 'Public listing URL to refresh.',
            schema: { type: 'string', format: 'uri' },
          },
          {
            name: 'url',
            in: 'query',
            required: false,
            description: 'Alias for source.',
            schema: { type: 'string', format: 'uri' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  sourceUrl: { type: 'string', format: 'uri' },
                  source: { type: 'string', format: 'uri' },
                  url: { type: 'string', format: 'uri' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Refreshed feed summary' },
          '400': { $ref: '#/components/responses/Error' },
          '401': { $ref: '#/components/responses/Error' },
          '422': { $ref: '#/components/responses/Error' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/admin/refresh-all': {
      post: {
        summary: 'Refresh stored sources with bounded concurrency',
        description:
          'Refreshes stored sources that are due per the listing TTL, or all stored sources when force is true. Designed for predictable external cron sweeps. Concurrent calls coalesce onto the in-flight sweep; a force=true request arriving during a non-forced sweep waits for it to finish and then runs one forced sweep.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'force',
            in: 'query',
            required: false,
            description: 'When true, refresh all stored sources regardless of listing TTL.',
            schema: { type: 'boolean', default: false },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  force: { type: 'boolean', default: false },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Batch refresh summary',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RefreshAllResponse' },
              },
            },
          },
          '400': { $ref: '#/components/responses/Error' },
          '401': { $ref: '#/components/responses/Error' },
          '502': { $ref: '#/components/responses/Error' },
        },
      },
    },
    '/admin/sources': {
      get: {
        summary: 'List stored sources with admin status fields',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Stored sources',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          '401': { $ref: '#/components/responses/Error' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer' },
    },
    responses: {
      Error: {
        description: 'Error response',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      RateLimited: {
        description: 'Per-IP rate limit exceeded',
        headers: { 'Retry-After': { schema: { type: 'integer' } } },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
    schemas: {
      SourceRefreshResult: {
        type: 'object',
        required: ['platform', 'sourceId', 'sourceUrl', 'title', 'outcome'],
        properties: {
          platform: { type: 'string' },
          sourceId: { type: 'string' },
          sourceUrl: { type: 'string', format: 'uri' },
          title: { type: 'string' },
          outcome: { type: 'string', enum: ['refreshed', 'external-feed', 'skipped', 'failed'] },
          entryCount: { type: 'integer' },
          warnings: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      RefreshAllResponse: {
        type: 'object',
        required: [
          'refreshedAt',
          'forced',
          'total',
          'refreshed',
          'skipped',
          'failed',
          'durationMs',
          'results',
        ],
        properties: {
          refreshedAt: { type: 'string', format: 'date-time' },
          forced: { type: 'boolean' },
          total: { type: 'integer' },
          refreshed: { type: 'integer' },
          skipped: { type: 'integer' },
          failed: { type: 'integer' },
          durationMs: { type: 'integer' },
          results: {
            type: 'array',
            items: { $ref: '#/components/schemas/SourceRefreshResult' },
          },
        },
      },
      Health: {
        type: 'object',
        required: ['status'],
        properties: { status: { type: 'string', enum: ['ok'] } },
      },
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: { code: { type: 'string' }, message: { type: 'string' } },
          },
        },
      },
      SourceInfo: {
        type: 'object',
        required: ['platform', 'sourceId', 'sourceUrl', 'title', 'feedId', 'feedPath', 'feedUrl'],
        properties: {
          platform: { type: 'string' },
          sourceId: { type: 'string' },
          sourceUrl: { type: 'string', format: 'uri' },
          title: { type: 'string' },
          htmlUrl: { type: ['string', 'null'] },
          feedId: { type: 'string' },
          feedPath: { type: 'string' },
          feedUrl: { type: 'string', format: 'uri' },
        },
      },
      FeedList: {
        type: 'object',
        required: ['feeds', 'count'],
        properties: {
          count: { type: 'integer' },
          feeds: {
            type: 'array',
            items: {
              type: 'object',
              required: [
                'id',
                'platform',
                'sourceId',
                'title',
                'sourceUrl',
                'feedUrl',
                'feedId',
                'role',
                'unofficial',
                'converter',
                'entryCount',
                'updatedAt',
              ],
              properties: {
                id: { type: 'string' },
                platform: { type: 'string' },
                sourceId: { type: 'string' },
                title: { type: 'string' },
                websiteUrl: { type: ['string', 'null'] },
                sourceUrl: { type: 'string', format: 'uri' },
                feedUrl: { type: 'string', format: 'uri' },
                feedId: { type: 'string' },
                role: { const: 'converter' },
                unofficial: { const: true },
                converter: { type: 'string' },
                entryCount: { type: 'integer' },
                updatedAt: { type: 'string' },
              },
            },
          },
        },
      },
      FeedResult: {
        type: 'object',
        required: [
          'kind',
          'source',
          'feedUrl',
          'role',
          'unofficial',
          'converter',
          'updated',
          'etag',
          'lastModified',
          'entryCount',
          'entries',
          'warnings',
        ],
        properties: {
          kind: { const: 'feed' },
          source: { $ref: '#/components/schemas/SourceInfo' },
          feedUrl: { type: 'string', format: 'uri' },
          role: { const: 'converter' },
          unofficial: { const: true },
          converter: { type: 'string' },
          updated: { type: 'string' },
          etag: { type: 'string' },
          lastModified: { type: 'string' },
          entryCount: { type: 'integer' },
          entries: { type: 'array', items: { type: 'object' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      ExternalFeedResult: {
        type: 'object',
        required: ['kind', 'source', 'feedUrl', 'title', 'htmlUrl'],
        properties: {
          kind: { const: 'external-feed' },
          source: { $ref: '#/components/schemas/SourceInfo' },
          feedUrl: { type: 'string', format: 'uri' },
          title: { type: 'string' },
          htmlUrl: { type: ['string', 'null'] },
        },
      },
      BridgeResolutionMeta: {
        type: 'object',
        required: [
          'source',
          'cached',
          'hostedDocumentUrl',
          'feedUrl',
          'platform',
          'sourceId',
          'lastResolvedAt',
        ],
        properties: {
          source: { type: 'string', enum: ['store', 'live'] },
          cached: { type: 'boolean' },
          hostedDocumentUrl: { type: ['string', 'null'], format: 'uri' },
          feedUrl: { type: ['string', 'null'], format: 'uri' },
          platform: { type: ['string', 'null'] },
          sourceId: { type: ['string', 'null'] },
          lastResolvedAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      ResolverSource: {
        type: 'object',
        required: ['suppliedUrl', 'finalUrl', 'platform', 'kind', 'retrievedAt', 'outcome'],
        properties: {
          suppliedUrl: { type: 'string' },
          finalUrl: { type: ['string', 'null'] },
          platform: { type: 'string' },
          kind: { type: 'string' },
          retrievedAt: { type: 'string', format: 'date-time' },
          outcome: { type: 'string', enum: ['retrieved', 'blocked', 'failed'] },
        },
      },
      ResolverIssue: {
        type: 'object',
        required: ['code', 'path', 'message', 'severity'],
        properties: {
          code: { type: 'string' },
          path: { type: 'string' },
          message: { type: 'string' },
          severity: { type: 'string', enum: ['warning', 'blocking'] },
          params: { type: 'object', additionalProperties: true },
        },
      },
      ResolverEvidence: {
        type: 'object',
        required: ['path', 'sourceIndex', 'locator', 'excerpt', 'method'],
        properties: {
          path: { type: 'string' },
          sourceIndex: { type: 'integer' },
          locator: { type: 'string' },
          excerpt: { type: 'string' },
          method: { type: 'string', enum: ['structured', 'text', 'model'] },
        },
      },
      ResolverError: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
        },
      },
      ResolveResponse: {
        oneOf: [
          {
            type: 'object',
            required: [
              'format',
              'version',
              'outcome',
              'event',
              'sources',
              'evidence',
              'issues',
              'modelRuns',
              'bridge',
            ],
            properties: {
              format: { const: 'openajang-resolver-result' },
              version: { const: 1 },
              outcome: { const: 'ready' },
              event: { type: 'object', additionalProperties: true },
              sources: { type: 'array', items: { $ref: '#/components/schemas/ResolverSource' } },
              evidence: { type: 'array', items: { $ref: '#/components/schemas/ResolverEvidence' } },
              issues: { type: 'array', items: { $ref: '#/components/schemas/ResolverIssue' } },
              modelRuns: { type: 'array', items: { type: 'object' } },
              sourceRelationship: { type: 'string', enum: ['source-linked', 'unverified'] },
              bridge: { $ref: '#/components/schemas/BridgeResolutionMeta' },
            },
          },
          {
            type: 'object',
            required: [
              'format',
              'version',
              'outcome',
              'candidate',
              'sources',
              'evidence',
              'issues',
              'modelRuns',
              'bridge',
            ],
            properties: {
              format: { const: 'openajang-resolver-result' },
              version: { const: 1 },
              outcome: { const: 'needs_review' },
              candidate: { type: 'object', additionalProperties: true },
              sources: { type: 'array', items: { $ref: '#/components/schemas/ResolverSource' } },
              evidence: { type: 'array', items: { $ref: '#/components/schemas/ResolverEvidence' } },
              issues: { type: 'array', items: { $ref: '#/components/schemas/ResolverIssue' } },
              modelRuns: { type: 'array', items: { type: 'object' } },
              sourceRelationship: { type: 'string', enum: ['source-linked', 'unverified'] },
              bridge: { $ref: '#/components/schemas/BridgeResolutionMeta' },
            },
          },
          {
            type: 'object',
            required: [
              'format',
              'version',
              'outcome',
              'error',
              'sources',
              'evidence',
              'issues',
              'modelRuns',
              'bridge',
            ],
            properties: {
              format: { const: 'openajang-resolver-result' },
              version: { const: 1 },
              outcome: { const: 'failed' },
              error: { $ref: '#/components/schemas/ResolverError' },
              sources: { type: 'array', items: { $ref: '#/components/schemas/ResolverSource' } },
              evidence: { type: 'array', items: { $ref: '#/components/schemas/ResolverEvidence' } },
              issues: { type: 'array', items: { $ref: '#/components/schemas/ResolverIssue' } },
              modelRuns: { type: 'array', items: { type: 'object' } },
              bridge: { $ref: '#/components/schemas/BridgeResolutionMeta' },
            },
          },
        ],
      },
    },
  },
} as const;
