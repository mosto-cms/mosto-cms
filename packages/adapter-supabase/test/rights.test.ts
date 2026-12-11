/**
 * Row rights (`rights` in a mapping): a rule on the row, a database probe
 * through `rpc`, or both; the cost per page (requests counted on the fake);
 * failures. Fake shop data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { createCms, createMemoryAdapter, type Ctx, type Principal, type RecordEntry } from '@mosto-cms/core';
import { recordContractFixture, type RecordContractFixture } from '@mosto-cms/core/testing';

import { createSupabaseRecordAdapter, MappingError, type SupabaseCollectionMapping } from '../src/index.js';
import { CONTRACT_RIGHTS_FUNCTION, CONTRACT_SCOPE, contractDatabase, contractMappings, type FakeAuth, type FakeFunction } from '../src/testing/index.js';

const authOf = (p: Principal): FakeAuth => ({ role: 'authenticated', sub: p.id, app_roles: [...p.roles] });
const OWN = ['item-01', 'item-03', 'item-06', 'item-07'];

function setup(items: Partial<SupabaseCollectionMapping>, opts: { withRpc?: boolean; functions?: Record<string, FakeFunction> } = {}) {
  const fx: RecordContractFixture = recordContractFixture();
  const db = contractDatabase(fx, opts.functions ? { functions: opts.functions } : {});
  const base = contractMappings({ rights: 'none' });
  const errors: unknown[] = [];
  const adapter = createSupabaseRecordAdapter({
    schema: fx.schema,
    collections: { ...base, items: { ...base.items, ...items } as SupabaseCollectionMapping },
    client: (ctx) => {
      const c = db.client(authOf(ctx.principal));
      if (opts.withRpc === false) return { from: c.from.bind(c), supabaseKey: c.supabaseKey, headers: c.headers };
      return c;
    },
    onError: (e) => void errors.push(e),
  });
  const core = (p: Principal) => createCms({ schema: fx.schema, adapter: createMemoryAdapter(), protocol: 'mosto-cms/2', records: adapter, principal: p });
  const since = () => {
    const at = db.requests.length;
    return () => db.requests.slice(at).map((r) => `${r.method} ${r.table}`);
  };
  return { fx, db, adapter, core, since, errors, ctx: (p: Principal): Ctx => ({ principal: p }) };
}

const rightsOf = (entries: RecordEntry[]) => Object.fromEntries(entries.map((e) => [e.id, e.can]));
const expectOwn = (entries: RecordEntry[]) => {
  for (const e of entries) expect(e.can, e.id).toEqual(OWN.includes(e.id) ? { update: true, remove: true } : { update: false, remove: false });
};

describe('rights: a rule on the row', () => {
  it('no extra request when the page already holds the values', async () => {
    const t = setup({ rights: (row, ctx) => ({ update: row.values.owner === ctx.principal.id, remove: row.values.owner === ctx.principal.id }) });
    const done = t.since();
    const page = await t.core(t.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(done()).toEqual(['GET items']); // the page itself, nothing more
    expectOwn(page.entries);
  });

  it('one select by id when the list reads fewer fields than the rule may need (mapping select)', async () => {
    const t = setup({ select: ['title'], rights: (row, ctx) => ({ update: row.values.owner === ctx.principal.id, remove: false }) });
    const done = t.since();
    const page = await t.core(t.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(done()).toEqual(['GET items', 'GET items']);
    expect(page.entries.filter((e) => e.can?.update).map((e) => e.id).sort()).toEqual(OWN);
  });

  it('fields: the rule reads only listed fields, so a list that holds them needs no re-read', async () => {
    const t = setup({ select: ['title', 'owner'], rights: { fields: ['owner'], rule: (row, _a, ctx) => ({ update: row.values.owner === ctx.principal.id, remove: false }) } });
    const done = t.since();
    const page = await t.core(t.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(done()).toEqual(['GET items']);
    expect(page.entries.filter((e) => e.can?.update).map((e) => e.id).sort()).toEqual(OWN);
  });

  it('getEntry: the entry it just read is enough', async () => {
    const t = setup({ rights: () => ({ update: true, remove: false }) });
    const done = t.since();
    const e = await t.core(t.fx.principals.editor).getEntry({ collection: 'items', id: 'item-02', withPermissions: true });
    expect(done()).toEqual(['GET items']);
    expect(e.can).toEqual({ update: true, remove: false });
  });
});

describe('rights: a database probe (rpc)', () => {
  it('without a rule: ONE rpc per page with { ids }, the answer is the editable ids', async () => {
    const t = setup({ rights: { rpc: CONTRACT_RIGHTS_FUNCTION } });
    const done = t.since();
    const page = await t.core(t.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(done()).toEqual(['GET items', `POST rpc/${CONTRACT_RIGHTS_FUNCTION}`]);
    expect(t.db.requests.at(-1)?.body).toEqual({ ids: page.entries.map((e) => e.id) });
    expectOwn(page.entries);
  });

  it('answer as rows { id, update?, remove? }; unknown ids and missing rows get no rights', async () => {
    const answer = [{ id: 'item-01' }, { id: 'item-02', remove: false }, { id: 'item-03', update: false, remove: true }, { id: 'zzz' }, 'item-04', 42, null];
    const t = setup(
      { rights: { rpc: 'any_fn', args: (ids) => ({ wanted: ids, shop: CONTRACT_SCOPE }) } },
      { functions: { any_fn: (args) => (args.shop === CONTRACT_SCOPE && Array.isArray(args.wanted) ? answer : null) } },
    );
    const got = await t.adapter.permissions?.(t.fx.collection, ['item-01', 'item-02', 'item-03', 'item-04', 'item-05'], t.ctx(t.fx.principals.editor));
    expect(got).toEqual({
      'item-01': { update: true, remove: true },
      'item-02': { update: true, remove: false },
      'item-03': { update: false, remove: true },
      'item-04': { update: true, remove: true },
      'item-05': { update: false, remove: false },
    });
    const garbage = setup({ rights: { rpc: 'odd' } }, { functions: { odd: () => ({ not: 'a list' }) } });
    await expect(garbage.adapter.permissions?.(garbage.fx.collection, ['item-01'], garbage.ctx(garbage.fx.principals.editor))).rejects.toMatchObject({ code: 'internal' });
  });

  it('with a rule: the answer (e.g. the caller\'s own profile id) goes to the rule; one rpc, no re-select', async () => {
    const t = setup(
      {
        rights: {
          rpc: 'my_person',
          args: () => ({}),
          rule: (row, me, ctx) => {
            const mine = ctx.principal.roles.includes('editor') || row.values.owner === me;
            return { update: mine, remove: mine };
          },
        },
      },
      // The host's function: the caller's own person id, read from the session (here the JWT subject).
      { functions: { my_person: (_args, auth) => auth.sub ?? null } },
    );
    const done = t.since();
    const page = await t.core(t.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(done()).toEqual(['GET items', 'POST rpc/my_person']);
    expect(t.db.requests.at(-1)?.body).toEqual({});
    expectOwn(page.entries);
    const editor = await t.core(t.fx.principals.editor).queryEntries({ collection: 'items', withPermissions: true, limit: 8 });
    expect(Object.values(rightsOf(editor.entries)).every((r) => r?.update && r.remove)).toBe(true);
  });
});

describe('rights: failures', () => {
  it('mapping errors are clear', () => {
    const fx = recordContractFixture();
    const base = contractMappings({ rights: 'none' });
    const make = (rights: unknown) => () =>
      createSupabaseRecordAdapter({ schema: fx.schema, collections: { ...base, items: { ...base.items, rights } as SupabaseCollectionMapping }, client: () => ({ from: () => ({}) }) as never });
    expect(make({ rpc: 'bad name' })).toThrow(/rights\.rpc must be a plain/);
    expect(make({ rpc: 'ok_fn', extra: 1 })).toThrow(/rights\.extra is not an option/);
    expect(make({ rpc: 'ok_fn', args: 'x' })).toThrow(/rights\.args must be a function/);
    expect(make({ rpc: 'ok_fn', rule: 1 })).toThrow(/rights\.rule must be a function/);
    expect(make({})).toThrow(/rights needs rpc, rule, or both/);
    expect(make({ rule: () => ({ update: true, remove: true }), fields: ['ghost'] })).toThrow(/rights\.fields: "ghost" is not a field/);
    expect(make({ rpc: 'ok_fn', fields: ['owner'] })).toThrow(/fields must be a list of field paths, with a rule/);
    expect(make('yes')).toThrow(MappingError);
  });

  it('a failing probe or a client with no rpc(): the core falls back to the collection rights (a hint only); the error is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const missing = setup({ rights: { rpc: 'not_there' } });
      const page = await missing.core(missing.fx.principals.contributor).queryEntries({ collection: 'items', withPermissions: true, limit: 2 });
      expect(page.entries.every((e) => e.can?.update === true)).toBe(true);
      expect(missing.errors).toHaveLength(1);
      const noRpc = setup({ rights: { rpc: CONTRACT_RIGHTS_FUNCTION } }, { withRpc: false });
      await expect(noRpc.adapter.permissions?.(noRpc.fx.collection, ['item-01'], noRpc.ctx(noRpc.fx.principals.editor))).rejects.toMatchObject({ code: 'internal' });
      const odd = setup({ rights: { rpc: CONTRACT_RIGHTS_FUNCTION, args: () => [] as never } });
      await expect(odd.adapter.permissions?.(odd.fx.collection, ['item-01'], odd.ctx(odd.fx.principals.editor))).rejects.toMatchObject({ code: 'internal' });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('a rule that throws is internal, with no detail to the caller', async () => {
    const t = setup({ rights: () => { throw new Error('secret detail'); } });
    await expect(t.adapter.permissions?.(t.fx.collection, ['item-01'], t.ctx(t.fx.principals.editor), [])).rejects.toMatchObject({ code: 'internal', message: 'the rights rule failed' });
  });

  it('the guard still applies: a service-role client is refused before the probe', async () => {
    const fx = recordContractFixture();
    const db = contractDatabase(fx);
    const base = contractMappings({ rights: 'none' });
    const adapter = createSupabaseRecordAdapter({
      schema: fx.schema,
      collections: { ...base, items: { ...base.items, rights: { rpc: CONTRACT_RIGHTS_FUNCTION } } as SupabaseCollectionMapping },
      client: () => db.client({ role: 'service_role' }, { key: 'sb_secret_fake' }),
      onError: () => {},
    });
    const before = db.requests.length;
    await expect(adapter.permissions?.(fx.collection, ['item-01'], { principal: fx.principals.editor })).rejects.toMatchObject({ code: 'internal' });
    expect(db.requests.length).toBe(before);
  });
});
