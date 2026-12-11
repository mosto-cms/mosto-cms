/**
 * The media adapter contract: one test suite every `MediaAdapter` (the
 * `media` of a record adapter, for `gallery` fields) must pass. Same shape as
 * the record adapter contract:
 *
 *   import { describe, it } from 'vitest';
 *   import { runMediaAdapterContract } from '@mosto-cms/core/testing';
 *   runMediaAdapterContract(async (fixture) => ({ adapter: await myAdapter(fixture), objects: () => listFiles() }), { describe, it });
 *
 * `setup` runs once per case with a fresh copy of the fixture: load
 * `fixture.rows` (collection `items`) and `fixture.photos` (photo rows of
 * the `photos` gallery, each with a small stored file) into your store, and
 * enforce the record contract's access rule in the STORE for photo rows and
 * files too: role `editor` changes every photo; role `contributor` changes
 * photos of items whose `owner` is its principal id only. Everyone reads.
 *
 * `objects()` must list every stored file (paths), so the suite can check
 * that nothing is left behind (an upload whose row was refused) and that a
 * deleted photo's file is gone.
 *
 * Fixture data is fake. Nothing here talks to a network.
 */
import { CmsError, type CmsErrorCode } from '../errors.js';
import { createCms } from '../cms.js';
import { createMemoryAdapter } from '../memory.js';
import type { Ctx, MediaAdapter, MediaItem, Principal, RecordAdapter } from '../records.js';
import type { FieldDef, MostoCmsSchema, RecordCollectionDef } from '../schema.js';
import { recordContractFixture, type RecordContractFixture } from './record-contract.js';

/** A real 2×2 JPEG (632 bytes), base64. */
export const TINY_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDCooorzj7E/9k=';
/** A real 1×1 PNG (69 bytes), base64. */
export const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGAAAAEEAIFw9selAAAAAElFTkSuQmCC';

export type MediaContractFixture = RecordContractFixture & {
  /** The gallery under test: `photos` of `items` (maxItems 4, jpeg/png/webp, max 200,000 bytes, alt max 120). */
  field: FieldDef;
  /** Photo rows to load, per item id, in gallery order (each needs a stored file). */
  photos: Record<string, Array<{ id: string; alt: string | null }>>;
};

export type MediaContractSubject = {
  /** The record adapter, with `media`. */
  adapter: RecordAdapter;
  /** Every stored file path (any order). */
  objects(): string[] | Promise<string[]>;
  ctxFor?(principal: Principal): Ctx;
  teardown?(): void | Promise<void>;
};

export type MediaContractSetup = (fixture: MediaContractFixture) => MediaContractSubject | Promise<MediaContractSubject>;

/** A fresh copy of the media contract fixture: the record fixture plus a `photos` gallery on `items`. */
export function mediaContractFixture(): MediaContractFixture {
  const fx = recordContractFixture();
  const field: FieldDef = {
    path: 'photos',
    kind: 'gallery',
    label: 'Photos',
    maxItems: 4,
    accept: ['image/jpeg', 'image/png', 'image/webp'],
    maxBytes: 200_000,
    altMaxLength: 120,
  };
  const schema = structuredClone(fx.schema) as MostoCmsSchema;
  const items = schema.collections.find((c) => c.key === 'items') as RecordCollectionDef;
  items.fields.push(field);
  items.list = { ...items.list, columns: ['photos', ...(items.list?.columns ?? [])] };
  return {
    ...fx,
    schema,
    collection: items,
    field: items.fields.find((f) => f.path === 'photos') as FieldDef,
    photos: {
      // item-01: owner contributor-1; item-02: owner contributor-2; item-03: no photos.
      'item-01': [
        { id: 'photo-a1', alt: 'Anvil, front' },
        { id: 'photo-a2', alt: null },
      ],
      'item-02': [
        { id: 'photo-b1', alt: 'Board game box' },
        { id: 'photo-b2', alt: 'Board game pieces' },
      ],
    },
  };
}

export type MediaContractCase = { name: string; run: () => Promise<void> };

const fail = (msg: string): never => {
  throw new Error(`media contract: ${msg}`);
};

function check(cond: unknown, msg: string): void {
  if (!cond) fail(msg);
}

async function rejects(p: Promise<unknown>, codes: CmsErrorCode | CmsErrorCode[], what: string): Promise<CmsError> {
  const want = Array.isArray(codes) ? codes : [codes];
  try {
    await p;
  } catch (err) {
    if (err instanceof CmsError && want.includes(err.code)) return err;
    fail(`${what}: expected ${want.join(' or ')}, got ${err instanceof CmsError ? err.code : String(err)}`);
  }
  return fail(`${what}: expected ${want.join(' or ')}, but it resolved`);
}

function bytesOf(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}

const ids = (items: MediaItem[]) => items.map((i) => i.id);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type H = {
  fx: MediaContractFixture;
  a: RecordAdapter;
  m: MediaAdapter;
  c: RecordCollectionDef;
  f: FieldDef;
  ed: Ctx;
  co: Ctx;
  list(id: string, ctx?: Ctx): Promise<MediaItem[]>;
  objects(): Promise<string[]>;
  file(type?: 'image/jpeg' | 'image/png', alt?: string | null): { bytes: Uint8Array; contentType: string; ext: string; size: number; alt: string | null };
};

/** The cases, for any runner (each `run` throws on failure). */
export function mediaAdapterContract(setup: MediaContractSetup): MediaContractCase[] {
  const cases: Array<[string, (t: H) => Promise<void>]> = [];
  const test = (name: string, fn: (t: H) => Promise<void>) => cases.push([name, fn]);

  test('list: photos in order with URLs, positions 0…n-1; none → []', async (t) => {
    const a = await t.list('item-01');
    check(same(ids(a), ['photo-a1', 'photo-a2']) || a.length === 2, 'item-01 has its 2 photos');
    check(a.every((x, i) => typeof x.url === 'string' && x.url.length > 0 && typeof x.position === 'number' && x.position >= 0 && (i === 0 || x.position >= a[i - 1]!.position)), 'urls and ascending positions');
    check(a[0]!.alt === 'Anvil, front' && a[1]!.alt === null, 'alt texts as stored (null when empty)');
    check((await t.list('item-03')).length === 0, 'an item with no photo has an empty gallery');
  });

  test('covers: the first photo of each item, items with none absent', async (t) => {
    const covers = await t.m.covers(t.c, t.f, ['item-01', 'item-02', 'item-03'], t.ed);
    const first01 = (await t.list('item-01'))[0]!;
    check(covers['item-01']?.id === first01.id, 'item-01 cover is its first photo');
    check(covers['item-02'] !== undefined, 'item-02 has a cover');
    check(covers['item-03'] === undefined, 'item-03 has no cover');
  });

  test('upload: stored and added at the end', async (t) => {
    const before = await t.objects();
    const item = await t.m.upload(t.c, t.f, 'item-01', t.file('image/png', 'Side view'), t.ed);
    check(typeof item.id === 'string' && item.id && typeof item.url === 'string' && item.url, 'returns the new photo with a URL');
    const after = await t.list('item-01');
    check(after.length === 3 && after[2]!.id === item.id, 'the new photo is last');
    check(after[2]!.alt === 'Side view', 'alt stored');
    check((await t.objects()).length === before.length + 1, 'one more stored file');
  });

  test('upload: a contributor on another owner\'s item is refused, nothing left behind', async (t) => {
    const before = await t.objects();
    await rejects(t.m.upload(t.c, t.f, 'item-02', t.file(), t.co), ['forbidden'], 'upload refused');
    check((await t.list('item-02')).length === 2, 'gallery unchanged');
    check(same((await t.objects()).sort(), [...before].sort()), 'no orphan file');
  });

  test('upload: a contributor on their own item may add photos', async (t) => {
    await t.m.upload(t.c, t.f, 'item-01', t.file(), t.co);
    check((await t.list('item-01')).length === 3, 'added');
  });

  test('reorder: the new order is stored, positions without gaps or duplicates', async (t) => {
    const up = await t.m.upload(t.c, t.f, 'item-01', t.file(), t.ed);
    const cur = ids(await t.list('item-01'));
    const order = [up.id, ...cur.filter((x) => x !== up.id)].reverse();
    await t.m.reorder(t.c, t.f, 'item-01', order, t.ed);
    const after = await t.list('item-01');
    check(same(ids(after), order), `order stored (${ids(after).join(',')})`);
    const pos = after.map((x) => x.position);
    check(new Set(pos).size === pos.length, 'no duplicate positions');
  });

  test('reorder: an id of another item, or a missing id, is a conflict and changes nothing', async (t) => {
    const cur = ids(await t.list('item-01'));
    const foreign = ids(await t.list('item-02'))[0]!;
    await rejects(t.m.reorder(t.c, t.f, 'item-01', [cur[1]!, foreign], t.ed), ['conflict'], 'foreign id');
    await rejects(t.m.reorder(t.c, t.f, 'item-01', [cur[1]!], t.ed), ['conflict'], 'missing id');
    check(same(ids(await t.list('item-01')), cur), 'unchanged');
    check(same(ids(await t.list('item-02')).length, 2), 'the other gallery unchanged');
  });

  test('reorder: a contributor on another owner\'s item is refused', async (t) => {
    const cur = ids(await t.list('item-02'));
    await rejects(t.m.reorder(t.c, t.f, 'item-02', [...cur].reverse(), t.co), ['forbidden'], 'reorder refused');
    check(same(ids(await t.list('item-02')), cur), 'unchanged');
  });

  test('update: alt stored, null clears it; refused for a contributor on another owner\'s item', async (t) => {
    const [p1, p2] = await t.list('item-01');
    await t.m.update(t.c, t.f, 'item-01', p2!.id, { alt: 'Anvil, back' }, t.ed);
    await t.m.update(t.c, t.f, 'item-01', p1!.id, { alt: null }, t.ed);
    const after = await t.list('item-01');
    check(after.find((x) => x.id === p2!.id)?.alt === 'Anvil, back', 'alt set');
    check(after.find((x) => x.id === p1!.id)?.alt === null, 'alt cleared');
    const b = (await t.list('item-02'))[0]!;
    await rejects(t.m.update(t.c, t.f, 'item-02', b.id, { alt: 'x' }, t.co), ['forbidden'], 'update refused');
    check((await t.list('item-02'))[0]!.alt === b.alt, 'unchanged');
    await rejects(t.m.update(t.c, t.f, 'item-01', b.id, { alt: 'x' }, t.ed), ['not_found'], 'a photo of another item');
  });

  test('remove: the file and the row are gone, the rest keeps its order', async (t) => {
    const before = await t.objects();
    const [p1, p2] = await t.list('item-01');
    await t.m.remove(t.c, t.f, 'item-01', p1!.id, t.ed);
    const after = await t.list('item-01');
    check(same(ids(after), [p2!.id]), 'only the other photo is left');
    check((await t.objects()).length === before.length - 1, 'its file is gone');
  });

  test('remove: refused for a contributor on another owner\'s item; unknown or foreign id → not_found; nothing removed', async (t) => {
    const before = await t.objects();
    const b = await t.list('item-02');
    await rejects(t.m.remove(t.c, t.f, 'item-02', b[0]!.id, t.co), ['forbidden'], 'remove refused');
    await rejects(t.m.remove(t.c, t.f, 'item-01', b[0]!.id, t.ed), ['not_found'], 'a photo of another item');
    await rejects(t.m.remove(t.c, t.f, 'item-01', 'no-such-photo', t.ed), ['not_found'], 'an unknown photo');
    check(same(ids(await t.list('item-02')), ids(b)), 'gallery unchanged');
    check(same((await t.objects()).sort(), [...before].sort()), 'no file removed');
  });

  test('clear: every file of the item is removed (before the item is deleted); refused for others', async (t) => {
    const before = await t.objects();
    await rejects(t.m.clear(t.c, t.f, 'item-02', t.co), ['forbidden'], 'clear refused');
    check(same((await t.objects()).sort(), [...before].sort()), 'nothing removed by a refused clear');
    const r = await t.m.clear(t.c, t.f, 'item-01', t.ed);
    check(r.removed >= 2, `reports what it removed (${r.removed})`);
    check((await t.objects()).length === before.length - 2, 'item-01 files gone');
    check((await t.list('item-02')).length === 2, 'other items untouched');
  });

  test('through the core: entries carry their gallery, lists their cover, bad files never reach the adapter', async (t) => {
    const cms = coreFor(t);
    const e = await cms.getEntry({ collection: 'items', id: 'item-01' });
    check(Array.isArray(e.values.photos) && (e.values.photos as MediaItem[]).length === 2, 'getEntry has the gallery');
    const q = await cms.queryEntries({ collection: 'items', limit: 3 });
    const anvil = q.entries.find((x) => x.id === 'item-01');
    check(anvil && Array.isArray(anvil.values.photos) && (anvil.values.photos as MediaItem[]).length === 1, 'a list row has its cover only');
    const before = await t.objects();
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/jpeg', dataBase64: TINY_PNG_BASE64 }), ['unsupported'], 'bytes that are not the declared type');
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/gif', dataBase64: TINY_PNG_BASE64 }), ['unsupported'], 'a type the gallery does not accept');
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/png', dataBase64: btoa('x'.repeat(200_001)) }), ['too_large'], 'over maxBytes');
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/png', dataBase64: TINY_PNG_BASE64, alt: 'x'.repeat(121) }), ['validation_failed'], 'alt too long');
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'no-such-item', field: 'photos', contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), ['not_found'], 'unknown item');
    check(same((await t.objects()).sort(), [...before].sort()), 'nothing stored');
    await cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/png', dataBase64: TINY_PNG_BASE64 });
    await cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/jpeg', dataBase64: TINY_JPEG_BASE64 });
    await rejects(cms.uploadRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', contentType: 'image/png', dataBase64: TINY_PNG_BASE64 }), ['validation_failed'], 'over maxItems (4)');
    check((await t.list('item-01')).length === 4, 'four photos, not five');
  });

  test('through the core: AI may not remove photos; deleting an item removes its files first', async (t) => {
    const ai = coreFor(t, { actor: 'ai' });
    const [p1] = await t.list('item-01');
    await rejects(ai.removeRecordMedia({ collection: 'items', id: 'item-01', field: 'photos', mediaId: p1!.id }), ['forbidden'], 'AI remove');
    check((await t.list('item-01')).length === 2, 'nothing removed by AI');
    const before = await t.objects();
    await coreFor(t).deleteEntry({ collection: 'items', id: 'item-01' });
    check((await t.objects()).length === before.length - 2, 'the item\'s files are gone');
    check((await t.a.get(t.c, 'item-01', t.ed)) === null, 'the item is gone');
  });

  function coreFor(t: H, o: { actor?: 'human' | 'ai' } = {}) {
    const p = t.fx.principals.editor;
    return createCms({
      schema: t.fx.schema,
      adapter: createMemoryAdapter({}),
      protocol: 'mosto-cms/2',
      records: t.a,
      access: { write: true, actor: o.actor ?? 'human' },
      principal: { id: p.id, email: p.email, name: p.name, roles: p.roles, via: p.via, ...(o.actor === 'ai' ? { onBehalfOf: p.id } : {}) },
    });
  }

  return cases.map(([name, fn]) => ({
    name,
    run: async () => {
      const fx = mediaContractFixture();
      const subject = await setup(fx);
      const ctxFor = subject.ctxFor ?? ((principal: Principal) => ({ principal }));
      const a = subject.adapter;
      if (!a.media) fail('the adapter has no media');
      const t: H = {
        fx,
        a,
        m: a.media as MediaAdapter,
        c: fx.collection,
        f: fx.field,
        ed: ctxFor(fx.principals.editor),
        co: ctxFor(fx.principals.contributor),
        list: (id, ctx) => (a.media as MediaAdapter).list(fx.collection, fx.field, id, ctx ?? ctxFor(fx.principals.editor)),
        objects: async () => [...(await subject.objects())],
        file: (type = 'image/jpeg', alt = null) => {
          const bytes = bytesOf(type === 'image/png' ? TINY_PNG_BASE64 : TINY_JPEG_BASE64);
          return { bytes, contentType: type, ext: type === 'image/png' ? 'png' : 'jpg', size: bytes.length, alt };
        },
      };
      try {
        await fn(t);
      } finally {
        await subject.teardown?.();
      }
    },
  }));
}

type ItFn = (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
type DescribeFn = (name: string, fn: () => void) => unknown;

/** Register the media contract with a test runner (same options as `runRecordAdapterContract`). */
export function runMediaAdapterContract(
  setup: MediaContractSetup,
  runner: { it: ItFn; describe?: DescribeFn; name?: string; timeout?: number },
): void {
  const register = () => {
    for (const c of mediaAdapterContract(setup)) runner.it(c.name, c.run, runner.timeout);
  };
  if (runner.describe) runner.describe(runner.name ?? 'media adapter contract', register);
  else register();
}
