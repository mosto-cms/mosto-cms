/**
 * The core's record adapter contract, set up on the in-memory fake: the
 * fixture's tables, its access rule as row-level security policies in the
 * fake store, and the adapter mapped onto them (with a scope column and a
 * renamed column, to exercise both). Use it as a template for running the
 * contract against a real Supabase project (see test/integration.test.ts).
 */
import type { Ctx, Principal, RecordRights } from '@mosto-cms/core';
import type { MediaContractFixture, MediaContractSubject, RecordContractFixture, RecordContractSubject } from '@mosto-cms/core/testing';
import { createSupabaseRecordAdapter, type SupabaseRecordAdapterOptions } from '../adapter.js';
import type { RightsRow, SupabaseCollectionMapping } from '../mapping.js';
import { createFakeSupabase, type FakeAuth, type FakeFunction, type FakePolicy, type FakeRow, type FakeSupabase } from './fake-supabase.js';

/** The scope every contract row lives in (a second scope holds a row nobody should see). */
export const CONTRACT_SCOPE = 'shop-1';

/** The fixture's access rule as a rights rule on a row (editors: all rows; contributors: their own). */
export function contractRightsRule(row: RightsRow, ctx: Ctx): RecordRights {
  const mine = ctx.principal.roles.includes('editor') || (ctx.principal.roles.includes('contributor') && row.values.owner === ctx.principal.id);
  return { update: mine, remove: mine };
}

/** Name of the fake database function that answers the rights probe of the contract. */
export const CONTRACT_RIGHTS_FUNCTION = 'items_editable';

/**
 * The adapter mapping of the contract fixture (generic fake shop data).
 * `rights`: `rule` (default, a rule on the row: works on any database),
 * `probe` (the database function `items_editable(ids)`, see `contractDatabase`), or `none`.
 */
export function contractMappings(
  options: { items?: string; people?: string; scope?: (ctx: Ctx) => string; rights?: 'rule' | 'probe' | 'none' } = {},
): Record<string, SupabaseCollectionMapping> {
  const scope = options.scope ?? (() => CONTRACT_SCOPE);
  const rights = options.rights ?? 'rule';
  return {
    items: {
      table: options.items ?? 'items',
      id: 'id',
      revision: 'updated_at',
      scope: (ctx) => ({ shop_id: scope(ctx) }),
      columns: { releasedOn: 'released_on' },
      ...(rights === 'rule' ? { rights: contractRightsRule } : rights === 'probe' ? { rights: { rpc: CONTRACT_RIGHTS_FUNCTION } } : {}),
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
export function contractDatabase(fixture: RecordContractFixture, extra: { functions?: Record<string, FakeFunction> } = {}): FakeSupabase {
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
    functions: {
      // The probe a host would write in SQL: the ids, among those asked, the caller may change.
      [CONTRACT_RIGHTS_FUNCTION]: (args, auth, db) => {
        const ids = Array.isArray(args.ids) ? (args.ids as unknown[]).map(String) : [];
        return db.rows('items').filter((r) => r.shop_id === CONTRACT_SCOPE && ids.includes(String(r.id)) && mayWrite(r, auth, db)).map((r) => r.id);
      },
      ...extra.functions,
    },
  });
}

/**
 * A `runRecordAdapterContract` setup: the adapter on the fake, each principal
 * calling with its own fake client (as the host's user client would).
 */
export function fakeContractSetup(extra: Partial<Omit<SupabaseRecordAdapterOptions, 'schema' | 'client'>> & { rights?: 'rule' | 'probe' | 'none' } = {}) {
  const { rights, ...options } = extra;
  return (fixture: RecordContractFixture): RecordContractSubject & { db: FakeSupabase } => {
    const db = contractDatabase(fixture);
    const adapter = createSupabaseRecordAdapter({
      schema: fixture.schema,
      collections: contractMappings({ rights: rights ?? 'rule' }),
      client: (ctx) => db.client(authOf(ctx.principal)),
      onError: () => {},
      ...options,
    });
    return { adapter, db };
  };
}

/* --------------------------------- photos --------------------------------- */

/** The gallery mapping of the media contract fixture: a child table and a bucket (fake shop data). */
export function contractGalleryMapping(): NonNullable<SupabaseCollectionMapping['gallery']> {
  return {
    photos: { table: 'item_photos', foreignKey: 'item_id', file: 'storage_path', order: 'position', alt: 'alt', bucket: 'item-photos' },
  };
}

/**
 * The media contract fixture as fake tables and a fake bucket. Photo rows and
 * files follow the parent item's write rule (as storage policies that check
 * the parent row): everyone authenticated reads photo rows, only a writer of
 * the item sees, adds and deletes its files.
 */
export function mediaContractDatabase(fixture: MediaContractFixture): FakeSupabase {
  const base = contractDatabase(fixture);
  const items = base.rows('items');
  const parentOf = (db: { rows(t: string): FakeRow[] }, id: unknown) => db.rows('items').find((r) => r.id === id);
  const writer: FakePolicy = (row, auth, db) => {
    const parent = parentOf(db, row.item_id);
    return Boolean(parent) && mayWrite(parent as FakeRow, auth, db);
  };
  const fileWriter = (path: string, auth: FakeAuth, db: { rows(t: string): FakeRow[] }) => {
    const parent = parentOf(db, path.split('/')[0]);
    return Boolean(parent) && mayWrite(parent as FakeRow, auth, db as never);
  };
  const photoRows: FakeRow[] = [];
  const objects: Record<string, string> = {};
  for (const [itemId, list] of Object.entries(fixture.photos)) {
    list.forEach((p, i) => {
      const path = `${itemId}/${p.id}.jpg`;
      objects[path] = 'image/jpeg';
      photoRows.push({ id: p.id, item_id: itemId, storage_path: path, position: i, alt: p.alt });
    });
  }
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
        rows: items.map(({ updated_at: _u, ...r }) => r),
      },
      people: {
        columns: { id: { type: 'text' }, shop_id: { type: 'text', notNull: true }, name: { type: 'text', notNull: true }, updated_at: { type: 'timestamptz', notNull: true } },
        touch: 'updated_at',
        rls: { select: (_row, auth) => auth.role === 'authenticated' },
        rows: base.rows('people').map(({ updated_at: _u, ...r }) => r),
      },
      item_photos: {
        columns: {
          id: { type: 'text' },
          item_id: { type: 'text', notNull: true },
          storage_path: { type: 'text', notNull: true },
          position: { type: 'int', notNull: true },
          alt: { type: 'text' },
        },
        rls: { select: (_row, auth) => auth.role === 'authenticated', insert: writer, update: writer, delete: writer },
        rows: photoRows,
      },
    },
    buckets: {
      'item-photos': {
        public: true,
        maxBytes: 15 * 1024 * 1024,
        mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'],
        policies: { select: fileWriter, insert: fileWriter, delete: fileWriter },
        objects,
      },
    },
  });
}

/** A `runMediaAdapterContract` setup: the adapter with a gallery mapping on the fake. */
export function fakeMediaContractSetup(extra: Partial<Omit<SupabaseRecordAdapterOptions, 'schema' | 'client'>> = {}) {
  return (fixture: MediaContractFixture): MediaContractSubject & { db: FakeSupabase } => {
    const db = mediaContractDatabase(fixture);
    const collections = contractMappings();
    collections.items = { ...collections.items!, gallery: contractGalleryMapping() };
    const adapter = createSupabaseRecordAdapter({
      schema: fixture.schema,
      collections,
      client: (ctx) => db.client(authOf(ctx.principal)),
      onError: () => {},
      ...extra,
    });
    return { adapter, db, objects: () => db.objects('item-photos') };
  };
}
