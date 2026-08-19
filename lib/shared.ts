export const appName = 'Wei Su';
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
