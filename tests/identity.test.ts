import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SQLITE_PATH,
  feedIdFor,
  ICS_URN_PREFIX,
  icsEventId,
  meetupEventId,
  OPML_FILENAME,
  SERVICE_AUTHOR,
  SERVICE_CONVERTED_BY,
  SERVICE_DISPLAY_NAME,
  SERVICE_NAME,
  SERVICE_VERSION,
} from '../src/identity.js';
import { ICS_UID_EXTENSION, RESOLVER_EXTENSION_NAMESPACE } from '../src/resolver/extensions.js';

const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf-8'),
) as { name: string; version: string; license: string };

test('identity constants stay in sync with package.json', () => {
  assert.equal(SERVICE_NAME, packageJson.name);
  assert.equal(SERVICE_VERSION, packageJson.version);
  assert.equal(packageJson.license, 'MIT');
  assert.equal(SERVICE_AUTHOR, SERVICE_NAME);
  assert.equal(SERVICE_CONVERTED_BY, `${SERVICE_NAME}/${SERVICE_VERSION}`);
  assert.equal(OPML_FILENAME, `${SERVICE_NAME}-feeds.opml`);
  assert.equal(DEFAULT_SQLITE_PATH, `./data/${SERVICE_NAME}.sqlite`);
  assert.equal(ICS_URN_PREFIX, `urn:${SERVICE_NAME}:ics:`);
  assert.equal(SERVICE_DISPLAY_NAME.toLowerCase(), SERVICE_NAME);
});

test('resolver extension namespace uses reverse-domain Lintas namespace', () => {
  assert.equal(RESOLVER_EXTENSION_NAMESPACE, 'xyz.nedpals.lintas');
  assert.equal(ICS_UID_EXTENSION, 'xyz.nedpals.lintas:ics-uid-v1');
});

test('URN helpers produce deterministic, namespaced identifiers', () => {
  assert.equal(feedIdFor('luma', 'citytech-1a2b3c4d'), 'urn:lintas:feed:luma:citytech-1a2b3c4d');
  assert.equal(meetupEventId('317386955'), 'urn:lintas:meetup:event:317386955');
  assert.equal(meetupEventId('qtrjzsydcqb'), 'urn:lintas:meetup:event:qtrjzsydcqb');

  const sourceA = 'https://example.org/a.ics';
  const sourceB = 'https://example.org/b.ics';
  const first = icsEventId(sourceA, 'evt-1@example.org');
  const second = icsEventId(sourceA, 'evt-1@example.org');
  const otherUid = icsEventId(sourceA, 'evt-2@example.org');
  const otherSource = icsEventId(sourceB, 'evt-1@example.org');

  assert.equal(first, second);
  assert.match(first, /^urn:lintas:ics:[0-9a-f]{32}$/);
  assert.notEqual(first, otherUid);
  assert.notEqual(first, otherSource);
});
