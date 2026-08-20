import { getPageImageUrl, source } from '@/lib/source';
import { notFound } from 'next/navigation';
import { ImageResponse } from 'next/og';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const bg = `data:image/jpeg;base64,${readFileSync(join(process.cwd(), 'assets/og-bg.jpg')).toString('base64')}`;

export const revalidate = false;

export async function GET(_req: Request, { params }: RouteContext<'/og/docs/[...slug]'>) {
  const { slug } = await params;
  const page = source.getPage(slug.slice(0, -1));
  if (!page) notFound();

  return new ImageResponse(
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        width: '100%',
        height: '100%',
        color: 'white',
        padding: '4rem',
        backgroundColor: '#0c0c0c',
      }}
    >
      <img
        src={bg}
        width={1200}
        height={630}
        style={{ position: 'absolute', top: 0, left: 0, objectFit: 'cover', opacity: 0.3 }}
      />
      <p style={{ fontWeight: 800, fontSize: '82px', margin: 0 }}>{page.data.title}</p>
      <p
        style={{
          fontSize: '40px',
          color: 'rgba(240,240,240,0.8)',
          margin: 0,
          marginTop: '16px',
        }}
      >
        {page.data.description}
      </p>
    </div>,
    {
      width: 1200,
      height: 630,
    },
  );
}

export function generateStaticParams() {
  return source.getPages().map((page) => ({
    lang: page.locale,
    slug: getPageImageUrl(page).segments,
  }));
}
