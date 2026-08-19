export const appName = 'Wei Su';

/**
 * Absolute base for metadata URLs (OG images, canonical links).
 *
 * Preview deployments point at themselves so their social cards show the
 * images that deployment actually built, not production's.
 */
export const siteUrl =
  process.env.VERCEL_ENV === 'production'
    ? 'https://weisu.io'
    : process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : 'http://localhost:3000';

export const docsRoute = '/';
export const docsImageRoute = '/og/docs';
export const docsContentRoute = '/llms.mdx/docs';

/**
 * Paths served by route handlers rather than doc pages.
 *
 * Docs are mounted at the site root, so the proxy's catch-all pattern would
 * otherwise treat these as doc slugs during content negotiation.
 */
export const nonPageRoutes = [
  '/_next',
  '/api',
  '/llms.txt',
  '/llms-full.txt',
  docsContentRoute,
  docsImageRoute,
];

// used to build the "Edit on GitHub" link on each page
export const gitConfig = {
  user: 'weisuio',
  repo: 'weisuio',
  branch: 'main',
};
