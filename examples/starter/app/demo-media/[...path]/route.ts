// Serves photos uploaded to the demo record store (MOSTO_CMS_DEMO_RECORDS=1),
// which keeps them in memory. A real site serves them from its own storage
// (for example a public Supabase Storage bucket), never through this route.
import { demoRecords } from '../../../lib/demo-records';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  if (process.env.MOSTO_CMS_DEMO_RECORDS !== '1') return new Response('Not found', { status: 404 });
  const { path } = await ctx.params;
  const file = demoRecords().object(path.map(decodeURIComponent).join('/'));
  if (!file) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(file.bytes), {
    headers: { 'content-type': file.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}
