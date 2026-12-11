/**
 * Integration test against a REAL Supabase project (PostgREST + Postgres row-level security).
 * Skipped unless every variable below is set. Nothing here holds a URL or a key.
 *
 *   1. In a test project or branch, run test/integration.sql (SQL editor) and create two users.
 *   2. Link them in mosto_cms_contract_members (see the end of the SQL file).
 *   3. MOSTO_CMS_IT_SUPABASE_URL=… MOSTO_CMS_IT_SUPABASE_ANON_KEY=… \
 *      MOSTO_CMS_IT_EDITOR_EMAIL=… MOSTO_CMS_IT_EDITOR_PASSWORD=… \
 *      MOSTO_CMS_IT_CONTRIBUTOR_EMAIL=… MOSTO_CMS_IT_CONTRIBUTOR_PASSWORD=… \
 *      pnpm vitest run packages/adapter-supabase/test/integration.test.ts
 *
 * Every adapter call uses the signed-in test user's own client (anon key + the user's session):
 * no service key anywhere. The reset between cases is a SECURITY DEFINER function of the SQL file.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Principal } from '@mosto-cms/core';
import { runRecordAdapterContract, type RecordContractFixture } from '@mosto-cms/core/testing';
import { createSupabaseRecordAdapter } from '../src/index.js';
import { CONTRACT_SCOPE, contractMappings } from '../src/testing/index.js';

const env = process.env;
const VARS = [
  'MOSTO_CMS_IT_SUPABASE_URL',
  'MOSTO_CMS_IT_SUPABASE_ANON_KEY',
  'MOSTO_CMS_IT_EDITOR_EMAIL',
  'MOSTO_CMS_IT_EDITOR_PASSWORD',
  'MOSTO_CMS_IT_CONTRIBUTOR_EMAIL',
  'MOSTO_CMS_IT_CONTRIBUTOR_PASSWORD',
] as const;
const enabled = VARS.every((v) => Boolean(env[v]));
const ITEMS = 'mosto_cms_contract_items';
const PEOPLE = 'mosto_cms_contract_people';

const clients: { editor?: SupabaseClient; contributor?: SupabaseClient } = {};

async function signIn(email: string, password: string): Promise<SupabaseClient> {
  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(env.MOSTO_CMS_IT_SUPABASE_URL as string, env.MOSTO_CMS_IT_SUPABASE_ANON_KEY as string, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`sign-in failed for a test user: ${error.message}`);
  return client;
}

const clientOf = (p: Principal): SupabaseClient => (p.roles.includes('editor') ? clients.editor : clients.contributor) as SupabaseClient;

async function reset(fx: RecordContractFixture): Promise<void> {
  const items: Array<Record<string, unknown>> = fx.rows.map((r) => {
    const { releasedOn, ...rest } = r.values as Record<string, unknown>;
    return { id: r.id, shop_id: CONTRACT_SCOPE, ...rest, released_on: releasedOn ?? null };
  });
  // A row of another shop that the scope must hide.
  items.push({ id: 'other-shop-1', shop_id: 'shop-2', title: 'Anvil of another shop', category: 'tools', owner: 'contributor-1', released_on: null });
  const people = fx.people.map((p) => ({ id: p.id, shop_id: CONTRACT_SCOPE, ...(p.values as Record<string, unknown>) }));
  const { error } = await (clients.editor as SupabaseClient).rpc('mosto_cms_contract_reset', { items, people });
  if (error) throw new Error(`reset failed: ${error.message}`);
}

describe.skipIf(!enabled)('adapter-supabase against a real Supabase project', () => {
  beforeAll(async () => {
    clients.editor = await signIn(env.MOSTO_CMS_IT_EDITOR_EMAIL as string, env.MOSTO_CMS_IT_EDITOR_PASSWORD as string);
    clients.contributor = await signIn(env.MOSTO_CMS_IT_CONTRIBUTOR_EMAIL as string, env.MOSTO_CMS_IT_CONTRIBUTOR_PASSWORD as string);
  });

  runRecordAdapterContract(
    async (fixture) => {
      await reset(fixture);
      const adapter = createSupabaseRecordAdapter({
        schema: fixture.schema,
        collections: contractMappings({ items: ITEMS, people: PEOPLE }),
        client: (ctx) => clientOf(ctx.principal),
      });
      return { adapter };
    },
    { describe, it, name: 'record adapter contract (real PostgREST + RLS)', timeout: 30_000 },
  );

  it('hostile search and filter values mean what was typed (real PostgREST grammar)', async () => {
    const { recordContractFixture } = await import('@mosto-cms/core/testing');
    const fixture = recordContractFixture();
    const hostile = ['a,b', 'x)y', 'say "hi"', 'back\\slash', '100%', 'a_b', 'x),id.not.is.null,title.ilike.('];
    fixture.rows = hostile.map((title, i) => ({ id: `h-${i}`, values: { title, category: 'tools', owner: 'editor-1', notes: `n${i}` } }));
    await reset(fixture);
    const adapter = createSupabaseRecordAdapter({ schema: fixture.schema, collections: contractMappings({ items: ITEMS, people: PEOPLE }), client: (ctx) => clientOf(ctx.principal) });
    const ctx = { principal: fixture.principals.editor };
    for (const text of hostile) {
      const res = await adapter.query(fixture.collection, { search: text, filters: [], sort: [{ field: 'title', dir: 'asc' }], limit: 50 }, ctx);
      expect(res.entries.map((e) => e.values.title)).toEqual([text]);
    }
    const inRes = await adapter.query(fixture.collection, { filters: [{ field: 'category', op: 'in', value: ['tools', 'a,"b'] }], sort: [{ field: 'title', dir: 'asc' }], limit: 50 }, ctx);
    expect(inRes.entries).toHaveLength(hostile.length);
  }, 60_000);
});
