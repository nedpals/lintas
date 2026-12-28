import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_ID } from '@openajang/core';
import { resolveUrl } from '../../src/resolver/resolver.js';
import { defaultRegistry } from '../../src/resolver/defaults.js';

const classifyUrl = (url: string) => defaultRegistry.classifyUrl(url);

const fixturesDir = path.join(import.meta.dirname, 'fixtures');
function readFixture(filename: string): string {
  return fs.readFileSync(path.join(fixturesDir, filename), 'utf-8');
}

describe('Core Orchestrator & URL Classification', () => {
  describe('Strict URL Classification', () => {
    it('classifies valid Luma event URLs', () => {
      const c1 = classifyUrl('https://lu.ma/my-community-hack');
      assert.equal(c1.platform, 'luma');
      assert.equal(c1.kind, 'event');
      assert.equal(c1.id, 'my-community-hack');

      const c2 = classifyUrl('https://luma.com/e/tech-summit-2026');
      assert.equal(c2.platform, 'luma');
      assert.equal(c2.kind, 'event');
      assert.equal(c2.id, 'tech-summit-2026');
    });

    it('rejects Luma non-event and reserved directory pages', () => {
      assert.throws(
        () => classifyUrl('https://lu.ma/'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://lu.ma/pricing'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://lu.ma/calendar'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://lu.ma/login'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
    });

    it('classifies Facebook numeric event URLs strictly', () => {
      const c1 = classifyUrl('https://www.facebook.com/events/123456789012345');
      assert.equal(c1.platform, 'facebook');
      assert.equal(c1.kind, 'event');
      assert.equal(c1.id, '123456789012345');

      const c2 = classifyUrl(
        'https://m.facebook.com/events/987654321098765/?active_tab=discussion',
      );
      assert.equal(c2.platform, 'facebook');
      assert.equal(c2.kind, 'event');
      assert.equal(c2.id, '987654321098765');
    });

    it('rejects Facebook non-event URLs including post URLs and calendar pages', () => {
      assert.throws(
        () => classifyUrl('https://www.facebook.com/events/calendar'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://www.facebook.com/events/birthdays'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://www.facebook.com/events/not-a-number'),
        (err: any) => err.code === 'ERR_INVALID_EVENT_ID',
      );
      assert.throws(
        () => classifyUrl('https://www.facebook.com/permalink.php?story_fbid=555666777&id=10001'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://www.facebook.com/developer-circle/posts/1122334455'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
    });

    it('rejects Facebook profile pages as non-event targets', () => {
      assert.throws(
        () => classifyUrl('https://www.facebook.com/profile.php'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
      assert.throws(
        () => classifyUrl('https://www.facebook.com/johndoe/about'),
        (err: any) => err.code === 'ERR_DISALLOWED_PAGE',
      );
    });

    it('routes websites and rejects non-HTTPS protocols, credentials, and ports', () => {
      // Static classification is provisional: native discovery runs only after the page is fetched.
      const generic = classifyUrl('https://events.example.org/workshop');
      assert.equal(generic.platform, 'native');
      assert.equal(generic.redirectPolicy, 'any-provider');
      assert.throws(
        () => classifyUrl('http://lu.ma/my-event'),
        (err: any) => err.code === 'ERR_DISALLOWED_PROTOCOL',
      );
      assert.throws(
        () => classifyUrl('https://user:pass@lu.ma/my-event'),
        (err: any) => err.code === 'ERR_DISALLOWED_CREDENTIALS',
      );
      assert.throws(
        () => classifyUrl('https://lu.ma:8080/my-event'),
        (err: any) => err.code === 'ERR_DISALLOWED_PORT',
      );
    });
  });

  describe('Resolver Conversion Defaults & Orchestration', () => {
    const fixedNow = new Date('2026-11-03T12:00:00Z');

    it('applies standard defaults ($schema, type, publisher, url, updated_at, status) using realistic fixture', async () => {
      const html = readFixture('luma-realistic-offline.html');
      const result = await resolveUrl('https://luma.com/ts-tech-meetup-2026', {
        now: () => fixedNow,
        fetchPage: async () => ({
          html,
          finalUrl: 'https://luma.com/ts-tech-meetup-2026',
        }),
      });

      assert.equal(result.outcome, 'ready');
      if (result.outcome === 'ready') {
        assert.equal(result.event.$schema, SCHEMA_ID);
        assert.equal(result.event.openajang, '0.1');
        assert.equal(result.event.type, 'event');
        assert.equal(result.event.url, 'https://luma.com/ts-tech-meetup-2026');
        assert.equal(result.event.status, 'scheduled');
        // Source provides updated_at in hydration payload
        assert.equal(result.event.updated_at, '2026-11-01T08:30:00.000Z');
        assert.deepEqual(result.event.publisher, { name: 'lintas' });
        assert.equal(result.event.title, 'TypeScript Tech Meetup 2026');
      }
    });

    it('defaults updated_at to retrieval time when source does not provide modification time', async () => {
      const html = readFixture('luma-jsonld-fallback.html');
      const result = await resolveUrl('https://lu.ma/jsonld-event', {
        now: () => fixedNow,
        fetchPage: async () => ({
          html,
          finalUrl: 'https://lu.ma/jsonld-event',
        }),
      });

      if (result.outcome === 'ready') {
        assert.equal(result.event.updated_at, '2026-11-03T12:00:00.000Z');
      } else if (result.outcome === 'needs_review') {
        assert.equal(result.candidate.updated_at, '2026-11-03T12:00:00.000Z');
      }
    });

    it('returns needs_review when required fields are missing in partial fixture', async () => {
      const html = readFixture('luma-partial.html');
      const result = await resolveUrl('https://lu.ma/partial-event', {
        fetchPage: async () => ({ html, finalUrl: 'https://lu.ma/partial-event' }),
      });

      assert.equal(result.outcome, 'needs_review');
      if (result.outcome === 'needs_review') {
        assert.ok(result.issues.length > 0);
        const hasMissingOrganizer = result.issues.some(
          (i) => i.code === 'required' && i.message.includes('organizer'),
        );
        assert.ok(hasMissingOrganizer);
      }
    });

    it('returns needs_review when multiple events are identified in the source', async () => {
      const html = readFixture('luma-multi-event.html');
      const result = await resolveUrl('https://luma.com/citytech', {
        fetchPage: async () => ({ html, finalUrl: 'https://luma.com/citytech' }),
      });

      assert.equal(result.outcome, 'needs_review');
      if (result.outcome === 'needs_review') {
        assert.ok(
          result.issues.some(
            (i) => i.code === 'multiple_events' || i.code === 'ERR_MULTIPLE_EVENTS',
          ),
        );
      }
    });

    it('returns failed when 0 events are identified', async () => {
      const html = readFixture('luma-unidentifiable.html');
      const result = await resolveUrl('https://lu.ma/not-found-slug', {
        fetchPage: async () => ({ html, finalUrl: 'https://lu.ma/not-found-slug' }),
      });

      assert.equal(result.outcome, 'failed');
      if (result.outcome === 'failed') {
        assert.equal(result.error.code, 'ERR_NO_EVENT_FOUND');
      }
    });

    it('preserves facebook_blocked code and blocked source outcome when Facebook login wall encountered', async () => {
      const html = readFixture('facebook-blocked.html');
      const result = await resolveUrl('https://www.facebook.com/events/123456789012345', {
        fetchPage: async () => ({
          html,
          finalUrl: 'https://www.facebook.com/events/123456789012345',
        }),
      });

      assert.equal(result.outcome, 'failed');
      if (result.outcome === 'failed') {
        assert.equal(result.error.code, 'facebook_blocked');
        assert.equal(result.sources.length, 1);
        assert.equal(result.sources[0].outcome, 'blocked');
      }
    });

    it('fails when URL classification rejects a private destination and returns sources: [] with JSON pointer path', async () => {
      const result = await resolveUrl('https://localhost/event/123');
      assert.equal(result.outcome, 'failed');
      if (result.outcome === 'failed') {
        assert.equal(result.error.code, 'ERR_BLOCKED');
        assert.deepEqual(result.sources, []);
        assert.equal(result.issues.length, 1);
        assert.equal(result.issues[0].path, '/url');
      }
    });
  });
});
