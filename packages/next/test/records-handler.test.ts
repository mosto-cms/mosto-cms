/**
 * Record collections over HTTP: the route handler negotiates the protocol
 * version (`X-Mosto-Protocol`), hands the caller (host user and roles, or a
 * key acting for someone) to the record adapter, and calls the host's
 * revalidate hook after every record write. v1 clients see nothing new.
 */
import { createMemoryRecordAdapter, type Principal, type RecordWriteEvent } from '@mosto-cms/core';
import { describe, expect, it } from 'vitest';

import { createRouteHandlers, type HostPrincipal } from '../src/index.js';
import { bearer, call, schema as v1Schema, setup, SITE } from './fixtures.js';

const schema = {
  ...v1Schema,
  version: 2,
  collections: [
    ...v1Schema.collections,
    {
      key: 'items',
      storage: 'records',
      label: 'Items',
      titleField: 'title',
      fields: [
        { path: 'title', kind: 'text', label: 'Title', required: true },
        { path: 'price', kind: 'number', label: 'Price', min: 0 },
        { path: 'online', kind: 'boolean', label: 'Online' },
      ],
      list: { search: ['title'], sort: { fields: ['price'], default: { field: 'price', dir: 'asc' } } },
      status: { field: 'online', published: true, draft: false },
      roles: { read: ['editor', 'contributor'], write: ['editor', 'contributor'], delete: ['editor'] },
      rowRights: true,
      bulk: { status: true, delete: true },
    },
    {
      key: 'notes',
      storage: 'records',
      label: 'Notes',
      fields: [{ path: 'text', kind: 'text', label: 'Text', required: true }],
    },
  ],
};

const V2 = { 'x-mosto-protocol': 'mosto-cms/2' };
const contributor: HostPrincipal = { id: 'u-7', email: 'ari@example.com', name: 'Ari', roles: ['contributor'] };

async function run(h: ReturnType<typeof createRouteHandlers>, req: Request) {
  const res = await h.POST(req, { params: Promise.resolve({ route: [] }) });
  return { status: res.status, body: await res.json() };
}

async function recordsSite(host: HostPrincipal | null = contributor) {
  const seen: Principal[] = [];
  const events: RecordWriteEvent[] = [];
  const records = createMemoryRecordAdapter({
    rows: { items: [{ id: 'l1', values: { title: 'Desk lamp', price: 300, online: true } }], notes: [{ id: 'n1', values: { text: 'Call back' } }] },
    canWrite: (_c, _row, ctx) => {
      seen.push(ctx.principal);
      return true;
    },
  });
  const ctx = await setup({
    schema,
    ...(host ? { auth: { resolvePrincipal: () => host } } : {}),
    records: { adapter: records, revalidate: (e) => void events.push(e) },
  });
  return { ...ctx, h: createRouteHandlers(ctx.site), records, seen, events };
}

describe('record collections over HTTP', () => {
  it('v1 clients (no header) see exactly the v1 site', async () => {
    const { h } = await recordsSite();
    const d = await run(h, call({ op: 'describe' }, { origin: SITE }));
    expect(d.body.protocol).toBe('mosto-cms/1');
    expect(d.body.result.schemaVersion).toBe(1);
    expect(d.body.result.collections.map((c: { key: string }) => c.key)).toEqual(['home', 'products']);
    const q = await run(h, call({ op: 'queryEntries', input: { collection: 'items' } }));
    expect(q.status).toBe(400);
    expect(q.body.error.message).toBe('unknown op "queryEntries"');
  });

  it('a mosto-cms/2 host user lists, creates, updates; roles and principal reach the adapter', async () => {
    const { h, seen, events } = await recordsSite();
    const d = await run(h, call({ op: 'describe' }, V2));
    expect(d.body.protocol).toBe('mosto-cms/2');
    expect(d.body.result.access.roles).toEqual(['contributor']);
    expect(d.body.result.collections.find((c: { key: string }) => c.key === 'items').capabilities).toMatchObject({ create: true, delete: false });

    const q = await run(h, call({ op: 'queryEntries', input: { collection: 'items', search: 'desk' } }, V2));
    expect(q.body.result.entries).toEqual([{ id: 'l1', values: { title: 'Desk lamp', price: 300, online: true }, revision: expect.any(String), title: 'Desk lamp' }]);

    const created = await run(h, call({ op: 'createEntry', input: { collection: 'items', values: { title: 'Garden chair', price: 150 } } }, V2));
    expect(created.status).toBe(200);
    const rev = q.body.result.entries[0].revision;
    const updated = await run(h, call({ op: 'updateEntry', input: { collection: 'items', id: 'l1', values: { online: false }, baseRevision: rev } }, V2));
    expect(updated.body.result.entry.values.online).toBe(false);
    const stale = await run(h, call({ op: 'updateEntry', input: { collection: 'items', id: 'l1', values: { price: 1 }, baseRevision: rev } }, V2));
    expect(stale.status).toBe(409);
    const del = await run(h, call({ op: 'deleteEntry', input: { collection: 'items', id: 'l1' } }, V2));
    expect(del.status).toBe(403);

    expect(seen[0]).toMatchObject({ id: 'u-7', email: 'ari@example.com', roles: ['contributor'], via: 'host-session', access: { write: true, actor: 'human' } });
    expect(events.map((e) => e.op)).toEqual(['createEntry', 'updateEntry']);
  });

  it('a connector key acting as AI names the person, and can never delete', async () => {
    const { h, key, seen } = await recordsSite(null);
    const headers = { ...V2, ...bearer(key({ write: true, actor: 'ai' }).key), 'x-mosto-on-behalf-of': 'maria@example.com' };
    // A key has no roles: a collection restricted to roles is not readable with it.
    expect((await run(h, call({ op: 'queryEntries', input: { collection: 'items' } }, headers))).status).toBe(403);
    const n1 = await run(h, call({ op: 'getEntry', input: { collection: 'notes', id: 'n1' } }, headers));
    expect(n1.status).toBe(200);
    const upd = await run(h, call({ op: 'updateEntry', input: { collection: 'notes', id: 'n1', values: { text: 'Called' }, baseRevision: n1.body.result.revision } }, headers));
    expect(upd.status).toBe(200);
    expect(seen[0]).toMatchObject({ via: 'key', onBehalfOf: 'maria@example.com', roles: [], access: { actor: 'ai' } });
    const del = await run(h, call({ op: 'deleteEntry', input: { collection: 'notes', id: 'n1' } }, headers));
    expect(del.status).toBe(403);
    expect(del.body.error.details.reason).toBe('ai_cannot_delete');
    const noPerson = await run(h, call({ op: 'updateEntry', input: { collection: 'notes', id: 'n1', values: { text: 'x' }, baseRevision: upd.body.result.revision } }, { ...V2, ...bearer(key({ write: true, actor: 'ai' }).key) }));
    expect(noPerson.body.error.details.reason).toBe('ai_needs_on_behalf_of');
  });

  it('discovery announces mosto-cms/2 only on sites with records', async () => {
    const { h } = await recordsSite();
    const res = await h.GET(new Request(`${SITE}/api/mosto-cms`), { params: Promise.resolve({ route: [] }) });
    expect((await res.json()).result.protocols).toEqual(['mosto-cms/1', 'mosto-cms/2']);
    const plain = createRouteHandlers((await setup()).site);
    const res1 = await plain.GET(new Request(`${SITE}/api/mosto-cms`), { params: Promise.resolve({ route: [] }) });
    expect((await res1.json()).result).not.toHaveProperty('protocols');
  });

  it('bulk over HTTP: roles chosen by the host per request, per-row results, one revalidation; signed out → 401', async () => {
    let host: HostPrincipal | null = { id: 'u-1', email: 'maria@example.com', name: 'Maria', roles: ['editor'] };
    const events: RecordWriteEvent[] = [];
    const records = createMemoryRecordAdapter({
      rows: {
        items: [
          { id: 'l1', values: { title: 'Desk lamp', price: 300, online: true, owner: 'u-7' } },
          { id: 'l2', values: { title: 'Floor lamp', price: 120, online: true, owner: 'u-1' } },
        ],
      },
      // Like row-level security: an editor writes every row, a contributor only their own.
      canWrite: (_c, row, ctx) => ctx.principal.roles.includes('editor') || row.values.owner === ctx.principal.id,
    });
    const ctx = await setup({ schema, auth: { resolvePrincipal: () => host }, records: { adapter: records, revalidate: (e) => void events.push(e) } });
    const h = createRouteHandlers(ctx.site);
    const before = { ...records.calls };

    const asEditor = await run(h, call({ op: 'queryEntries', input: { collection: 'items', withPermissions: true } }, V2));
    expect(asEditor.body.result.entries.map((e: { id: string; can: unknown }) => [e.id, e.can])).toEqual([
      ['l2', { update: true, remove: true }],
      ['l1', { update: true, remove: true }],
    ]);
    host = contributor; // the same site, another person: the host's resolver decides the roles
    const asContributor = await run(h, call({ op: 'queryEntries', input: { collection: 'items', withPermissions: true } }, V2));
    expect(asContributor.body.result.entries.map((e: { id: string; can: unknown }) => [e.id, e.can])).toEqual([
      ['l2', { update: false, remove: false }],
      ['l1', { update: true, remove: false }],
    ]);
    const bulk = await run(h, call({ op: 'updateEntries', input: { collection: 'items', items: [{ id: 'l1' }, { id: 'l2' }], values: { online: false } } }, V2));
    expect(bulk.status).toBe(200);
    expect(bulk.body.result.results.map((r: { id: string; ok: boolean; code?: string }) => [r.id, r.ok ? 'ok' : r.code])).toEqual([
      ['l1', 'ok'],
      ['l2', 'forbidden'],
    ]);
    expect(events).toEqual([{ op: 'updateEntries', collection: 'items', ids: ['l1'] }]);
    const del = await run(h, call({ op: 'deleteEntries', input: { collection: 'items', items: [{ id: 'l1' }] } }, V2));
    expect(del.status).toBe(403); // the contributor role may not delete

    host = null; // signed out
    const calls = { ...records.calls };
    for (const op of ['queryEntries', 'updateEntries', 'deleteEntries']) {
      const r = await run(h, call({ op, input: { collection: 'items', items: [{ id: 'l1' }], values: { online: true } } }, V2));
      expect(r.status).toBe(401);
    }
    expect(records.calls).toEqual(calls);
    expect(records.calls.remove).toBe(before.remove);
  });
});
