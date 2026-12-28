import * as cheerio from 'cheerio';
import { isRecord } from '../util.js';

export function readNextData(html: string): Record<string, unknown> | null {
  const $ = cheerio.load(html);
  const raw = $('script#__NEXT_DATA__').first().text();
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
