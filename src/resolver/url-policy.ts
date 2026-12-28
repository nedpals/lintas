import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export class UrlPolicyError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UrlPolicyError';
  }
}

export function isPublicIp(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return (
      parsed.range() === 'unicast' &&
      (parsed.kind() !== 'ipv6' || parsed.match(ipaddr.parseCIDR('2000::/3')))
    );
  } catch {
    return false;
  }
}

/** Check URL syntax and literal destinations. The transport also checks DNS. */
export function publicHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UrlPolicyError('ERR_INVALID_URL', 'Expected an absolute HTTPS URL.');
  }
  if (url.protocol !== 'https:') {
    throw new UrlPolicyError('ERR_DISALLOWED_PROTOCOL', 'Only HTTPS URLs are supported.');
  }
  if (url.username || url.password || /^https:\/\/[^/?#]*@/i.test(value)) {
    throw new UrlPolicyError('ERR_DISALLOWED_CREDENTIALS', 'URL credentials are not allowed.');
  }
  if (url.port && url.port !== '443') {
    throw new UrlPolicyError('ERR_DISALLOWED_PORT', 'Only the default HTTPS port is supported.');
  }
  const host = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    host === 'localhost' ||
    /\.(?:localhost|local|internal|lan|onion|test|invalid)$/.test(host) ||
    (isIP(host) !== 0 && !isPublicIp(host))
  ) {
    throw new UrlPolicyError('ERR_BLOCKED', 'Private or reserved destinations are not allowed.');
  }
  url.hash = '';
  return url;
}
