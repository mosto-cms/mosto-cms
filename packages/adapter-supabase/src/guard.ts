/**
 * The service-role guard.
 *
 * A record adapter must run every call as the signed-in person, so that the
 * database's row-level security decides. A client built with the service-role
 * key (or a secret `sb_secret_…` key) bypasses row-level security: the adapter
 * refuses it on every call, before any query, when it can tell from the
 * client. Detection is best effort (it reads the key the client was built
 * with and its static headers); the real rule is in the docs: never pass a
 * privileged client for a user-facing call.
 */
import { CmsError } from '@mosto-cms/core';
import { fromBase64Url } from './base64url.js';

/** JWT roles that bypass row-level security. */
const PRIVILEGED_ROLES = new Set(['service_role', 'supabase_admin', 'postgres']);

function headerValues(headers: unknown): string[] {
  if (headers == null || typeof headers !== 'object') return [];
  const out: string[] = [];
  if (typeof (headers as { forEach?: unknown }).forEach === 'function' && typeof (headers as { get?: unknown }).get === 'function') {
    (headers as Headers).forEach((value, name) => {
      if (name.toLowerCase() === 'apikey' || name.toLowerCase() === 'authorization') out.push(value);
    });
    return out;
  }
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if ((name.toLowerCase() === 'apikey' || name.toLowerCase() === 'authorization') && typeof value === 'string') out.push(value);
  }
  return out;
}

/** Why `key` grants a privileged role, or null. */
function privilegedKey(key: string): string | null {
  const k = key.replace(/^Bearer\s+/i, '').trim();
  if (k.startsWith('sb_secret_')) return 'a secret API key (sb_secret_…)';
  const parts = k.split('.');
  if (parts.length !== 3) return null;
  const payload = fromBase64Url(parts[1] as string);
  if (payload === null) return null;
  try {
    const claims = JSON.parse(payload) as { role?: unknown };
    if (typeof claims?.role === 'string' && PRIVILEGED_ROLES.has(claims.role)) return `a JWT with role "${claims.role}"`;
  } catch {
    return null;
  }
  return null;
}

/**
 * Why this client would bypass row-level security, or null when nothing
 * shows it does (a user's client, or a client the guard cannot read).
 */
export function serviceRoleReason(client: unknown): string | null {
  if (client == null || typeof client !== 'object') return null;
  const c = client as { supabaseKey?: unknown; headers?: unknown; rest?: { headers?: unknown } };
  const keys = [
    ...(typeof c.supabaseKey === 'string' ? [c.supabaseKey] : []),
    ...headerValues(c.headers),
    ...headerValues(c.rest?.headers),
  ];
  for (const key of keys) {
    const reason = privilegedKey(key);
    if (reason) return reason;
  }
  return null;
}

/** Throws when the client visibly carries a key that bypasses row-level security. */
export function assertNotServiceRole(client: unknown): void {
  const reason = serviceRoleReason(client);
  if (reason) {
    throw new CmsError(
      'internal',
      `@mosto-cms/adapter-supabase refused a Supabase client built with ${reason}: it bypasses row-level security. ` +
        `Pass the signed-in user's own client (see the adapter's README).`,
      { reason: 'service_role_client' },
    );
  }
}
