/**
 * `createAdminPage` with a host-auth hook: the host user opens the admin
 * with no sign-in form; without one the page renders as before.
 */
import { Suspense, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({ cookie: '' }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'site.example', 'x-forwarded-proto': 'https', cookie: jar.cookie }),
  cookies: async () => ({
    get: (name: string) => {
      const hit = jar.cookie.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
      return hit ? { name, value: hit.slice(name.length + 1) } : undefined;
    },
  }),
}));

import { createAdminPage } from '../src/admin.js';
import type { HostPrincipal, MostoCmsOptions } from '../src/index.js';
import { setup } from './fixtures.js';

type AdminProps = { editor: unknown; hostSignIn?: unknown; editorLogin?: boolean; layout?: string; collection?: string };

/** Render the page down to the <MostoAdmin> element and return its props. */
async function adminProps(overrides: Partial<MostoCmsOptions>, adminOverrides: Parameters<typeof createAdminPage>[1] = {}): Promise<AdminProps> {
  const { site } = await setup(overrides);
  const page = createAdminPage(site, adminOverrides)({ searchParams: Promise.resolve({}) }) as ReactElement<{ children: ReactElement }>;
  expect(page.type).toBe(Suspense);
  const inner = page.props.children as ReactElement<Record<string, unknown>>;
  const out = (await (inner.type as (p: unknown) => Promise<ReactElement<AdminProps>>)(inner.props)) as ReactElement<AdminProps>;
  return out.props;
}

describe('createAdminPage with a host-auth hook', () => {
  it('passes the host user as the editor, marked as coming from the host', async () => {
    const seen: Request[] = [];
    jar.cookie = 'host-session=abc';
    const props = await adminProps({
      auth: {
        resolvePrincipal: (req) => {
          seen.push(req);
          return { email: 'maria@example.com', name: 'Maria' } satisfies HostPrincipal;
        },
        signInUrl: '/sign-in',
      },
    });
    expect(props.editor).toEqual({ email: 'maria@example.com', name: 'Maria', via: 'host' });
    expect(props.hostSignIn).toEqual({ url: '/sign-in' });
    expect(seen[0]?.url).toBe('https://site.example/admin');
    expect(seen[0]?.headers.get('cookie')).toBe('host-session=abc');
  });

  it('shows the CMS sign-in (editor null) when the hook returns null', async () => {
    jar.cookie = '';
    const props = await adminProps({ auth: { resolvePrincipal: () => null } });
    expect(props.editor).toBeNull();
    expect(props.editorLogin).toBeUndefined();
  });

  it('tells the admin to hide the editor form with editorLogin: false', async () => {
    jar.cookie = '';
    const props = await adminProps({ auth: { resolvePrincipal: () => null, editorLogin: false, signInUrl: '/sign-in', signInLabel: 'Panel' } });
    expect(props.editor).toBeNull();
    expect(props.editorLogin).toBe(false);
    expect(props.hostSignIn).toEqual({ url: '/sign-in', label: 'Panel' });
  });

  it('renders as before for a site without the hook', async () => {
    jar.cookie = '';
    const props = await adminProps({});
    expect(props.editor).toBeNull();
    expect(props.hostSignIn).toBeUndefined();
    expect(props.layout).toBeUndefined();
  });

  it('mounts embedded in a host page, opened on a collection, with the host user', async () => {
    jar.cookie = 'host-session=abc';
    const props = await adminProps(
      { auth: { resolvePrincipal: () => ({ email: 'maria@example.com', name: 'Maria' }) } },
      { layout: 'embedded', collection: 'products' },
    );
    expect(props).toMatchObject({ editor: { email: 'maria@example.com', via: 'host' }, layout: 'embedded', collection: 'products' });
  });
});
