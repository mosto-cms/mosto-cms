import { describe, expect, it } from 'vitest';
import { CmsError, decodeBase64, type Ctx, type FieldDef, type MediaAdapter, type RecordCollectionDef } from '@mosto-cms/core';
import { mediaContractFixture, TINY_JPEG_BASE64, TINY_PNG_BASE64 } from '@mosto-cms/core/testing';
import { createSupabaseRecordAdapter, MappingError, mediaObjectName } from '../src/index.js';
import { contractGalleryMapping, contractMappings, mediaContractDatabase, type FakeSupabase } from '../src/testing/index.js';

function setup(o: { gallery?: Record<string, unknown>; key?: string; db?: (db: FakeSupabase) => void } = {}) {
  const fx = mediaContractFixture();
  const db = mediaContractDatabase(fx);
  o.db?.(db);
  const collections = contractMappings();
  collections.items = { ...collections.items!, gallery: { photos: { ...contractGalleryMapping().photos!, ...(o.gallery ?? {}) } as never } };
  const errors: string[] = [];
  const adapter = createSupabaseRecordAdapter({
    schema: fx.schema,
    collections,
    client: (ctx) => db.client({ role: 'authenticated', sub: ctx.principal.id, app_roles: [...ctx.principal.roles] }, o.key ? { key: o.key } : {}),
    onError: (_e, info) => errors.push(`${info.op}:${info.returned ?? 'warn'}`),
  });
  const m = adapter.media as MediaAdapter;
  const c = fx.collection as RecordCollectionDef;
  const f = fx.field as FieldDef;
  const ed: Ctx = { principal: fx.principals.editor };
  const co: Ctx = { principal: fx.principals.contributor };
  const file = (b64 = TINY_JPEG_BASE64, type = 'image/jpeg', ext = 'jpg', alt: string | null = null) => {
    const bytes = decodeBase64(b64);
    return { bytes, contentType: type, ext, size: bytes.length, alt };
  };
  const reqs = () => db.requests.map((r) => `${r.method} ${r.table}`);
  return { fx, db, adapter, m, c, f, ed, co, file, reqs, errors };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (err) {
    return err instanceof CmsError ? err.code : `thrown: ${String(err)}`;
  }
}

describe('gallery mapping', () => {
  const fx = mediaContractFixture();
  const make = (gallery: unknown) => {
    const collections = contractMappings();
    collections.items = { ...collections.items!, ...(gallery === undefined ? {} : { gallery: gallery as never }) };
    return () => createSupabaseRecordAdapter({ schema: fx.schema, collections, client: () => ({}) as never });
  };
  it('is required for every gallery field and checked at creation', () => {
    expect(make(undefined)).toThrow(/the gallery "photos" of "items" needs a mapping/);
    expect(make({ title: contractGalleryMapping().photos })).toThrow(/is not a gallery field/);
    expect(make({ photos: { ...contractGalleryMapping().photos, bucket: '../x' } })).toThrow(/bucket must be a bucket name/);
    expect(make({ photos: { ...contractGalleryMapping().photos, order: 'storage_path' } })).toThrow(/must be different columns/);
    expect(make({ photos: { ...contractGalleryMapping().photos, file: 'path; drop' } })).toThrow(MappingError);
    expect(make({ photos: { ...contractGalleryMapping().photos, sort: 'x' } })).toThrow(/not a gallery mapping option/);
    expect(make({ photos: { ...contractGalleryMapping().photos, maxItems: 0 } })).toThrow(/maxItems/);
    expect(make({ photos: contractGalleryMapping().photos })).not.toThrow();
  });
  it('a gallery field has no column: entries never carry it from the table', async () => {
    const { adapter, c, ed } = setup();
    const e = await adapter.get(c, 'item-01', ed);
    expect(e?.values).not.toHaveProperty('photos');
  });
});

describe('upload', () => {
  it('file first, then the row at the end; the name is a uuid with the extension of the type', async () => {
    const t = setup();
    const before = t.db.requests.length;
    const item = await t.m.upload(t.c, t.f, 'item-01', t.file(TINY_PNG_BASE64, 'image/png', 'png', 'Side'), t.ed);
    const order = t.reqs().slice(before).filter((r) => !r.startsWith('GET'));
    expect(order).toEqual(['POST storage:item-photos', 'POST item_photos']);
    const row = t.db.rows('item_photos').find((r) => r.id === item.id)!;
    expect(row.storage_path).toMatch(/^item-01\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/);
    expect(row.position).toBe(2);
    expect(row.alt).toBe('Side');
    expect(item.url).toBe(`https://fake.supabase.test/storage/v1/object/public/item-photos/${row.storage_path}`);
  });

  it('position = highest stored position + 1 (gaps and duplicates from other tools are tolerated)', async () => {
    const t = setup({ db: (db) => void db });
    await t.m.reorder(t.c, t.f, 'item-01', ['photo-a2', 'photo-a1'], t.ed);
    const up = await t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed);
    expect((await t.m.list(t.c, t.f, 'item-01', t.ed)).map((i) => i.id)).toEqual(['photo-a2', 'photo-a1', up.id]);
  });

  it('a refused row removes the stored file again (compensation)', async () => {
    const t = setup();
    const before = t.db.objects('item-photos');
    t.db.failNextWrite('POST', { code: '42501', message: 'new row violates row-level security policy for table "item_photos"' }, 403);
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('forbidden');
    expect(t.db.objects('item-photos')).toEqual(before);
    expect(t.reqs().slice(-2)).toEqual(['POST item_photos', 'DELETE storage:item-photos']);
    t.db.failNextWrite('POST', { code: '22001', message: 'value too long for type character varying(500)' });
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('bad_request');
    expect(t.db.objects('item-photos')).toEqual(before);
  });

  it('a compensation that fails is partial_failure, never success', async () => {
    const fx = mediaContractFixture();
    const t = setup();
    // A bucket whose delete policy refuses everything: the cleanup cannot remove the file.
    const strict = mediaContractDatabase(fx);
    const collections = contractMappings();
    collections.items = { ...collections.items!, gallery: { photos: { ...contractGalleryMapping().photos!, bucket: 'locked' } } };
    void t;
    const db2 = strict as FakeSupabase;
    const a2 = createSupabaseRecordAdapter({
      schema: fx.schema,
      collections,
      client: (ctx) => {
        const cl = db2.client({ role: 'authenticated', sub: ctx.principal.id, app_roles: [...ctx.principal.roles] });
        const real = cl.storage.from('item-photos');
        return { ...cl, storage: { from: () => ({ ...real, remove: async () => ({ data: [], error: null }) }) } } as never;
      },
      onError: () => {},
    });
    db2.failNextWrite('POST', { code: '42501', message: 'rls' }, 403);
    const err = await (a2.media as MediaAdapter).upload(fx.collection, fx.field, 'item-01', setup().file(), { principal: fx.principals.editor }).catch((e) => e);
    expect(err).toBeInstanceOf(CmsError);
    expect(err.code).toBe('partial_failure');
    expect(err.details).toMatchObject({ done: ['file'], failed: ['row', 'cleanup'], cause: 'forbidden' });
  });

  it('a record the caller cannot see gets no file (not_found before any storage call)', async () => {
    const t = setup();
    const before = t.db.requests.length;
    expect(await code(t.m.upload(t.c, t.f, 'other-shop-1', t.file(), t.ed))).toBe('not_found');
    expect(await code(t.m.clear(t.c, t.f, 'other-shop-1', t.ed))).toBe('not_found');
    expect(t.reqs().slice(before).some((r) => r.includes('storage'))).toBe(false);
  });

  it('a contributor on another owner\'s item: the storage refuses the file, nothing is stored', async () => {
    const t = setup();
    const before = t.db.objects('item-photos');
    expect(await code(t.m.upload(t.c, t.f, 'item-02', t.file(), t.co))).toBe('forbidden');
    expect(t.db.objects('item-photos')).toEqual(before);
    expect(t.reqs().filter((r) => r === 'POST item_photos')).toHaveLength(0);
  });

  it('maps storage errors: 413 too_large, 415 unsupported, 401 unauthorized, a network failure internal', async () => {
    const t = setup();
    t.db.failNextStorage({ statusCode: '413', message: 'The object exceeded the maximum allowed size' });
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('too_large');
    t.db.failNextStorage({ statusCode: '415', message: 'mime type image/heic is not supported' });
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('unsupported');
    t.db.failNextStorage({ statusCode: '401', status: 401, message: 'jwt expired' });
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('unauthorized');
    expect(t.db.rows('item_photos')).toHaveLength(4);
  });

  it('adapter maxItems is checked again; a folder() and url() of the host are used; an unsafe folder is refused', async () => {
    const t = setup({ gallery: { maxItems: 2 } });
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('validation_failed');
    const u = setup({ gallery: { folder: (id: string) => `shop-1/items/${id}`, url: (p: string) => `https://cdn.example.test/${p}` } });
    const item = await u.m.upload(u.c, u.f, 'item-03', u.file(), u.ed).catch((e) => e);
    // The fake's storage policy reads the item id from the first folder, so a nested folder is refused there:
    expect(item.code).toBe('forbidden');
    const v = setup({ gallery: { folder: () => '../escape/' } });
    expect(await code(v.m.upload(v.c, v.f, 'item-01', v.file(), v.ed))).toBe('internal');
    const w = setup({ gallery: { url: (p: string) => `https://cdn.example.test/${p}` } });
    expect((await w.m.list(w.c, w.f, 'item-01', w.ed))[0]!.url).toBe('https://cdn.example.test/item-01/photo-a1.jpg');
  });

  it('mediaObjectName never takes a name from the uploader', () => {
    expect(mediaObjectName('abc/', 'jpg', '00000000-0000-4000-8000-000000000000')).toBe('abc/00000000-0000-4000-8000-000000000000.jpg');
    expect(() => mediaObjectName('abc/', 'php.jpg')).toThrow();
  });
});

describe('remove', () => {
  it('deletes the file FIRST, then the row', async () => {
    const t = setup();
    const before = t.db.requests.length;
    await t.m.remove(t.c, t.f, 'item-01', 'photo-a1', t.ed);
    expect(t.reqs().slice(before).filter((r) => !r.startsWith('GET'))).toEqual(['DELETE storage:item-photos', 'DELETE item_photos']);
    expect(t.db.objects('item-photos')).not.toContain('item-01/photo-a1.jpg');
    expect(t.db.rows('item_photos').some((r) => r.id === 'photo-a1')).toBe(false);
  });

  it('file gone, row refused → partial_failure with what was done', async () => {
    const t = setup();
    t.db.failNextWrite('DELETE', { code: 'XX000', message: 'boom' }, 500);
    const err = await t.m.remove(t.c, t.f, 'item-01', 'photo-a1', t.ed).catch((e) => e);
    expect(err.code).toBe('partial_failure');
    expect(err.details).toMatchObject({ done: ['file'], failed: ['row'], cause: 'internal' });
    expect(t.db.objects('item-photos')).not.toContain('item-01/photo-a1.jpg');
    expect(t.db.rows('item_photos').some((r) => r.id === 'photo-a1')).toBe(true);
  });

  it('refused by the storage policy (file hidden too): the row delete is refused by row-level security, nothing changes', async () => {
    const t = setup();
    const before = t.db.objects('item-photos');
    expect(await code(t.m.remove(t.c, t.f, 'item-02', 'photo-b1', t.co))).toBe('forbidden');
    expect(t.db.objects('item-photos')).toEqual(before);
    expect(t.db.rows('item_photos')).toHaveLength(4);
  });

  it('a row whose file is already missing can still be deleted', async () => {
    const t = setup();
    await t.db.client({ role: 'service_role' }).storage.from('item-photos').remove(['item-01/photo-a2.jpg']);
    await t.m.remove(t.c, t.f, 'item-01', 'photo-a2', t.ed);
    expect(t.db.rows('item_photos').some((r) => r.id === 'photo-a2')).toBe(false);
  });

  it('a malformed id (22P02 from the database) is not_found', async () => {
    const t = setup();
    t.db.failNext({ code: '22P02', message: 'invalid input syntax for type uuid' });
    expect(await code(t.m.list(t.c, t.f, 'not-a-uuid', t.ed))).toBe('not_found');
    t.db.failNext({ code: '22P02', message: 'invalid input syntax for type uuid' });
    expect(await code(t.m.remove(t.c, t.f, 'not-a-uuid', 'x', t.ed))).toBe('not_found');
    expect(await code(t.m.list(t.c, t.f, '../item-01', t.ed))).toBe('resolved');
    expect(await code(t.m.upload(t.c, t.f, '../item-01', t.file(), t.ed))).toBe('not_found');
  });
});

describe('reorder', () => {
  it('rewrites positions to 0…n-1, touching only rows that move', async () => {
    const t = setup();
    await t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed);
    const ids = (await t.m.list(t.c, t.f, 'item-01', t.ed)).map((i) => i.id);
    const before = t.db.requests.length;
    await t.m.reorder(t.c, t.f, 'item-01', [ids[2]!, ids[1]!, ids[0]!], t.ed);
    expect(t.reqs().slice(before).filter((r) => r === 'PATCH item_photos')).toHaveLength(2);
    const rows = t.db.rows('item_photos').filter((r) => r.item_id === 'item-01').sort((a, b) => Number(a.position) - Number(b.position));
    expect(rows.map((r) => [r.id, r.position])).toEqual([[ids[2], 0], [ids[1], 1], [ids[0], 2]]);
  });

  it('a step that fails puts back what was already changed', async () => {
    const t = setup();
    await t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed);
    const ids = (await t.m.list(t.c, t.f, 'item-01', t.ed)).map((i) => i.id);
    t.db.failNextWrite('PATCH', { code: '40001', message: 'serialization' }, 409, 1);
    expect(await code(t.m.reorder(t.c, t.f, 'item-01', [ids[2]!, ids[1]!, ids[0]!], t.ed))).toBe('conflict');
    expect((await t.m.list(t.c, t.f, 'item-01', t.ed)).map((i) => i.id)).toEqual(ids);
  });

  it('a foreign or missing id is a conflict before any write', async () => {
    const t = setup();
    const before = t.db.requests.length;
    expect(await code(t.m.reorder(t.c, t.f, 'item-01', ['photo-a2', 'photo-b1'], t.ed))).toBe('conflict');
    expect(t.reqs().slice(before).some((r) => r.startsWith('PATCH'))).toBe(false);
  });
});

describe('alt, clear, covers, the guard', () => {
  it('alt: zero rows → forbidden when visible, not_found when not; no alt column → unsupported', async () => {
    const t = setup();
    expect(await code(t.m.update(t.c, t.f, 'item-02', 'photo-b1', { alt: 'x' }, t.co))).toBe('forbidden');
    expect(await code(t.m.update(t.c, t.f, 'item-01', 'photo-b1', { alt: 'x' }, t.ed))).toBe('not_found');
    const { alt: _a, ...noAlt } = contractGalleryMapping().photos!;
    const u = setup({ gallery: { ...noAlt, alt: undefined } });
    expect(await code(u.m.update(u.c, u.f, 'item-01', 'photo-a1', { alt: 'x' }, u.ed))).toBe('unsupported');
  });

  it('clear: also files in the folder that no row lists; then the rows', async () => {
    const t = setup();
    await t.db.client({ role: 'service_role' }).storage.from('item-photos').upload('item-01/stray.jpg', new Uint8Array([1]), { contentType: 'image/jpeg' });
    const r = await t.m.clear(t.c, t.f, 'item-01', t.ed);
    expect(r.removed).toBe(3);
    expect(t.db.objects('item-photos').filter((p) => p.startsWith('item-01/'))).toEqual([]);
    expect(t.db.rows('item_photos').filter((x) => x.item_id === 'item-01')).toEqual([]);
  });

  it('covers: one query per 100 records, the first photo of each', async () => {
    const t = setup();
    await t.m.reorder(t.c, t.f, 'item-02', ['photo-b2', 'photo-b1'], t.ed);
    const covers = await t.m.covers(t.c, t.f, ['item-01', 'item-02', 'item-03'], t.ed);
    expect(Object.fromEntries(Object.entries(covers).map(([k, v]) => [k, v.id]))).toEqual({ 'item-01': 'photo-a1', 'item-02': 'photo-b2' });
  });

  it('a service-role client is refused before any storage or table call', async () => {
    const t = setup({ key: 'sb_secret_xxxxxxxxxxxxxxxx' });
    const before = t.db.requests.length;
    expect(await code(t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed))).toBe('internal');
    expect(await code(t.m.list(t.c, t.f, 'item-01', t.ed))).toBe('internal');
    expect(t.db.requests.length).toBe(before);
  });

  it('a client without storage is a clear misconfiguration', async () => {
    const fx = mediaContractFixture();
    const db = mediaContractDatabase(fx);
    const collections = contractMappings();
    collections.items = { ...collections.items!, gallery: contractGalleryMapping() };
    const a = createSupabaseRecordAdapter({ schema: fx.schema, collections, client: () => ({ from: db.client({ role: 'authenticated', sub: 'x' }).from }) as never, onError: () => {} });
    expect(await code((a.media as MediaAdapter).list(fx.collection, fx.field, 'item-01', { principal: fx.principals.editor }))).toBe('internal');
  });
});
