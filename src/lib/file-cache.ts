/** One year. Public objects are written once under a new id (see processImageUpload). */
export const PUBLIC_FILE_MAX_AGE = 31_536_000;

/**
 * Browser and shared caches. `s-maxage` is what Vercel's CDN requires;
 * `max-age` alone only caches in the browser, so every crawler hit would
 * re-read Postgres and bill Fast Origin Transfer. No stale-while-revalidate:
 * that would re-fetch bytes that never change.
 */
export const PUBLIC_FILE_CACHE = `public, max-age=${PUBLIC_FILE_MAX_AGE}, s-maxage=${PUBLIC_FILE_MAX_AGE}, immutable`;

const CDN_PUBLIC = `public, s-maxage=${PUBLIC_FILE_MAX_AGE}, immutable`;
const PRIVATE_CACHE = 'private, no-store';

export function fileResponseHeaders(contentType: string, isPrivate: boolean): Record<string, string> {
  if (isPrivate) {
    return {
      'Content-Type': contentType,
      'Cache-Control': PRIVATE_CACHE,
      'CDN-Cache-Control': PRIVATE_CACHE,
      'Vercel-CDN-Cache-Control': PRIVATE_CACHE,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    };
  }
  return {
    'Content-Type': contentType,
    'Cache-Control': PUBLIC_FILE_CACHE,
    'CDN-Cache-Control': CDN_PUBLIC,
    'Vercel-CDN-Cache-Control': CDN_PUBLIC,
    'X-Content-Type-Options': 'nosniff',
  };
}
