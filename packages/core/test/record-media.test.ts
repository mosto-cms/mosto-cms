import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import {
  checkMediaAlt,
  checkMediaFile,
  CmsError,
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  decodeBase64,
  galleryOptions,
  handleRequest,
  normalizeMediaItems,
  OPERATIONS,
  sniffImageType,
  validateSchema,
  type FieldDef,
  type MediaItem,
  type MostoCmsSchema,
  type RecordWriteEvent,
} from '../src/index.js';
import {
  contractCanWrite,
  mediaContractFixture,
  runMediaAdapterContract,
  TINY_JPEG_BASE64,
  TINY_PNG_BASE64,
  type MediaContractFixture,
} from '../src/testing/record-contract.js';
import { expectCode } from './helpers.js';

const jsonSchema = JSON.parse(readFileSync(fileURLToPath(new URL('../schema.json', import.meta.url)), 'utf8'));
const validateJson = new Ajv2020.default({ allErrors: true, strict: false }).compile(jsonSchema);

function memory(fx: MediaContractFixture) {
  return createMemoryRecordAdapter({
    rows: { items: fx.rows, people: fx.people },
    canWrite: (_c, row, ctx) => contractCanWrite(row, ctx),
    media: { photos: { items: Object.fromEntries(Object.entries(fx.photos).map(([id, list]) => [id, { photos: list }])) } },
  });
}

runMediaAdapterContract((fx) => {
  const adapter = memory(fx);
  return { adapter, objects: () => adapter.objects() };
}, { describe, it, name: 'media adapter contract: memory' });

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe('gallery schema', () => {
  const withGallery = (f: Record<string, unknown>, where: 'records' | 'file' = 'records'): MostoCmsSchema =>
    ({
      version: 2,
      locales: ['en'],
      collections: [
        where === 'records'
          ? { key: 'shop', storage: 'records', label: 'Shop', fields: [{ path: 'title', kind: 'text', label: 'Title' }, { path: 'photos', kind: 'gallery', label: 'Photos', ...f }] }
          : { key: 'page', file: 'content/page.json', idField: 'id', type: 'single', label: 'Page', fields: [{ path: 'photos', kind: 'gallery', label: 'Photos', ...f }] },
      ],
    }) as unknown as MostoCmsSchema;
  const issues = (s: MostoCmsSchema) => {
    try {
      validateSchema(s);
      return '';
    } catch (err) {
      return ((err as CmsError).details?.issues as string[]).join('\n');
    }
  };

  it('accepts a gallery with its options in a record collection, also in the JSON Schema', () => {
    const s = withGallery({ maxItems: 12, maxBytes: 2_000_000, accept: ['image/jpeg', 'image/webp'], altRequired: true, altMaxLength: 140 });
    expect(issues(s)).toBe('');
    expect(validateJson(s)).toBe(true);
  });

  it('refuses a gallery in a file collection, required galleries, unknown types, bad limits, gallery options on other kinds', () => {
    expect(issues(withGallery({}, 'file'))).toMatch(/only available in record collections/);
    expect(issues(withGallery({ required: true }))).toMatch(/cannot be required/);
    expect(issues(withGallery({ accept: ['image/svg+xml'] }))).toMatch(/a gallery accepts only/);
    expect(issues(withGallery({ maxBytes: 0 }))).toMatch(/maxBytes/);
    expect(issues(withGallery({ maxBytes: 26 * 1024 * 1024 }))).toMatch(/maxBytes/);
    expect(issues(withGallery({ altMaxLength: 5000 }))).toMatch(/altMaxLength/);
    expect(issues(withGallery({ maxLength: 10 }))).toMatch(/use altMaxLength/);
    const s = withGallery({});
    (s.collections[0]!.fields[0] as unknown as Record<string, unknown>).maxBytes = 10;
    expect(issues(s)).toMatch(/only gallery fields have it/);
  });

  it('a gallery is a list column but never a search, filter or sort field', () => {
    const s = withGallery({});
    (s.collections[0] as unknown as Record<string, unknown>).list = { columns: ['photos', 'title'] };
    expect(issues(s)).toBe('');
    (s.collections[0] as unknown as Record<string, unknown>).list = { search: ['photos'], sort: { fields: ['photos'] }, filters: [{ field: 'photos', op: 'eq' }] };
    const out = issues(s);
    expect(out).toMatch(/cannot be searched/);
    expect(out).toMatch(/cannot be sorted/);
    expect(out).toMatch(/does not apply to a gallery field/);
  });

  it('defaults: jpeg/png/webp/avif, 3,000,000 bytes (under the 4.5 MB body limit in base64), 30 photos, alt 250', () => {
    const o = galleryOptions({});
    expect(o).toEqual({ accept: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'], maxBytes: 3_000_000, maxItems: 30, altRequired: false, altMaxLength: 250 });
    expect(Math.ceil((o.maxBytes * 4) / 3)).toBeLessThan(4.5 * 1000 * 1000);
  });
});

describe('file checks (before any adapter call)', () => {
  const f: FieldDef = { path: 'photos', kind: 'gallery', label: 'Photos', maxBytes: 1000 };

  it('recognises images by their first bytes', () => {
    expect(sniffImageType(decodeBase64(TINY_JPEG_BASE64))).toBe('image/jpeg');
    expect(sniffImageType(decodeBase64(TINY_PNG_BASE64))).toBe('image/png');
    expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(new Uint8Array([0, 0, 0, 0x1c, ...new TextEncoder().encode('ftypavif'), 0, 0, 0, 0, ...new TextEncoder().encode('avifmif1')]))).toBe('image/avif');
    expect(sniffImageType(new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypmp42'), 0, 0, 0, 0, ...new TextEncoder().encode('isommp42')]))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode('GIF89a...'))).toBe('image/gif');
    expect(sniffImageType(new TextEncoder().encode('<svg onload="x">'))).toBeNull();
  });

  it('checks the declared type against the accept list and the bytes, then the size', () => {
    expect(checkMediaFile(f, { contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64 })).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg', size: 632 });
    expect(checkMediaFile(f, { contentType: 'IMAGE/PNG; charset=x', dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}` }).ext).toBe('png');
    expect(() => checkMediaFile(f, { contentType: 'image/jpeg', dataBase64: TINY_PNG_BASE64 })).toThrow(/is image\/png, not image\/jpeg/);
    expect(() => checkMediaFile(f, { contentType: 'image/svg+xml', dataBase64: btoa('<svg/>') })).toThrow(CmsError);
    expect(() => checkMediaFile(f, { contentType: 'image/gif', dataBase64: btoa('GIF89a') })).toThrow(/does not accept/);
    expect(() => checkMediaFile(f, { contentType: 'image/png', dataBase64: btoa('x'.repeat(1001)) })).toThrow(/max 1000/);
    expect(() => checkMediaFile(f, { contentType: 'image/png', dataBase64: 'not base64!' })).toThrow(/base64/);
    expect(() => checkMediaFile(f, { contentType: 'image/png', dataBase64: b64([1, 2, 3]) })).toThrow(/not a image\/png/);
  });

  it('checks the description: trimmed, empty → null, required, length in characters, one line, no control characters', () => {
    const g: FieldDef = { path: 'photos', kind: 'gallery', label: 'P', altMaxLength: 5 };
    expect(checkMediaAlt(g, '  ciao ')).toEqual({ value: 'ciao' });
    expect(checkMediaAlt(g, '   ')).toEqual({ value: null });
    expect(checkMediaAlt(g, null)).toEqual({ value: null });
    expect(checkMediaAlt(g, 'àèìòù')).toEqual({ value: 'àèìòù' });
    expect(checkMediaAlt(g, '123456')).toMatchObject({ issue: { path: 'photos.alt', code: 'max_length' } });
    expect(checkMediaAlt(g, 'a\nb')).toMatchObject({ issue: { code: 'single_line' } });
    expect(checkMediaAlt(g, 'a\u0007')).toMatchObject({ issue: { code: 'control_chars' } });
    expect(checkMediaAlt(g, 5)).toMatchObject({ issue: { code: 'type' } });
    expect(checkMediaAlt({ ...g, altRequired: true }, '')).toMatchObject({ issue: { code: 'required' } });
  });

  it('numbers a list 0…n-1 by position then id, drops dangerous URLs', () => {
    const out = normalizeMediaItems(
      [
        { id: 'b', url: '/b.jpg', alt: '', position: 5 },
        { id: 'a', url: '/a.jpg', alt: 'A', position: 5 },
        { id: 'c', url: 'javascript:alert(1)', alt: null, position: 0 },
        { id: 'd', url: '/d.jpg', alt: null, position: 1 },
      ],
      'x',
    );
    expect(out).toEqual<MediaItem[]>([
      { id: 'd', url: '/d.jpg', alt: null, position: 0 },
      { id: 'a', url: '/a.jpg', alt: 'A', position: 1 },
      { id: 'b', url: '/b.jpg', alt: null, position: 2 },
    ]);
    expect(() => normalizeMediaItems([{ id: 'x' }], 'x')).toThrow(/invalid item/);
  });
});

describe('media operations in the core', () => {
  function setup(o: { actor?: 'human' | 'ai'; onBehalfOf?: boolean; who?: 'editor' | 'contributor'; protocol?: 'mosto-cms/1' | 'mosto-cms/2'; media?: boolean } = {}) {
    const fx = mediaContractFixture();
    const adapter = o.media === false
      ? createMemoryRecordAdapter({ rows: { items: fx.rows, people: fx.people }, canWrite: (_c, row, ctx) => contractCanWrite(row, ctx) })
      : memory(fx);
    const events: RecordWriteEvent[] = [];
    const p = fx.principals[o.who ?? 'editor'];
    const cms = createCms({
      schema: fx.schema,
      adapter: createMemoryAdapter({}),
      protocol: o.protocol ?? 'mosto-cms/2',
      records: adapter,
      access: { write: true, actor: o.actor ?? 'human' },
      principal: { id: p.id, email: p.email, name: p.name, roles: p.roles, via: p.via, ...(o.onBehalfOf ? { onBehalfOf: 'person-1' } : {}) },
      revalidate: (e) => {
        events.push(e);
      },
    });
    return { fx, adapter, cms, events };
  }
  const T = { collection: 'items', id: 'item-01', field: 'photos' };

  it('is mosto-cms/2 only: a v1 client does not know the operations (unchanged v1 list)', async () => {
    const { cms } = setup({ protocol: 'mosto-cms/1' });
    expect(OPERATIONS).not.toContain('uploadRecordMedia');
    const r = await handleRequest(cms, { op: 'uploadRecordMedia', input: { ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 } });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(cms.describe().operations).not.toContain('reorderRecordMedia');
  });

  it('describe and listEditableFields tell a v2 client about photos', () => {
    const { cms } = setup();
    expect(cms.describe().operations).toEqual(expect.arrayContaining(['uploadRecordMedia', 'reorderRecordMedia', 'updateRecordMedia', 'removeRecordMedia']));
    const info = cms.listEditableFields({ collection: 'items' })[0] as { capabilities: { media: boolean }; fields: FieldDef[] };
    expect(info.capabilities.media).toBe(true);
    expect(info.fields.find((f) => f.path === 'photos')?.kind).toBe('gallery');
    const { cms: noMedia } = setup({ media: false });
    expect((noMedia.listEditableFields({ collection: 'items' })[0] as { capabilities: { media: boolean } }).capabilities.media).toBe(false);
  });

  it('upload through the protocol: the item, the whole gallery, a revalidate event', async () => {
    const { cms, events, adapter } = setup();
    const r = await handleRequest(cms, { op: 'uploadRecordMedia', input: { ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64, alt: ' Side ' } });
    expect(r.status).toBe(200);
    const res = (r.body as { result: { item: MediaItem; items: MediaItem[] } }).result;
    expect(res.item).toMatchObject({ alt: 'Side', position: 2 });
    expect(res.items.map((i) => i.id)).toEqual(['photo-a1', 'photo-a2', res.item.id]);
    expect(events).toEqual([{ op: 'uploadRecordMedia', collection: 'items', ids: ['item-01'], field: 'photos', mediaIds: [res.item.id] }]);
    expect(adapter.objects().some((p) => p.endsWith('.png'))).toBe(true);
    expect(adapter.objects().every((p) => /^items\/item-0[12]\/[0-9a-z.-]+$/.test(p))).toBe(true);
  });

  it('the stored name never comes from the uploader: no filename option, extension from the type', async () => {
    const { cms, adapter } = setup();
    await handleRequest(cms, { op: 'uploadRecordMedia', input: { ...T, contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64, filename: '../../evil.php' } });
    const added = adapter.objects().filter((p) => !p.includes('photo-'));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(/^items\/item-01\/[0-9a-f-]{36}\.jpg$/);
  });

  it('refused before the adapter: not a gallery, entry writes on a gallery, read-only, role, missing media adapter', async () => {
    const { cms } = setup();
    await expectCode(cms.uploadRecordMedia({ ...T, field: 'title', contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'field_not_editable');
    await expectCode(cms.updateEntry({ collection: 'items', id: 'item-01', values: { photos: [] } as never }), 'field_not_editable');
    await expectCode(cms.createEntry({ collection: 'items', values: { title: 'x', category: 'tools', photos: [] } as never }), 'field_not_editable');
    const { cms: noMedia } = setup({ media: false });
    await expectCode(noMedia.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'unsupported');
    const e = await noMedia.getEntry({ collection: 'items', id: 'item-01' });
    expect(e.values.photos).toBeUndefined();
  });

  it('a contributor is refused by the store on another owner\'s item, allowed on their own', async () => {
    const { cms } = setup({ who: 'contributor' });
    await expectCode(cms.uploadRecordMedia({ ...T, id: 'item-02', contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'forbidden');
    await expectCode(cms.removeRecordMedia({ ...T, id: 'item-02', mediaId: 'photo-b1' }), 'forbidden');
    const ok = await cms.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 });
    expect(ok.items).toHaveLength(3);
  });

  it('reorder: a stale list is a conflict with the current ids; same order is a no-op; duplicates refused', async () => {
    const { cms, events } = setup();
    const err = await expectCode(cms.reorderRecordMedia({ ...T, order: ['photo-a2'] }), 'conflict');
    expect(err.details).toMatchObject({ reason: 'media_changed', current: ['photo-a1', 'photo-a2'] });
    await expectCode(cms.reorderRecordMedia({ ...T, order: ['photo-a2', 'photo-b1'] }), 'conflict');
    await expectCode(cms.reorderRecordMedia({ ...T, order: ['photo-a2', 'photo-a2'] }), 'bad_request');
    const same = await cms.reorderRecordMedia({ ...T, order: ['photo-a1', 'photo-a2'] });
    expect(events).toHaveLength(0);
    expect(same.items?.map((i) => i.id)).toEqual(['photo-a1', 'photo-a2']);
    const r = await cms.reorderRecordMedia({ ...T, order: ['photo-a2', 'photo-a1'] });
    expect(r.items?.map((i) => [i.id, i.position])).toEqual([['photo-a2', 0], ['photo-a1', 1]]);
    expect(events[0]).toMatchObject({ op: 'reorderRecordMedia', mediaIds: ['photo-a2', 'photo-a1'] });
  });

  it('optional baseRevision: the record must still be at it', async () => {
    const { cms } = setup();
    const e = await cms.getEntry({ collection: 'items', id: 'item-01' });
    await expectCode(cms.updateRecordMedia({ ...T, mediaId: 'photo-a1', alt: 'x', baseRevision: 'rev-stale' }), 'conflict');
    const ok = await cms.updateRecordMedia({ ...T, mediaId: 'photo-a1', alt: 'x', baseRevision: e.revision });
    expect(ok.item?.alt).toBe('x');
  });

  it('update alt: validated, unknown photo → not_found', async () => {
    const { cms } = setup();
    await expectCode(cms.updateRecordMedia({ ...T, mediaId: 'photo-a1', alt: 'x'.repeat(121) }), 'validation_failed');
    await expectCode(cms.updateRecordMedia({ ...T, mediaId: 'photo-b1', alt: 'x' }), 'not_found');
    const r = await cms.updateRecordMedia({ ...T, mediaId: 'photo-a2', alt: 'Back' });
    expect(r.item).toMatchObject({ id: 'photo-a2', alt: 'Back', position: 1 });
  });

  it('AI: may upload and reorder for a person, never remove; locked galleries refuse AI', async () => {
    const { cms: noBehalf } = setup({ actor: 'ai' });
    await expectCode(noBehalf.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'forbidden');
    const { cms, fx, adapter } = setup({ actor: 'ai', onBehalfOf: true });
    await cms.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 });
    const err = await expectCode(cms.removeRecordMedia({ ...T, mediaId: 'photo-a1' }), 'forbidden');
    expect(err.details).toMatchObject({ reason: 'ai_cannot_delete' });
    expect(adapter.mediaRows('items', 'item-01', 'photos')).toHaveLength(3);
    const locked = structuredClone(fx.schema);
    ((locked.collections.find((c) => c.key === 'items')!.fields.find((f) => f.path === 'photos')) as FieldDef).ai = { locked: true };
    const cms2 = createCms({ schema: locked, adapter: createMemoryAdapter({}), protocol: 'mosto-cms/2', records: adapter, access: { write: true, actor: 'ai' }, principal: { ...fx.principals.editor, onBehalfOf: 'p' } });
    await expectCode(cms2.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'field_not_editable');
  });

  it('compensation: a refused row removes the stored file again', async () => {
    const { cms, adapter, events } = setup();
    const before = adapter.objects();
    adapter.failNextMedia('row');
    await expectCode(cms.uploadRecordMedia({ ...T, contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), 'forbidden');
    expect(adapter.objects()).toEqual(before);
    expect(adapter.mediaRows('items', 'item-01', 'photos')).toHaveLength(2);
    expect(events).toHaveLength(0);
  });

  it('partial failure: file deleted, row kept → partial_failure (never success), caches expired anyway', async () => {
    const { cms, adapter, events } = setup();
    adapter.failNextMedia('row', 'internal');
    const err = await expectCode(cms.removeRecordMedia({ ...T, mediaId: 'photo-a1' }), 'partial_failure');
    expect(err.details).toMatchObject({ done: ['file'], failed: ['row'] });
    expect(adapter.objects().some((p) => p.includes('photo-a1'))).toBe(false);
    expect(adapter.mediaRows('items', 'item-01', 'photos')).toHaveLength(2);
    expect(events.map((e) => e.op)).toEqual(['removeRecordMedia']);
  });

  it('a file step that fails removes nothing', async () => {
    const { cms, adapter } = setup();
    const before = adapter.objects();
    adapter.failNextMedia('file', 'internal');
    await expectCode(cms.removeRecordMedia({ ...T, mediaId: 'photo-a1' }), 'internal');
    expect(adapter.objects()).toEqual(before);
  });

  it('deleteEntries (bulk) also deletes each record\'s photo files first', async () => {
    const fx = mediaContractFixture();
    (fx.schema.collections.find((c) => c.key === 'items') as unknown as Record<string, unknown>).bulk = { delete: true };
    const adapter = memory(fx);
    const cms = createCms({ schema: fx.schema, adapter: createMemoryAdapter({}), protocol: 'mosto-cms/2', records: adapter, principal: fx.principals.editor });
    const r = await cms.deleteEntries({ collection: 'items', items: [{ id: 'item-01' }, { id: 'item-02' }] });
    expect(r.results.every((x) => x.ok)).toBe(true);
    expect(adapter.objects()).toEqual([]);
    expect(adapter.rows('items').some((x) => x.id === 'item-01' || x.id === 'item-02')).toBe(false);
  });

  it('deleteEntry: files first, then the record; a refused record after the files is partial_failure', async () => {
    const fx = mediaContractFixture();
    let refuseRemove = false;
    const adapter = createMemoryRecordAdapter({
      rows: { items: fx.rows, people: fx.people },
      canWrite: (_c, row, ctx, op) => !(op === 'remove' && refuseRemove) && contractCanWrite(row, ctx),
      media: { photos: { items: { 'item-01': { photos: fx.photos['item-01']! } } } },
    });
    const cms = createCms({ schema: fx.schema, adapter: createMemoryAdapter({}), protocol: 'mosto-cms/2', records: adapter, principal: fx.principals.editor });
    refuseRemove = true;
    // With per-row rights the core refuses before touching a file.
    const err = await expectCode(cms.deleteEntry({ collection: 'items', id: 'item-01' }), 'forbidden');
    expect(err.code).toBe('forbidden');
    expect(adapter.objects()).toHaveLength(2);
    // Without per-row rights (no permissions hook) the refusal comes after the files: reported honestly.
    const { permissions: _p, ...noRights } = adapter;
    const cms2 = createCms({ schema: fx.schema, adapter: createMemoryAdapter({}), protocol: 'mosto-cms/2', records: { ...noRights, media: adapter.media! }, principal: fx.principals.editor });
    const e2 = await expectCode(cms2.deleteEntry({ collection: 'items', id: 'item-01' }), 'partial_failure');
    expect(e2.details).toMatchObject({ done: ['photos'], failed: ['entry'], cause: 'forbidden', photos: 2 });
    refuseRemove = false;
    await cms.deleteEntry({ collection: 'items', id: 'item-01' });
    expect(adapter.rows('items').some((r) => r.id === 'item-01')).toBe(false);
  });
});
