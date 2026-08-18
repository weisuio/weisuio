import { NextRequest, NextResponse } from 'next/server';
import { isMarkdownPreferred, rewritePath } from 'fumadocs-core/negotiation';
import { docsContentRoute, docsRoute, nonPageRoutes } from '@/lib/shared';

// `docsRoute` is `/` since docs are mounted at the site root, but `path-to-regexp`
// patterns supply their own leading slash — keeping both would only ever match `/`.
const docsPattern = docsRoute === '/' ? '' : docsRoute;

const { rewrite: rewriteDocs } = rewritePath(
  `${docsPattern}{/*path}`,
  `${docsContentRoute}{/*path}/content.md`,
);
const { rewrite: rewriteSuffix } = rewritePath(
  `${docsPattern}{/*path}.md`,
  `${docsContentRoute}{/*path}/content.md`,
);

function isNonPageRoute(pathname: string) {
  return nonPageRoutes.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

export default function proxy(request: NextRequest) {
  if (isNonPageRoute(request.nextUrl.pathname)) return NextResponse.next();

  const result = rewriteSuffix(request.nextUrl.pathname);
  if (result) {
    return NextResponse.rewrite(new URL(result, request.nextUrl));
  }

  if (isMarkdownPreferred(request)) {
    const result = rewriteDocs(request.nextUrl.pathname);

    if (result) {
      return NextResponse.rewrite(new URL(result, request.nextUrl), {
        // this URL has two representations, selected by `Accept`
        headers: { Vary: 'Accept' },
      });
    }
  }

  return NextResponse.next();
}
