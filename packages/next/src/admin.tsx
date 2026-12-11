/**
 * The `/admin` mount: the Mosto CMS editing interface (`@mosto-cms/admin`),
 * rendered on the site itself.
 *
 *   // app/admin/[[...admin]]/page.tsx
 *   import { createAdminPage, adminMetadata } from '@mosto-cms/next/admin';
 *   import { cms } from '@/mosto-cms.config';
 *   export const metadata = adminMetadata;
 *   export default createAdminPage(cms);
 *
 * No route segment config is needed: the page wraps its own runtime work
 * (the session cookie) in a Suspense boundary, so it builds unchanged on
 * Next.js 15 and on Next.js 16 with `cacheComponents: true`, where
 * `export const dynamic` would be a build error.
 *
 * The server reads the session and passes only the signed-in editor (or
 * nobody) to the client; the schema and content are fetched by the interface
 * through `/api/mosto-cms`, after sign-in. With `auth.resolvePrincipal` the
 * person signed in to the host app comes first: the admin opens with no
 * sign-in form and no sign-out (the host owns the session).
 */
import { cookies, headers } from 'next/headers';
import { Suspense } from 'react';
import type { ReactElement } from 'react';

import { MostoAdmin } from '@mosto-cms/admin';
import { SESSION_COOKIE_DEV, SESSION_COOKIE_SECURE, type Session } from '@mosto-cms/auth';

import type { AdminOptions, HostCaller, MostoCmsSite } from './site.js';

export const adminMetadata = {
  title: 'Mosto CMS',
  robots: { index: false, follow: false },
  referrer: 'same-origin',
};

type PageProps = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

function siteName(site: MostoCmsSite): string {
  try {
    return site.getSchema().site?.name ?? '';
  } catch {
    return '';
  }
}

/** The static shell shown while the session cookie is read (and prerendered under cacheComponents). */
function AdminLoading({ embedded }: { embedded: boolean }): ReactElement {
  return <div style={{ minHeight: embedded ? 480 : '100vh', height: embedded ? '100%' : undefined, background: '#f2ece0' }} aria-busy />;
}

/** A Request carrying this page's headers (cookies included), for the host's resolvePrincipal. */
async function currentRequest(adminPath: string): Promise<Request> {
  const h = await headers();
  const host = h.get('x-forwarded-host') ?? h.get('host') ?? 'localhost';
  const proto = (h.get('x-forwarded-proto') ?? (host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https')).split(',')[0]?.trim() || 'https';
  return new Request(`${proto}://${host}${adminPath}`, { headers: new Headers(h) });
}

export function createAdminPage(site: MostoCmsSite, overrides: AdminOptions = {}) {
  const options: AdminOptions = { ...site.admin, ...overrides };

  async function MostoCmsAdminSession(props: PageProps): Promise<ReactElement> {
    const params = (props.searchParams ? await props.searchParams : {}) ?? {};
    const host: HostCaller | null = site.hasHostAuth ? await site.resolveHostPrincipal(await currentRequest(site.adminPath)) : null;
    const store = await cookies();
    const token = store.get(SESSION_COOKIE_SECURE)?.value ?? store.get(SESSION_COOKIE_DEV)?.value ?? null;

    let session: Session | null = null;
    try {
      if (!host && site.editorLoginEnabled) session = site.editorAuth().getSessionFromToken(token);
    } catch (err) {
      // Missing or short MOSTO_CMS_SECRET: a message for the developer, no form.
      const message = err instanceof Error ? err.message : String(err);
      return (
        <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#f2ece0', color: '#1a1714', font: '15px/1.55 system-ui, sans-serif', padding: 24 }}>
          <div style={{ maxWidth: 480, background: '#faf7f1', border: '1px solid #e3dbcc', borderRadius: 12, padding: 32 }}>
            <h1 style={{ fontFamily: 'Georgia, serif', fontWeight: 500, fontSize: 26, margin: '0 0 8px' }}>Mosto CMS is not configured yet</h1>
            <p style={{ margin: 0, color: '#665e53' }}>{message}</p>
          </div>
        </main>
      );
    }

    const error = typeof params.error === 'string' && (params.error === 'invalid' || params.error === 'locked') ? params.error : null;
    return (
      <MostoAdmin
        apiPath={site.apiPath}
        adminPath={site.adminPath}
        siteName={siteName(site)}
        editor={host ? { email: host.email, name: host.name, via: 'host' } : session ? { email: session.email, name: session.name } : null}
        loginError={error}
        {...(site.hostSignIn ? { hostSignIn: site.hostSignIn } : {})}
        {...(site.editorLoginEnabled ? {} : { editorLogin: false })}
        {...(options.pages ? { pages: options.pages } : {})}
        {...(options.poweredBy === false ? { poweredBy: false } : {})}
        {...(options.language ? { language: options.language } : {})}
        {...(options.layout === 'embedded' ? { layout: 'embedded' as const } : {})}
        {...(options.collection ? { collection: options.collection } : {})}
      />
    );
  }

  // The page itself is synchronous and static: cookies (runtime data) are read
  // inside the Suspense boundary, as Cache Components requires.
  return function MostoCmsAdminPage(props: PageProps): ReactElement {
    return (
      <Suspense fallback={<AdminLoading embedded={options.layout === 'embedded'} />}>
        <MostoCmsAdminSession {...props} />
      </Suspense>
    );
  };
}
