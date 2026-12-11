/**
 * DEMO ONLY: two pretend people for the record demo, picked with a cookie, so
 * the starter can show per-row rights and bulk changes without a real app
 * session. Turned on with MOSTO_CMS_DEMO_ROLES=1 (next to
 * MOSTO_CMS_DEMO_RECORDS=1); the e2e tests use it.
 *
 * NEVER copy this into a real site: anyone can set a cookie. A real
 * `auth.resolvePrincipal` reads the host app's own signed session (see
 * docs/auth.md) and decides the roles from the app's own data.
 */
import type { HostPrincipal } from '@mosto-cms/next';

export const DEMO_ROLE_COOKIE = 'mosto-demo-role';
export const DEMO_CONTRIBUTOR_ID = 'demo-contributor';

const PEOPLE: Record<string, HostPrincipal> = {
  manager: { id: 'demo-manager', email: 'manager@example.test', name: 'Demo manager', roles: ['manager'] },
  contributor: { id: DEMO_CONTRIBUTOR_ID, email: 'contributor@example.test', name: 'Demo contributor', roles: ['contributor'] },
};

export function demoPrincipal(request: Request): HostPrincipal | null {
  const m = new RegExp(`(?:^|;\\s*)${DEMO_ROLE_COOKIE}=(manager|contributor)(?:;|$)`).exec(request.headers.get('cookie') ?? '');
  return m ? (PEOPLE[m[1] as string] ?? null) : null;
}
