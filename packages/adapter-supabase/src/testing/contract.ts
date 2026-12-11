/**
 * The core's record adapter contract, set up on the in-memory fake: the
 * fixture's tables, its access rule as row-level security policies in the
 * fake store, and the adapter mapped onto them (with a scope column and a
 * renamed column, to exercise both). Use it as a template for running the
 * contract against a real Supabase project (see test/integration.test.ts).
 */
import type { Ctx, Principal } from '@mosto-cms/core';
import type { RecordContractFixture, RecordContractSubject } from '@mosto-cms/core/testing';
import { createSupabaseRecordAdapter, type SupabaseRecordAdapterOptions } from '../adapter.js';
import type { SupabaseCollectionMapping } from '../mapping.js';
import { createFakeSupabase, type FakeAuth, type FakePolicy, type FakeRow, type FakeSupabase } from './fake-supabase.js';

/** The scope every contract row lives in (a second scope holds a row nobody should see). */
export const CONTRACT_SCOPE = 'shop-1';

/** The adapter mapping of the contract fixture (generic fake shop data). */
export function contractMappings(
  options: { items?: string; people?: string; scope?: (ctx: Ctx) => string } = {},
): Record<string, SupabaseCollectionMapping> {
  const scope = options.scope ?? (() => CONTRACT_SCOPE);
  return {
    items: {
      table: options.items ?? 'items',
      id: 'id',
      revision: 'updated_at',
      scope: (ctx) => ({ shop_id: scope(ctx) }),
      columns: { releasedOn: 'released_on' },
    },
    people: { table: options.people ?? 'people', scope: (ctx) => ({ shop_id: scope(ctx) }) },
  };
}

const authOf = (p: Principal): FakeAuth => ({ role: 'authenticated', sub: p.id, app_roles: [...p.roles] });

const mayWrite: FakePolicy = (row, auth) => {
  const roles = (auth.app_roles as string[] | undefined) ?? [];
  return roles.includes('editor') || (roles.includes('contributor') && row.owner === auth.sub);
};

/** The fixture as fake tables, its access rule as row-level security. */
export function contractDatabase(fixture: RecordContractFixture): FakeSupabase {
  const itemRows: FakeRow[] = fixture.rows.map((r) => {
    const { releasedOn, ...rest } = r.values as Record<string, unknown>;
    return { id: r.id, shop_id: CONTRACT_SCOPE, ...rest, released_on: releasedOn ?? null };
  });
  // A row of another shop with a title every search would match: the scope must hide it.
  itemRows.push({ id: 'other-shop-1', shop_id: 'shop-2', title: 'Anvil of another shop', category: 'tools', price: 1, owner: 'contributor-1', published: true, notes: 'board soup' });
  return createFakeSupabase({
    tables: {
      items: {
        columns: {
          id: { type: 'text' },
          shop_id: { type: 'text', notNull: true },
          title: { type: 'text', notNull: true },
          category: { type: 'text', notNull: true },
          price: { type: 'numeric' },
          stock: { type: 'int' },
          featured: { type: 'bool' },
          released_on: { type: 'date' },
          owner: { type: 'text' },
          published: { type: 'bool' },
          notes: { type: 'text' },
          updated_at: { type: 'timestamptz', notNull: true },
        },
        touch: 'updated_at',
        rls: { select: (_row, auth) => auth.role === 'authenticated', insert: mayWrite, update: mayWrite, delete: mayWrite },
        rows: itemRows,
      },
      people: {
        columns: {
          id: { type: 'text' },
          shop_id: { type: 'text', notNull: true },
          name: { type: 'text', notNull: true },
          updated_at: { type: 'timestamptz', notNull: true },
        },
        touch: 'updated_at',
        rls: { select: (_row, auth) => auth.role === 'authenticated' },
        rows: fixture.people.map((p) => ({ id: p.id, shop_id: CONTRACT_SCOPE, ...(p.values as Record<string, unknown>) })),
      },
    },
  });
}

/**
 * A `runRecordAdapterContract` setup: the adapter on the fake, each principal
 * calling with its own fake client (as the host's user client would).
 */
export function fakeContractSetup(extra: Partial<Omit<SupabaseRecordAdapterOptions, 'schema' | 'client'>> = {}) {
  return (fixture: RecordContractFixture): RecordContractSubject & { db: FakeSupabase } => {
    const db = contractDatabase(fixture);
    const adapter = createSupabaseRecordAdapter({
      schema: fixture.schema,
      collections: contractMappings(),
      client: (ctx) => db.client(authOf(ctx.principal)),
      onError: () => {},
      ...extra,
    });
    return { adapter, db };
  };
}
