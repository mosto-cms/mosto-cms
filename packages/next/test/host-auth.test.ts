/**
 * Host-auth hook: a site that trusts its own app's login. Order of a
 * protocol call: connector key, then the host's principal, then the CMS
 * editor cookie. A hook that returns null leaves everything as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRouteHandlers, type HostPrincipal } from '../src/index.js';
import { bearer, call, setup, SITE } from './fixtures.js';

async function run(h: ReturnType<typeof createRouteHandlers>, req: Request, route: string[] = []) {
  const res = await h.POST(req, { params: Promise.resolve({ route }) });
  return { status: res.status, body: await res.json(), res };
}

const change = (path: string, value: string) => ({ collection: 'home', id: 'home', path, value });
const manager: HostPrincipal = { id: 'u-1', email: 'maria@example.com', name: 'Maria', roles: ['manager'] };

async function signIn(h: ReturnType<typeof createRouteHandlers>) {
  const login = await h.POST(call({ email: 'anna@example.com', password: 'correct horse battery' }, {}, '/api/mosto-cms/login'), {
    params: Promise.resolve({ route: ['login'] }),
  });
  return { status: login.status, cookie: (login.headers.get('set-cookie') ?? '').split(';')[0] as string };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('host-auth hook', () => {
  it('lets the host user in with no CMS sign-in, and authors commits as them', async () => {
    const resolvePrincipal = vi.fn(async () => manager);
    const { site, adapter, revalidations } = await setup({ auth: { resolvePrincipal } });
    const h = createRouteHandlers(site);

    const d = await run(h, call({ op: 'describe' }, { origin: SITE }));
    expect(d.status).toBe(200);
    expect(d.body.result.access).toEqual({ write: true, collections: 'all', actor: 'human' });
    expect(resolvePrincipal).toHaveBeenCalledWith(expect.any(Request));

    const p = await run(h, call({ op: 'publish', input: { changes: [change('en.title', 'Welcome')] } }));
    expect(p.body.result.published).toBe(true);
    const history = await adapter.history!({ paths: ['content/home.json'], limit: 1 });
    expect(history[0]?.author).toMatchObject({ name: 'Maria', email: 'maria@example.com' });
    expect(revalidations.map((r) => r.op)).toEqual(['publish']);
  });

  it('applies the access the host gives: read-only, some collections', async () => {
    const { site } = await setup({
      auth: { resolvePrincipal: () => ({ email: 'viewer@example.com', access: { write: false, collections: ['products'] } }) },
    });
    const h = createRouteHandlers(site);
    const d = await run(h, call({ op: 'describe' }));
    expect(d.body.result.access).toEqual({ write: false, collections: ['products'], actor: 'human' });
    const p = await run(h, call({ op: 'publish', input: { changes: [change('en.title', 'Nope')] } }));
    expect(p.status).toBe(403);
  });

  it('uses the email as the author name when the host gives none', async () => {
    const { site, adapter } = await setup({ auth: { resolvePrincipal: () => ({ email: ' sam@example.com ' }) } });
    const h = createRouteHandlers(site);
    await run(h, call({ op: 'publish', input: { changes: [change('en.title', 'Hi Sam')] } }));
    const history = await adapter.history!({ paths: ['content/home.json'], limit: 1 });
    expect(history[0]?.author).toMatchObject({ name: 'sam@example.com', email: 'sam@example.com' });
  });

  it('checks the connector key first and never asks the host when a key is sent', async () => {
    const resolvePrincipal = vi.fn(() => manager);
    const { site, key } = await setup({ auth: { resolvePrincipal } });
    const h = createRouteHandlers(site);
    const k = key({ write: false });
    const d = await run(h, call({ op: 'describe' }, bearer(k.key)));
    expect(d.body.result.access.write).toBe(false);
    const bad = await run(h, call({ op: 'describe' }, bearer('mck1.e30.AAAA')));
    expect(bad.status).toBe(401);
    expect(resolvePrincipal).not.toHaveBeenCalled();
  });

  it('falls back to exactly today’s behaviour when the hook returns null', async () => {
    const { site } = await setup({ auth: { resolvePrincipal: () => null } });
    const h = createRouteHandlers(site);
    expect((await run(h, call({ op: 'describe' }))).status).toBe(401);
    const { status, cookie } = await signIn(h);
    expect(status).toBe(200);
    const d = await run(h, call({ op: 'describe' }, { cookie }));
    expect(d.status).toBe(200);
    const session = await h.GET(new Request(`${SITE}/api/mosto-cms/session`, { headers: { cookie } }), { params: Promise.resolve({ route: ['session'] }) });
    expect((await session.json()).result.editor).toEqual({ email: 'anna@example.com', name: 'Anna' });
  });

  it('treats a failing hook or a principal without email as signed out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const throwing = await setup({
      auth: {
        resolvePrincipal: () => {
          throw new Error('auth backend down');
        },
      },
    });
    expect((await run(createRouteHandlers(throwing.site), call({ op: 'describe' }))).status).toBe(401);
    const empty = await setup({ auth: { resolvePrincipal: () => ({ email: '' }) } });
    expect((await run(createRouteHandlers(empty.site), call({ op: 'describe' }))).status).toBe(401);
  });

  it('protects host-session calls against cross-site requests like editor sessions', async () => {
    const { site } = await setup({ auth: { resolvePrincipal: () => manager } });
    const h = createRouteHandlers(site);
    const cross = await run(h, call({ op: 'describe' }, { origin: 'https://evil.example' }));
    expect(cross.status).toBe(403);
    const form = await run(h, call('{"op":"describe"}', { 'content-type': 'text/plain' }));
    expect(form.status).toBe(400);
  });

  it('prefers the host user over a CMS editor cookie', async () => {
    let signedIn = false;
    const { site, adapter } = await setup({ auth: { resolvePrincipal: () => (signedIn ? manager : null) } });
    const h = createRouteHandlers(site);
    const { cookie } = await signIn(h);
    signedIn = true;
    await run(h, call({ op: 'publish', input: { changes: [change('en.title', 'Both')] } }, { cookie }));
    const history = await adapter.history!({ paths: ['content/home.json'], limit: 1 });
    expect(history[0]?.author).toMatchObject({ email: 'maria@example.com' });
  });

  it('reports the host user on /session and announces host sessions in discovery', async () => {
    const { site } = await setup({ auth: { resolvePrincipal: () => manager } });
    const h = createRouteHandlers(site);
    const s = await h.GET(new Request(`${SITE}/api/mosto-cms/session`), { params: Promise.resolve({ route: ['session'] }) });
    expect((await s.json()).result.editor).toEqual({ email: 'maria@example.com', name: 'Maria', via: 'host' });
    const disc = await h.GET(new Request(`${SITE}/api/mosto-cms`), { params: Promise.resolve({}) });
    expect((await disc.json()).result.auth).toEqual(['connector-key', 'host-session', 'editor-session']);
  });

  it('with editorLogin: false, refuses the CMS sign-in and ignores editor cookies', async () => {
    let host: HostPrincipal | null = null;
    const withLogin = await setup();
    const { cookie } = await signIn(createRouteHandlers(withLogin.site));
    const { site } = await setup({ auth: { resolvePrincipal: () => host, editorLogin: false, signInUrl: '/sign-in' } });
    const h = createRouteHandlers(site);
    expect((await signIn(h)).status).toBe(403);
    expect((await run(h, call({ op: 'describe' }, { cookie }))).status).toBe(401);
    host = manager;
    expect((await run(h, call({ op: 'describe' }))).status).toBe(200);
    const disc = await h.GET(new Request(`${SITE}/api/mosto-cms`), { params: Promise.resolve({}) });
    expect((await disc.json()).result.auth).toEqual(['connector-key', 'host-session']);
  });

  it('changes nothing for a site without the hook', async () => {
    const { site } = await setup();
    const h = createRouteHandlers(site);
    expect(site.hasHostAuth).toBe(false);
    expect(await site.resolveHostPrincipal(call({}))).toBeNull();
    const disc = await h.GET(new Request(`${SITE}/api/mosto-cms`), { params: Promise.resolve({}) });
    expect((await disc.json()).result.auth).toEqual(['connector-key', 'editor-session']);
  });
});
