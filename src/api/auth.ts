const encoder = new TextEncoder();

/** Compare without exiting early on the first differing byte or on a length mismatch. */
export function safeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer +(\S+)$/i.exec(header?.trim() ?? '');
  return match ? match[1] : null;
}

export function isAuthorized(header: string | undefined, apiKeys: readonly string[]): boolean {
  const token = bearerToken(header);
  if (token === null) return false;
  // Every key is checked so timing does not reveal which one matched.
  let matched = false;
  for (const key of apiKeys) {
    if (safeEqual(token, key)) matched = true;
  }
  return matched;
}
