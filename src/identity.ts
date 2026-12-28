import { createHash } from 'node:crypto';
import type { Platform } from './discover/types.js';

export const SERVICE_NAME = 'lintas';
export const SERVICE_DISPLAY_NAME = 'Lintas';
export const SERVICE_VERSION = '0.1.0';
export const SERVICE_AUTHOR = SERVICE_NAME;
export const SERVICE_CONVERTED_BY = `${SERVICE_NAME}/${SERVICE_VERSION}`;
export const SERVICE_CONVERSION_NOTE = `Unofficial conversion of public upstream event data by ${SERVICE_DISPLAY_NAME}; confirm current details on the upstream event page.`;
export const OPML_FILENAME = `${SERVICE_NAME}-feeds.opml`;
export const OPML_TITLE = `${SERVICE_DISPLAY_NAME} feeds`;
export const DEFAULT_SQLITE_PATH = `./data/${SERVICE_NAME}.sqlite`;
export const ICS_URN_PREFIX = `urn:${SERVICE_NAME}:ics:`;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function feedIdFor(platform: Platform, sourceId: string): string {
  return `urn:${SERVICE_NAME}:feed:${platform}:${sourceId}`;
}

export function icsEventId(sourceUrl: string, uid: string): string {
  return `${ICS_URN_PREFIX}${sha256Hex(`${sourceUrl}\0${uid}`).slice(0, 32)}`;
}

export function meetupEventId(id: string): string {
  return `urn:${SERVICE_NAME}:meetup:event:${id}`;
}
