import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createResolver } from '../../src/resolver/core.js';
import { createDefaultProviders } from '../../src/resolver/defaults.js';
import {
  MAX_HYDRATION_CHARS,
  decodeEntities,
  htmlToText,
  isBevyEventPath,
  isBevyPage,
} from '../../src/resolver/providers/bevy/parser.js';
import { createBevyProvider } from '../../src/resolver/providers/bevy/provider.js';
import type { ConversionResult } from '../../src/resolver/types.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const now = () => new Date('2026-11-03T12:00:00Z');

const syncUrl =
  'https://gdg.community.dev/events/details/google-gdg-davao-presents-gdg-davao-sync-amp-sip/';
const devfestUrl =
  'https://gdg.community.dev/events/details/google-gdg-davao-presents-devfest-davao-2026/';
const aceUrl =
  'https://ace.atlassian.com/events/details/atlassian-community-leader-events-presents-bevy-best-practices-ameremea/';

const NEXT_DATA = /(<script id="__NEXT_DATA__"[^>]*>)([\s\S]*?)(<\/script>)/;

/** Rewrite eventData in a fixture; a value of undefined deletes the field. */
function withEventData(html: string, patch: Record<string, unknown>): string {
  return html.replace(NEXT_DATA, (_, open: string, json: string, close: string) => {
    const data = JSON.parse(json);
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete data.props.pageProps.eventData[key];
      else data.props.pageProps.eventData[key] = value;
    }
    return `${open}${JSON.stringify(data).replace(/<\//g, '<\\/')}${close}`;
  });
}

function withoutHydration(html: string): string {
  return html.replace(NEXT_DATA, '');
}

function withoutJsonLd(html: string): string {
  return html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
}

function withJsonLd(html: string, patch: Record<string, unknown>): string {
  return html.replace(
    /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/,
    (_, open: string, json: string, close: string) =>
      `${open}${JSON.stringify({ ...JSON.parse(json), ...patch })}${close}`,
  );
}

async function resolve(html: string, url: string): Promise<ConversionResult> {
  const resolver = createResolver({
    providers: createDefaultProviders(),
    now,
    fetchPage: async () => ({ html, finalUrl: url }),
  });
  return resolver.resolveUrl(url);
}

const codes = (result: ConversionResult) => result.issues.map((issue) => issue.code);

function ready(result: ConversionResult) {
  assert.equal(result.outcome, 'ready', JSON.stringify(result.issues));
  return result.event;
}

function candidateOf(result: ConversionResult) {
  assert.ok(result.outcome === 'needs_review', `expected needs_review, got ${result.outcome}`);
  return result.candidate;
}

test('Bevy provider through createResolver', async (t) => {
  await t.test('maps the Sync & Sip fixture from the hydration data', async () => {
    const result = await resolve(fixture('bevy-sync-sip.html'), syncUrl);
    const event = ready(result);
    assert.equal(result.sources[0].platform, 'bevy');
    assert.equal(event.title, 'GDG Davao Sync & Sip');
    assert.ok(event.description?.startsWith('Join us for GDG Davao Sync & Sip, a laid-back'));
    assert.ok(!event.description?.includes('<'));
    assert.equal(event.url, syncUrl);
    assert.equal(event.starts_at, '2026-06-20T13:00:00+08:00');
    assert.equal(event.ends_at, '2026-06-20T15:00:00+08:00');
    assert.equal(event.time_zone, 'Asia/Manila');
    assert.equal(event.status, 'scheduled');
    assert.deepEqual(event.organizer, {
      name: 'GDG Davao',
      url: 'https://gdg.community.dev/gdg-davao/',
    });
    assert.deepEqual(event.location, {
      type: 'physical',
      physical: {
        status: 'confirmed',
        name: 'Fika Cafe, Diamond Piazza',
        address: {
          street: 'Poblacion Market Central, C. Bangoy Street, Barangay 4-A (Pob.)',
          locality: 'Mindanao, Davao Del Sur, Davao City, Barangay 4-A (Pob.)',
          region: 'Davao Region',
          postal_code: '8000',
          country: 'PH',
        },
      },
    });
    assert.ok(event.image?.url.startsWith('https://res.cloudinary.com/'));
    assert.deepEqual(event.tags, ['Networking', 'Tech Talk / Meetup']);
    assert.deepEqual(event.same_as, ['https://gdg.community.dev/e/mmcg4q/']);
    assert.deepEqual(event.tickets, [
      {
        id: 'bevy-126528',
        name: 'Free registration',
        url: syncUrl,
        price: { amount: '0', currency: 'USD' },
      },
    ]);
    assert.equal(event.extensions, undefined);
  });

  await t.test('keeps field evidence with hydration locators', async () => {
    const result = await resolve(fixture('bevy-sync-sip.html'), syncUrl);
    const byPath = (p: string) => result.evidence.find((item) => item.path === p);
    assert.equal(byPath('/title')?.locator, '__NEXT_DATA__:eventData.title');
    assert.equal(byPath('/title')?.excerpt, 'GDG Davao Sync & Sip');
    assert.equal(byPath('/starts_at')?.locator, '__NEXT_DATA__:eventData.start_date_iso');
    assert.equal(byPath('/time_zone')?.locator, '__NEXT_DATA__:eventData.event_timezone');
    assert.equal(byPath('/organizer')?.locator, '__NEXT_DATA__:eventData.chapter_title');
    assert.ok(result.evidence.every((item) => item.method === 'structured'));
  });

  await t.test('warns about a completed event through the core', async () => {
    const result = await resolve(fixture('bevy-sync-sip.html'), syncUrl);
    ready(result);
    const issue = result.issues.find((i) => i.code === 'past_event_status_unverified');
    assert.equal(issue?.path, '/status');
    assert.equal(issue?.severity, 'warning');
  });

  await t.test(
    'keeps a TBA venue as to_be_announced and ignores the stray virtual flag',
    async () => {
      const result = await resolve(fixture('bevy-devfest-tba.html'), devfestUrl);
      const event = ready(result);
      assert.equal(event.location.type, 'physical');
      assert.equal(event.location.physical?.status, 'to_be_announced');
      assert.equal(event.location.physical?.name, undefined);
      assert.deepEqual(event.location.physical?.address, {
        locality: 'Davao City',
        region: 'Davao Region',
        postal_code: '8000',
        country: 'PH',
      });
      assert.equal(event.location.virtual, undefined);
      assert.deepEqual(codes(result).sort(), ['venue_to_be_announced', 'virtual_flag_mismatch']);
      assert.ok(!JSON.stringify(event).includes('TBA'));
    },
  );

  await t.test('uses the external ticket link', async () => {
    const event = ready(await resolve(fixture('bevy-devfest-tba.html'), devfestUrl));
    assert.equal(event.tickets?.[0].url, 'https://apohub.gdgdavao.org/e/devfest-davao-2026');
    assert.equal(event.tickets?.[0].name, 'External registration');
    assert.equal(event.tickets?.[0].price, undefined);
    assert.equal(event.extensions, undefined);
  });

  await t.test('returns a hidden event as failed without a candidate', async () => {
    const result = await resolve(fixture('bevy-virtual-hidden.html'), aceUrl);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.sources[0].platform, 'bevy');
    assert.equal(result.sources[0].outcome, 'blocked');
    assert.equal(result.outcome === 'failed' && result.error.code, 'event_hidden');
    assert.ok(!('event' in result) && !('candidate' in result));
  });

  await t.test('flags a virtual event without a join link for review', async () => {
    const html = withEventData(fixture('bevy-virtual-hidden.html'), { is_hidden: false });
    const result = await resolve(html, aceUrl);
    const candidate = candidateOf(result);
    assert.equal(candidate.location?.type, 'virtual');
    // Bevy's own /e/<code>/ short link is the event page, not a meeting URL.
    assert.equal(candidate.location?.virtual?.url, undefined);
    assert.equal(candidate.location?.virtual?.status, 'to_be_announced');
    assert.ok(codes(result).includes('missing_virtual_access_info'));
    assert.equal(candidate.organizer?.name, 'Atlassian Champion Events');
    assert.equal(candidate.time_zone, 'Europe/Amsterdam');
    assert.equal(candidate.starts_at, '2022-06-07T18:00:00+02:00');
    assert.equal(candidate.extensions, undefined);
    assert.equal(candidate.tickets?.[0].price?.amount, '0');
  });

  await t.test('ignores the Bevy short link as a join link', async () => {
    const html = withEventData(fixture('bevy-virtual-hidden.html'), {
      is_hidden: false,
      join_virtual_event_url: 'https://ace.atlassian.com/e/mcvdch/',
      virtual_venue_link: 'https://ace.atlassian.com/e/mcvdch',
    });
    const result = await resolve(html, aceUrl);
    assert.ok(codes(result).includes('missing_virtual_access_info'));
  });

  await t.test('uses a real join link for a virtual event', async () => {
    const html = withEventData(fixture('bevy-virtual-hidden.html'), {
      is_hidden: false,
      join_virtual_event_url: 'https://meet.example.org/room/42',
    });
    const result = await resolve(html, aceUrl);
    const event = ready(result);
    assert.deepEqual(event.location, {
      type: 'virtual',
      virtual: { url: 'https://meet.example.org/room/42' },
    });
    const evidence = result.evidence.find((item) => item.path === '/location');
    assert.equal(evidence?.locator, '__NEXT_DATA__:eventData.join_virtual_event_url');
  });

  await t.test('reads a hybrid event with a venue and a join link', async () => {
    const html = withEventData(fixture('bevy-sync-sip.html'), {
      audience_type: 'HYBRID',
      virtual_venue_link: 'https://meet.example.org/hybrid',
    });
    const event = ready(
      await resolve(withJsonLd(html, { eventAttendanceMode: 'MixedEventAttendanceMode' }), syncUrl),
    );
    assert.equal(event.location.type, 'hybrid');
    assert.equal(event.location.physical?.name, 'Fika Cafe, Diamond Piazza');
    assert.equal(event.location.virtual?.url, 'https://meet.example.org/hybrid');
  });

  await t.test(
    'leaves the location unset when the flag contradicts a lone audience type',
    async () => {
      const html = withEventData(withoutJsonLd(fixture('bevy-devfest-tba.html')), {});
      const result = await resolve(html, devfestUrl);
      const candidate = candidateOf(result);
      assert.equal(candidate.location, undefined);
      assert.ok(codes(result).includes('virtual_flag_mismatch'));
    },
  );

  await t.test(
    'leaves the location unset when the audience type and JSON-LD disagree',
    async () => {
      const html = withJsonLd(fixture('bevy-sync-sip.html'), {
        eventAttendanceMode: 'OnlineEventAttendanceMode',
      });
      const result = await resolve(html, syncUrl);
      const candidate = candidateOf(result);
      assert.equal(candidate.location, undefined);
      assert.ok(codes(result).includes('attendance_mode_conflict'));
    },
  );

  await t.test('does not count placeholder venue text as a venue', async () => {
    for (const name of ['TBD', 'To be announced', 'N/A', '  ']) {
      const html = withEventData(fixture('bevy-sync-sip.html'), {
        venue_name: name,
        venue_address: name,
      });
      const event = ready(await resolve(html, syncUrl));
      assert.equal(event.location.physical?.status, 'to_be_announced', name);
      assert.equal(event.location.physical?.name, undefined, name);
    }
  });

  await t.test('reads the time zone only when it fits the offset', async () => {
    const mismatch = await resolve(
      withEventData(fixture('bevy-sync-sip.html'), { event_timezone: 'Europe/Paris' }),
      syncUrl,
    );
    assert.equal(mismatch.outcome === 'ready' && mismatch.event.time_zone, undefined);
    assert.ok(codes(mismatch).includes('timezone_offset_mismatch'));

    const invalid = await resolve(
      withEventData(fixture('bevy-sync-sip.html'), { event_timezone: 'Not/AZone' }),
      syncUrl,
    );
    assert.equal(invalid.outcome === 'ready' && invalid.event.time_zone, undefined);
    assert.ok(codes(invalid).includes('invalid_timezone'));
  });

  await t.test('warns about a missing end time and keeps the instant', async () => {
    const html = withEventData(fixture('bevy-sync-sip.html'), {
      end_date_iso: undefined,
      end_date: undefined,
    });
    const result = await resolve(html, syncUrl);
    assert.equal(ready(result).ends_at, undefined);
    assert.ok(codes(result).includes('missing_end_time'));
  });

  await t.test('takes cancellation only from JSON-LD', async () => {
    const cancelled = withJsonLd(fixture('bevy-sync-sip.html'), {
      eventStatus: 'https://schema.org/EventCancelled',
    });
    const result = await resolve(cancelled, syncUrl);
    assert.equal(ready(result).status, 'cancelled');
    assert.equal(
      result.evidence.find((item) => item.path === '/status')?.locator,
      'application/ld+json:eventStatus',
    );
  });

  await t.test('decodes entities and converts description markup', async () => {
    const html = withEventData(fixture('bevy-sync-sip.html'), {
      description:
        '<p>Bring it&nbsp;all &amp; more&#x27;s &lt;fun&gt;.<br>Second line.</p><ul><li>One</li><li>Two &rsquo;s</li></ul><script>alert(1)</script>',
    });
    const event = ready(await resolve(html, syncUrl));
    assert.equal(
      event.description,
      "Bring it all & more's <fun>.\nSecond line.\n\n- One\n- Two ’s",
    );
  });

  await t.test('prefers the short description only when the full one is empty', async () => {
    const html = withEventData(fixture('bevy-sync-sip.html'), {
      description: '',
      description_short: 'Short <b>text</b> &amp; more',
    });
    assert.equal(ready(await resolve(html, syncUrl)).description, 'Short text & more');
  });

  await t.test('never copies the Maps key, team bios or tokens into the result', async () => {
    const key = 'AIzaSyFAKE_KEY_FOR_TEST_0123456789abcdef';
    const noisy = fixture('bevy-sync-sip.html').replace(NEXT_DATA, (_, open, json, close) => {
      const data = JSON.parse(json);
      data.props.pageProps.eventSettings = { GOOGLE_BROWSER_API_KEY: key };
      data.props.pageProps.prerenderData = {
        people: [{ name: 'Private Person', email: 'private@example.org', bio: 'Secret bio' }],
      };
      return `${open}${JSON.stringify(data).replace(/<\//g, '<\\/')}${close}`;
    });
    const serialized = JSON.stringify(await resolve(noisy, syncUrl));
    assert.ok(!serialized.includes(key));
    assert.ok(!serialized.includes('GOOGLE_BROWSER_API_KEY'));
    assert.ok(!serialized.includes('Private Person'));
    assert.ok(!serialized.includes('private@example.org'));
    assert.ok(!serialized.includes('Secret bio'));
  });

  await t.test('keeps the committed fixtures free of keys and team data', () => {
    for (const name of [
      'bevy-sync-sip.html',
      'bevy-devfest-tba.html',
      'bevy-virtual-hidden.html',
    ]) {
      const html = fixture(name);
      assert.ok(!/AIza[0-9A-Za-z_-]{10,}/.test(html), name);
      assert.ok(!html.includes('GOOGLE_BROWSER_API_KEY'), name);
      assert.ok(!html.includes('prerenderData'), name);
      assert.ok(!html.includes('"people"'), name);
    }
  });

  await t.test('does not use the twitter local-time label', async () => {
    const html = fixture('bevy-sync-sip.html').replace(
      /(name="twitter:data2" value=")[^"]*/,
      '$1Jan 1, 2000, 1:00 AM (PST)',
    );
    assert.equal(ready(await resolve(html, syncUrl)).starts_at, '2026-06-20T13:00:00+08:00');
  });
});

test('Bevy fallbacks', async (t) => {
  await t.test('falls back to JSON-LD when the hydration blob is missing', async () => {
    const result = await resolve(withoutHydration(fixture('bevy-sync-sip.html')), syncUrl);
    const event = ready(result);
    assert.equal(result.sources[0].platform, 'bevy');
    assert.equal(event.title, 'GDG Davao Sync & Sip');
    assert.equal(event.starts_at, '2026-06-20T13:00:00+08:00');
    assert.equal(event.time_zone, undefined);
    assert.equal(event.organizer.name, 'Google Developer Groups');
    assert.equal(event.extensions, undefined);
    assert.equal(event.location.type, 'physical');
    assert.equal(event.location.physical?.name, 'Fika Cafe, Diamond Piazza');
  });

  await t.test('flags a truncated JSON-LD description', async () => {
    const html = withJsonLd(withoutHydration(fixture('bevy-sync-sip.html')), {
      description: `${'A long description. '.repeat(5).trim().slice(0, 117)}...`,
    });
    const result = await resolve(html, syncUrl);
    assert.ok(codes(result).includes('truncated_description'));
  });

  for (const [label, blob] of [
    ['malformed JSON', '{"props": {"pageProps": '],
    ['an oversized blob', `{"pad":"${'x'.repeat(MAX_HYDRATION_CHARS + 10)}"}`],
    ['a blob without eventData', '{"page":"/events/details/[eventslug]","props":{"pageProps":{}}}'],
    ['a non-object blob', '[1,2,3]'],
  ] as const) {
    await t.test(`falls back to JSON-LD for ${label}`, async () => {
      const html = fixture('bevy-sync-sip.html').replace(
        NEXT_DATA,
        `<script id="__NEXT_DATA__" type="application/json">${blob}</script>`,
      );
      const result = await resolve(html, syncUrl);
      const event = ready(result);
      assert.equal(result.sources[0].platform, 'bevy');
      assert.equal(event.title, 'GDG Davao Sync & Sip');
      assert.equal(event.organizer.name, 'Google Developer Groups');
      const code = result.issues.find((i) =>
        ['malformed_hydration_json', 'hydration_too_large', 'hydration_missing_event'].includes(
          i.code,
        ),
      );
      assert.ok(code, 'a hydration warning is reported');
      assert.equal(code.severity, 'warning');
    });
  }

  await t.test('declines a Bevy page with no usable event so website handles it', async () => {
    const html = withoutJsonLd(withoutHydration(fixture('bevy-sync-sip.html')));
    const result = await resolve(html, syncUrl);
    assert.notEqual(result.sources[0].platform, 'bevy');
    assert.equal(result.sources[0].platform, 'website');
  });

  await t.test('declines a page that is not Bevy and lets website handle it', async () => {
    const url = 'https://example.org/events/details/spring-fair';
    const html = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Spring Fair',
      startDate: '2026-12-01T10:00:00+08:00',
      location: { '@type': 'Place', name: 'Town Hall' },
      organizer: { '@type': 'Organization', name: 'Town' },
    })}</script></head><body>Hello</body></html>`;
    const result = await resolve(html, url);
    assert.equal(result.sources[0].platform, 'website');
    assert.equal(result.outcome, 'ready');
  });

  await t.test('detects a custom domain from the page, not the hostname', async () => {
    const url = 'https://events.example.org/events/details/my-meetup/';
    const result = await resolve(fixture('bevy-sync-sip.html'), url);
    assert.equal(result.sources[0].platform, 'bevy');
    assert.equal(result.outcome === 'ready' && result.event.url, url);
  });

  await t.test('does not accept a canonical claim on another host', async () => {
    const html = withEventData(fixture('bevy-sync-sip.html'), {
      url: 'https://evil.example.net/phish',
      static_url: 'https://evil.example.net/e/abc/',
    });
    const event = ready(await resolve(html, syncUrl));
    assert.equal(event.url, syncUrl);
    assert.equal(event.same_as, undefined);
  });

  await t.test('does not fetch any linked page', async () => {
    let fetched = 0;
    const resolver = createResolver({
      providers: createDefaultProviders(),
      now,
      fetchPage: async () => {
        fetched += 1;
        return { html: fixture('bevy-sync-sip.html'), finalUrl: syncUrl };
      },
    });
    await resolver.resolveUrl(syncUrl);
    assert.equal(fetched, 1);
  });
});

test('Bevy matching and helpers', async (t) => {
  const provider = createBevyProvider();

  await t.test('matches event detail paths on any host and ignores other paths', () => {
    const matched = provider.match(new URL(syncUrl));
    assert.deepEqual(matched, {
      kind: 'event',
      canonicalUrl: syncUrl,
      redirectPolicy: 'any-provider',
    });
    assert.ok(provider.match(new URL('https://events.example.org/events/details/x')));
    assert.equal(provider.match(new URL('https://gdg.community.dev/gdg-davao/')), null);
    assert.equal(provider.match(new URL('https://gdg.community.dev/events/details/')), null);
    assert.equal(provider.match(new URL('https://example.org/events/details/a/b')), null);
    assert.equal(isBevyEventPath('/events/details/some-slug'), true);
  });

  await t.test('sits after facebook and before ics, native and website', () => {
    const ids = createDefaultProviders().map((p) => p.id);
    assert.deepEqual(ids, ['luma', 'meetup', 'facebook', 'bevy', 'ics', 'native', 'website']);
  });

  await t.test('does not take Facebook or Luma URLs', async () => {
    const result = await resolve(
      fixture('bevy-sync-sip.html'),
      'https://www.facebook.com/events/123456789012345/',
    );
    assert.notEqual(result.sources[0].platform, 'bevy');
  });

  await t.test('detects Bevy pages by page name or asset host', () => {
    assert.equal(isBevyPage(fixture('bevy-sync-sip.html')), true);
    assert.equal(isBevyPage('<html><body>plain</body></html>'), false);
    assert.equal(isBevyPage('<link href="https://static.bevylabs.com/js/x/main.css">'), true);
  });

  await t.test('decodes entities without interpreting markup', () => {
    assert.equal(decodeEntities('A &amp; B'), 'A & B');
    assert.equal(decodeEntities('1 < 2 &amp; <b>'), '1 < 2 & <b>');
    assert.equal(htmlToText('<p>One</p><p>Two</p>'), 'One\n\nTwo');
  });
});
