import { describe, expect, it } from 'vitest';
import { assertNotServiceRole, serviceRoleReason } from '../src/index.js';
import { ctxOf, products, shopAdapter, shopDb, uuid } from './helpers.js';

// Fake JWTs built at run time (no token-looking literal in the repository).
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims: object) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.${b64({ sig: 'not-a-real-signature' })}`;
const SERVICE = jwt({ iss: 'supabase', role: 'service_role', ref: 'example' });
const ANON = jwt({ iss: 'supabase', role: 'anon', ref: 'example' });
const USER = jwt({ sub: 'user-1', role: 'authenticated' });
const SECRET = ['sb', 'secret', 'notarealkey0123456789'].join('_');
const PUBLISHABLE = ['sb', 'publishable', 'notarealkey0123456789'].join('_');

describe('service-role guard', () => {
  it('detects a service-role JWT or a secret key in the client key or its headers', () => {
    expect(serviceRoleReason({ supabaseKey: SERVICE })).toBe('a JWT with role "service_role"');
    expect(serviceRoleReason({ supabaseKey: SECRET })).toBe('a secret API key (sb_secret_…)');
    expect(serviceRoleReason({ supabaseKey: ANON, headers: { Authorization: `Bearer ${SERVICE}` } })).toMatch(/service_role/);
    expect(serviceRoleReason({ supabaseKey: ANON, rest: { headers: new Headers({ apikey: SECRET }) } })).toMatch(/secret/);
    expect(serviceRoleReason({ supabaseKey: jwt({ role: 'supabase_admin' }) })).toMatch(/supabase_admin/);
  });

  it('lets user clients through (anon or publishable key, user token, or an unreadable client)', () => {
    expect(serviceRoleReason({ supabaseKey: ANON })).toBeNull();
    expect(serviceRoleReason({ supabaseKey: PUBLISHABLE, headers: { Authorization: `Bearer ${USER}` } })).toBeNull();
    expect(serviceRoleReason({ supabaseKey: 'not.a.jwt' })).toBeNull();
    expect(serviceRoleReason({ from() {} })).toBeNull();
    expect(serviceRoleReason(null)).toBeNull();
    expect(() => assertNotServiceRole({ supabaseKey: ANON })).not.toThrow();
  });

  it('the adapter refuses a service-role client on every call, before any request', async () => {
    const db = shopDb([{ id: uuid(1), name: 'A', owner_id: 'user-1' }]);
    for (const key of [SERVICE, SECRET]) {
      const { adapter, errors } = shopAdapter(db, { client: () => db.client({ role: 'service_role' }, { key }) });
      const before = db.requests.length;
      for (const call of [
        () => adapter.query(products, { filters: [], sort: [], limit: 5 }, ctxOf()),
        () => adapter.get(products, uuid(1), ctxOf()),
        () => adapter.create(products, { name: 'B' }, ctxOf()),
        () => adapter.update(products, uuid(1), { name: 'C' }, ctxOf()),
        () => adapter.remove(products, uuid(1), ctxOf()),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: 'internal', details: { reason: 'service_role_client' } });
      }
      expect(db.requests.length).toBe(before);
      expect(errors).toHaveLength(5);
      const message = String((errors[0]!.error as Error).message);
      expect(message).toMatch(/bypasses row-level security/);
      expect(message).not.toContain(key);
    }
    expect(db.rows('products').map((r) => r.name)).toEqual(['A']);
  });

  it('a real supabase-js client built with a service-role key is refused (no network)', async () => {
    const { createClient } = await import('@supabase/supabase-js');
    const client = createClient('https://example.invalid', SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });
    expect(serviceRoleReason(client)).toBe('a JWT with role "service_role"');
    const userClient = createClient('https://example.invalid', ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    expect(serviceRoleReason(userClient)).toBeNull();
    const secret = createClient('https://example.invalid', SECRET, { auth: { persistSession: false, autoRefreshToken: false } });
    expect(serviceRoleReason(secret)).toMatch(/secret/);
  });
});
