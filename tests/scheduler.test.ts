import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { matchSource } from '../src/discover/index.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import {
  clampRefreshConcurrency,
  createRefreshScheduler,
  refreshStoredSources,
} from '../src/scheduler.js';
import { LISTING_TTL_MS } from '../src/source-state.js';
import { BridgeStore } from '../src/store.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const BASE = 'https://bridge.example';
const START = '2026-11-03T12:00:00.000Z';

function makeIcs(title: string, uid: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Test//EN',
    `X-WR-CALNAME:${title}`,
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261103T120000Z',
    'DTSTART:20261215T100000Z',
    'DTEND:20261215T120000Z',
    `SUMMARY:${title} Event`,
    'LOCATION:Main Hall, Davao City, PH',
    'ORGANIZER;CN=Community Org:mailto:org@example.org',
    'URL:https://example.org/events/' + uid,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

function seedSources(store: BridgeStore, urls: string[], checkedAt: string) {
  return urls.map((url) => {
    const ref = matchSource(url);
    store.ensureSource(ref, START);
    store.updateSource(ref.platform, ref.sourceId, {
      listingCheckedAt: checkedAt,
      updatedAt: checkedAt,
    });
    return ref;
  });
}

test('clampRefreshConcurrency bounds values to 1..8 with default 2', () => {
  assert.equal(clampRefreshConcurrency(undefined), 2);
  assert.equal(clampRefreshConcurrency(Number.NaN), 2);
  assert.equal(clampRefreshConcurrency(0), 1);
  assert.equal(clampRefreshConcurrency(-3), 1);
  assert.equal(clampRefreshConcurrency(4.9), 4);
  assert.equal(clampRefreshConcurrency(50), 8);
});

test('refreshStoredSources skips fresh sources when force is false and refreshes all when force is true', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const freshUrl = 'https://example.org/fresh.ics';
    const dueUrl = 'https://example.org/due.ics';
    const freshChecked = new Date(Date.parse(START) - 60_000).toISOString();
    const dueChecked = new Date(Date.parse(START) - LISTING_TTL_MS - 1_000).toISOString();
    seedSources(store, [freshUrl], freshChecked);
    seedSources(store, [dueUrl], dueChecked);

    const requested: string[] = [];
    const fetchPage: DiscoverFetch = async (url) => {
      requested.push(url);
      if (url === freshUrl) {
        return { html: makeIcs('Fresh', 'fresh-1'), finalUrl: url, contentType: 'text/calendar' };
      }
      return { html: makeIcs('Due', 'due-1'), finalUrl: url, contentType: 'text/calendar' };
    };

    const summary = await refreshStoredSources({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      fetchPage,
      force: false,
    });

    assert.equal(summary.forced, false);
    assert.equal(summary.total, 2);
    assert.equal(summary.refreshed, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.failed, 0);
    assert.deepEqual(requested, [dueUrl]);
    assert.equal(summary.results.find((r) => r.sourceUrl === freshUrl)?.outcome, 'skipped');
    assert.equal(summary.results.find((r) => r.sourceUrl === dueUrl)?.outcome, 'refreshed');
    assert.equal(summary.results.find((r) => r.sourceUrl === dueUrl)?.entryCount, 1);

    requested.length = 0;
    const forced = await refreshStoredSources({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      fetchPage,
      force: true,
    });
    assert.equal(forced.forced, true);
    assert.equal(forced.total, 2);
    assert.equal(forced.refreshed, 2);
    assert.equal(forced.skipped, 0);
    assert.equal(forced.failed, 0);
    assert.deepEqual(requested.sort(), [dueUrl, freshUrl]);
  } finally {
    store.close();
  }
});

test('refreshStoredSources isolates per-source failures and surfaces external-feed notices', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const failingUrl = 'https://example.org/failing.ics';
    const goodUrl = 'https://example.org/good.ics';
    const externalUrl = 'https://events.example.org/events';
    const dueChecked = new Date(Date.parse(START) - LISTING_TTL_MS - 1_000).toISOString();
    seedSources(store, [failingUrl, goodUrl, externalUrl], dueChecked);

    const fetchPage: DiscoverFetch = async (url) => {
      if (url === failingUrl) {
        throw new Error('upstream 503');
      }
      if (url === externalUrl) {
        return {
          html: fixture('website-external-feed.html'),
          finalUrl: url,
          contentType: 'text/html',
        };
      }
      return { html: makeIcs('Good', 'good-1'), finalUrl: url, contentType: 'text/calendar' };
    };

    const summary = await refreshStoredSources({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      fetchPage,
      force: true,
    });

    assert.equal(summary.total, 3);
    assert.equal(summary.refreshed, 2);
    assert.equal(summary.failed, 1);
    assert.equal(summary.skipped, 0);

    const failResult = summary.results.find((r) => r.sourceUrl === failingUrl);
    assert.equal(failResult?.outcome, 'failed');
    assert.match(failResult?.error ?? '', /upstream 503/);

    const goodResult = summary.results.find((r) => r.sourceUrl === goodUrl);
    assert.equal(goodResult?.outcome, 'refreshed');
    assert.equal(goodResult?.entryCount, 1);

    const externalResult = summary.results.find((r) => r.sourceUrl === externalUrl);
    assert.equal(externalResult?.outcome, 'external-feed');
  } finally {
    store.close();
  }
});

test('refreshStoredSources respects bounded concurrency', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const urls = Array.from({ length: 6 }, (_, idx) => `https://example.org/feed-${idx}.ics`);
    const dueChecked = new Date(Date.parse(START) - LISTING_TTL_MS - 1_000).toISOString();
    seedSources(store, urls, dueChecked);

    let active = 0;
    let maxActive = 0;
    const fetchPage: DiscoverFetch = async (url) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      const slug = url.split('/').at(-1)!.replace('.ics', '');
      return { html: makeIcs(slug, slug), finalUrl: url, contentType: 'text/calendar' };
    };

    const summary = await refreshStoredSources({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      fetchPage,
      force: true,
      concurrency: 2,
    });

    assert.equal(summary.total, 6);
    assert.equal(summary.refreshed, 6);
    assert.equal(summary.failed, 0);
    assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`);
    assert.ok(maxActive >= 1, `expected maxActive >= 1, got ${maxActive}`);
  } finally {
    store.close();
  }
});

test('createRefreshScheduler prevents overlapping runs, reports errors, and stops cleanly', async () => {
  assert.throws(() =>
    createRefreshScheduler({
      intervalMs: 0,
      run: async () => ({
        refreshedAt: START,
        forced: false,
        total: 0,
        refreshed: 0,
        skipped: 0,
        failed: 0,
        durationMs: 0,
        results: [],
      }),
    }),
  );

  let releaseRun: (() => void) | null = null;
  let calls = 0;
  const completed: number[] = [];
  const errors: unknown[] = [];
  let shouldThrow = false;

  const scheduler = createRefreshScheduler({
    intervalMs: 25,
    run: async () => {
      calls += 1;
      if (shouldThrow) throw new Error('boom');
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      return {
        refreshedAt: START,
        forced: false,
        total: 1,
        refreshed: 1,
        skipped: 0,
        failed: 0,
        durationMs: 1,
        results: [],
      };
    },
    onComplete: (summary) => completed.push(summary.total),
    onError: (err) => errors.push(err),
  });

  assert.equal(scheduler.isRunning(), false);
  const firstPromise = scheduler.triggerNow();
  assert.equal(scheduler.isRunning(), true);
  // Overlapping tick is skipped and returns null.
  assert.equal(await scheduler.triggerNow(), null);
  assert.equal(calls, 1);

  releaseRun?.();
  const firstSummary = await firstPromise;
  assert.equal(firstSummary?.refreshed, 1);
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(completed, [1]);

  shouldThrow = true;
  assert.equal(await scheduler.triggerNow(), null);
  assert.equal(errors.length, 1);
  assert.equal(scheduler.isRunning(), false);

  // Starting and stopping clears the interval cleanly.
  shouldThrow = false;
  scheduler.start();
  scheduler.stop();
  const countAfterStop = calls;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls, countAfterStop);
});
