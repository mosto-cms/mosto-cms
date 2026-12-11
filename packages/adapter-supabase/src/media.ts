/**
 * Photos of `gallery` fields on Supabase: a child table (one row per photo)
 * plus a Storage bucket (the files), both through the signed-in user's own
 * client, so the table's row-level security and the bucket's storage
 * policies decide. The order of steps is part of the contract:
 *
 * - upload: store the file, then insert its row at the end; when the row is
 *   refused, delete the file again (no orphan files).
 * - remove: delete the file FIRST, then the row. Storage policies usually
 *   check the parent record, and a file whose row is gone can no longer be
 *   found; a failure after the file is gone is `partial_failure`.
 * - reorder: one UPDATE per photo whose position changes (PostgREST cannot
 *   set different values on several rows in one request without a function
 *   in the database). Not atomic: if a step fails, the positions already
 *   changed are put back; if that fails too, `partial_failure`.
 */
import { CmsError, isCmsError, type Ctx, type FieldDef, type MediaAdapter, type MediaFile, type MediaItem, type RecordCollectionDef, type mediaHistoryDiff } from '@mosto-cms/core';
import type { AdapterOp, StoreErrorInfo } from './adapter.js';
import type { PostgrestClientLike, PostgrestErrorLike, PostgrestResponseLike, StorageBucketLike, StorageErrorLike, StorageResponseLike } from './client.js';
import type { ResolvedGallery, ResolvedMapping } from './mapping.js';
import { applyIn } from './postgrest.js';

type Row = Record<string, unknown>;

export type MediaHelpers = {
  name: string;
  mappingOf(c: RecordCollectionDef): ResolvedMapping;
  /** The record exists and the caller may read it (same client and scope as the record adapter). */
  visible(client: PostgrestClientLike, m: ResolvedMapping, recordId: string, ctx: Ctx, op: AdapterOp): Promise<boolean>;
  clientFor(ctx: Ctx, op: AdapterOp, m: ResolvedMapping): Promise<PostgrestClientLike>;
  run(p: PromiseLike<PostgrestResponseLike> | { then: unknown }, op: AdapterOp, m: ResolvedMapping): Promise<PostgrestResponseLike>;
  rowsOf(res: PostgrestResponseLike, op: AdapterOp, m: ResolvedMapping): Row[];
  storeError(e: PostgrestErrorLike | null, status: number | undefined, op: AdapterOp, m: ResolvedMapping): CmsError;
  report(error: unknown, info: StoreErrorInfo): void;
  /** The collection keeps a history (then a description change reads the old one first). */
  historyOn(m: ResolvedMapping): boolean;
  /** One history row after a successful photo action (never throws: a failure warns). */
  history(
    client: PostgrestClientLike,
    m: ResolvedMapping,
    field: string,
    recordId: string,
    ctx: Ctx,
    op: 'media_upload' | 'media_reorder' | 'media_alt' | 'media_remove',
    change: Parameters<typeof mediaHistoryDiff>[2],
  ): Promise<void>;
};

const INVALID_INPUT = new Set(['22P02', '22007', '22008', '22003', '22023']);
const PAGE = 1000;

/**
 * The object name of a new photo: `<folder><random uuid>.<ext>`. The
 * extension comes from the checked content type (never from the uploader's
 * file name), so a name can never carry a path or an executable extension.
 */
export function mediaObjectName(folder: string, ext: string, uuid: string = globalThis.crypto.randomUUID()): string {
  if (!/^[a-z0-9]{2,5}$/.test(ext)) throw new CmsError('bad_request', 'unsupported file extension');
  return `${folder}${uuid}.${ext}`;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f]/;

function safeFolder(folder: unknown): string {
  if (typeof folder !== 'string') throw new CmsError('internal', 'the gallery folder() must return a string');
  const f = folder.endsWith('/') ? folder : `${folder}/`;
  const bad = f.startsWith('/') || f.includes('\\') || f.split('/').slice(0, -1).some((s) => s === '' || s === '.' || s === '..') || CONTROL.test(f);
  if (bad || f.length > 512) throw new CmsError('internal', 'the gallery folder() returned an unsafe path');
  return f;
}

function defaultFolder(recordId: string): string {
  if (!recordId || recordId.length > 256 || /[/\\]/.test(recordId) || CONTROL.test(recordId) || recordId === '.' || recordId === '..') {
    throw new CmsError('not_found', 'no such entry');
  }
  return `${recordId}/`;
}

export function createSupabaseMedia(h: MediaHelpers): MediaAdapter {
  function galleryOf(c: RecordCollectionDef, field: FieldDef): { m: ResolvedMapping; g: ResolvedGallery; child: ResolvedMapping } {
    const m = h.mappingOf(c);
    const g = m.galleries.get(field.path);
    if (!g) throw new CmsError('unsupported', `"${field.path}" of "${c.key}" has no gallery mapping in the ${h.name} adapter`);
    // The child table, in the shape the shared error mapping expects.
    const child: ResolvedMapping = { ...m, table: g.table, columnOf: new Map(g.alt ? [[`${field.path}.alt`, g.alt]] : []) };
    return { m, g, child };
  }

  function bucketOf(client: PostgrestClientLike, g: ResolvedGallery, op: AdapterOp, m: ResolvedMapping): StorageBucketLike {
    const storage = client.storage;
    if (!storage || typeof storage.from !== 'function') {
      h.report(new Error('the client has no storage (pass a full supabase-js client for gallery mappings)'), { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the media adapter is misconfigured');
    }
    return storage.from(g.bucket);
  }

  function folderOf(g: ResolvedGallery, recordId: string, ctx: Ctx): string {
    return g.folder ? safeFolder(g.folder(recordId, ctx)) : defaultFolder(recordId);
  }

  function urlOf(bucket: StorageBucketLike, g: ResolvedGallery, path: string): string {
    if (g.url) return g.url(path);
    return bucket.getPublicUrl(path).data.publicUrl;
  }

  /** Storage failures → typed errors with a generic message; the raw error goes to onError. */
  function storageError(e: StorageErrorLike | null, op: AdapterOp, m: ResolvedMapping): CmsError {
    const code = String(e?.statusCode ?? e?.status ?? '');
    const msg = String(e?.message ?? '');
    let out: CmsError;
    if (code === '403' || /row-level security|unauthori[sz]ed|permission/i.test(msg)) out = new CmsError('forbidden', `you may not change these photos of "${m.key}"`);
    else if (code === '401' || /jwt|token/i.test(msg)) out = new CmsError('unauthorized', 'your session is not valid any more: sign in again');
    else if (code === '413' || /too large|maximum allowed size|payload/i.test(msg)) out = new CmsError('too_large', 'the storage refused the file size');
    else if (code === '415' || /mime type|content type/i.test(msg)) out = new CmsError('unsupported', 'the storage refused the file type');
    else if (code === '409' || /already exists|duplicate/i.test(msg)) out = new CmsError('conflict', 'a file with this name already exists');
    else if (code === '404' || /not found/i.test(msg)) out = new CmsError('not_found', 'the bucket or the file does not exist');
    else out = new CmsError('internal', 'the storage refused the request');
    h.report(e ?? new Error('storage answered with no error body'), { op, collection: m.key, code: code || undefined, returned: out.code });
    return out;
  }

  async function storage(p: PromiseLike<StorageResponseLike>, op: AdapterOp, m: ResolvedMapping): Promise<StorageResponseLike> {
    let res: StorageResponseLike;
    try {
      res = await p;
    } catch (err) {
      if (isCmsError(err)) throw err;
      h.report(err, { op, collection: m.key, returned: 'internal' });
      throw new CmsError('internal', 'the storage could not be reached');
    }
    if (res == null || typeof res !== 'object') throw new CmsError('internal', 'the storage gave an unexpected answer');
    return res;
  }

  /** The photo rows of one record, ordered (position, then id). A malformed id → not_found. */
  async function rows(client: PostgrestClientLike, g: ResolvedGallery, child: ResolvedMapping, recordId: string, op: AdapterOp): Promise<Row[]> {
    const cols = [g.id, g.foreignKey, g.file, g.order, ...(g.alt ? [g.alt] : [])].join(',');
    const b = client.from(g.table).select(cols).eq(g.foreignKey, recordId).order(g.order, { ascending: true }).order(g.id, { ascending: true }).limit(PAGE);
    const res = await h.run(b, op, child);
    if (res.error) {
      if (INVALID_INPUT.has(res.error.code ?? '')) throw new CmsError('not_found', `no entry "${recordId}" in "${child.key}"`);
      throw h.storeError(res.error, res.status, op, child);
    }
    return h.rowsOf(res, op, child);
  }

  const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '');

  function toItem(bucket: StorageBucketLike, g: ResolvedGallery, r: Row, position: number): MediaItem {
    const path = str(r[g.file]);
    const alt = g.alt ? r[g.alt] : null;
    return { id: str(r[g.id]), url: path ? urlOf(bucket, g, path) : '', alt: typeof alt === 'string' && alt ? alt : null, position };
  }

  /** Objects of a record's folder the caller can see (paths). */
  async function folderObjects(bucket: StorageBucketLike, folder: string, op: AdapterOp, m: ResolvedMapping): Promise<string[]> {
    const out: string[] = [];
    for (let offset = 0; offset < 20 * PAGE; offset += PAGE) {
      const res = await storage(bucket.list(folder.replace(/\/$/, ''), { limit: PAGE, offset }), op, m);
      if (res.error) throw storageError(res.error, op, m);
      const list = Array.isArray(res.data) ? (res.data as Array<{ name?: unknown; id?: unknown }>) : [];
      // Folders come back with id null: only files are removed.
      for (const o of list) if (typeof o?.name === 'string' && o.name && o.id != null) out.push(`${folder}${o.name}`);
      if (list.length < PAGE) break;
    }
    return out;
  }

  /** Delete objects; returns how many were actually deleted (the store skips what the caller may not delete). */
  async function removeObjects(bucket: StorageBucketLike, paths: string[], op: AdapterOp, m: ResolvedMapping): Promise<number> {
    let removed = 0;
    for (let i = 0; i < paths.length; i += PAGE) {
      const res = await storage(bucket.remove(paths.slice(i, i + PAGE)), op, m);
      if (res.error) {
        if (removed === 0) throw storageError(res.error, op, m);
        const cause = storageError(res.error, op, m);
        throw new CmsError('partial_failure', 'some files were deleted, then the storage refused the others', { done: ['some_files'], failed: ['files'], cause: cause.code });
      }
      removed += Array.isArray(res.data) ? res.data.length : 0;
    }
    return removed;
  }

  return {
    name: `${h.name}-media`,

    async list(c, field, recordId, ctx) {
      const { m, g, child } = galleryOf(c, field);
      const client = await h.clientFor(ctx, 'mediaList', m);
      const bucket = bucketOf(client, g, 'mediaList', m);
      return (await rows(client, g, child, recordId, 'mediaList')).map((r, i) => toItem(bucket, g, r, i));
    },

    async covers(c, field, recordIds, ctx) {
      const out: Record<string, MediaItem> = {};
      if (recordIds.length === 0) return out;
      const { m, g, child } = galleryOf(c, field);
      const client = await h.clientFor(ctx, 'mediaCovers', m);
      const bucket = bucketOf(client, g, 'mediaCovers', m);
      const cols = [g.id, g.foreignKey, g.file, g.order, ...(g.alt ? [g.alt] : [])].join(',');
      for (let i = 0; i < recordIds.length; i += 100) {
        const chunk = recordIds.slice(i, i + 100);
        // Every photo of the page's records, ordered; the first per record is its cover.
        const b = applyIn(client.from(g.table).select(cols), g.foreignKey, chunk)
          .order(g.foreignKey, { ascending: true })
          .order(g.order, { ascending: true })
          .order(g.id, { ascending: true })
          .limit(5000);
        const res = await h.run(b, 'mediaCovers', child);
        if (res.error) {
          if (INVALID_INPUT.has(res.error.code ?? '')) continue;
          throw h.storeError(res.error, res.status, 'mediaCovers', child);
        }
        for (const r of h.rowsOf(res, 'mediaCovers', child)) {
          const rid = str(r[g.foreignKey]);
          if (rid && !out[rid]) out[rid] = toItem(bucket, g, r, 0);
        }
      }
      return out;
    },

    async upload(c, field, recordId, file: MediaFile & { alt: string | null }, ctx) {
      const { m, g, child } = galleryOf(c, field);
      if (file.alt && !g.alt) throw new CmsError('unsupported', `the gallery "${field.path}" stores no descriptions`);
      const client = await h.clientFor(ctx, 'mediaUpload', m);
      const bucket = bucketOf(client, g, 'mediaUpload', m);
      // The parent first: a record the caller cannot see gets no files (not_found, as for the record itself).
      if (!(await h.visible(client, m, recordId, ctx, 'mediaUpload'))) throw new CmsError('not_found', `no entry "${recordId}" in "${m.key}"`);
      const current = await rows(client, g, child, recordId, 'mediaUpload');
      if (g.maxItems !== null && current.length >= g.maxItems) {
        throw new CmsError('validation_failed', `"${field.path}" holds at most ${g.maxItems} photos`, {
          collection: c.key,
          issues: [{ path: field.path, code: 'max_items', message: `more than ${g.maxItems} items` }],
        });
      }
      const path = mediaObjectName(folderOf(g, recordId, ctx), file.ext);
      // 1. The file. A refusal here leaves nothing behind.
      const up = await storage(bucket.upload(path, file.bytes, { contentType: file.contentType, upsert: false, cacheControl: '31536000' }), 'mediaUpload', m);
      if (up.error) throw storageError(up.error, 'mediaUpload', m);
      // 2. Its row, at the end.
      const position = current.reduce((max, r) => Math.max(max, Number(r[g.order]) + 1 || 0), 0);
      const row: Row = { [g.foreignKey]: recordId, [g.file]: path, [g.order]: position };
      if (g.alt) row[g.alt] = file.alt;
      const cols = [g.id, g.foreignKey, g.file, g.order, ...(g.alt ? [g.alt] : [])].join(',');
      let failure: CmsError | null = null;
      let saved: Row | undefined;
      try {
        const res = await h.run(client.from(g.table).insert(row).select(cols).single(), 'mediaUpload', child);
        if (res.error) failure = h.storeError(res.error, res.status, 'mediaUpload', child);
        else saved = h.rowsOf(res, 'mediaUpload', child)[0];
        if (!failure && !saved) failure = new CmsError('internal', 'the database gave an unexpected answer');
      } catch (err) {
        failure = isCmsError(err) ? err : new CmsError('internal', 'the database could not be reached');
      }
      if (failure) {
        // 3. Compensation: the row was refused, so the file goes too.
        let cleaned: boolean;
        try {
          cleaned = (await removeObjects(bucket, [path], 'mediaUpload', m)) === 1;
        } catch {
          cleaned = false;
        }
        if (!cleaned) {
          h.report(new Error('a photo row was refused and its file could not be removed (orphan file)'), { op: 'mediaUpload', collection: m.key, returned: 'partial_failure' });
          throw new CmsError('partial_failure', 'the photo was refused, and its file could not be removed from the storage', {
            done: ['file'],
            failed: ['row', 'cleanup'],
            cause: failure.code,
          });
        }
        throw failure;
      }
      const item = toItem(bucket, g, saved as Row, current.length);
      await h.history(client, m, field.path, recordId, ctx, 'media_upload', { ids: [item.id], altAfter: item.alt });
      return item;
    },

    async reorder(c, field, recordId, ids, ctx) {
      const { m, g, child } = galleryOf(c, field);
      const client = await h.clientFor(ctx, 'mediaReorder', m);
      const current = await rows(client, g, child, recordId, 'mediaReorder');
      const byId = new Map(current.map((r) => [str(r[g.id]), r]));
      if (ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every((x) => byId.has(x))) {
        throw new CmsError('conflict', 'the photos changed since they were read: reload them', { reason: 'media_changed', current: [...byId.keys()] });
      }
      const done: Array<{ id: string; was: unknown }> = [];
      const setPosition = async (id: string, position: number): Promise<CmsError | null> => {
        const b = client.from(g.table).update({ [g.order]: position }).eq(g.id, id).eq(g.foreignKey, recordId).select(g.id);
        const res = await h.run(b, 'mediaReorder', child);
        if (res.error) return h.storeError(res.error, res.status, 'mediaReorder', child);
        // Zero rows: row-level security refused it (the row was visible a moment ago), or it is gone.
        if (h.rowsOf(res, 'mediaReorder', child).length === 0) return new CmsError('forbidden', `you may not reorder the photos of entry "${recordId}"`, { id: recordId });
        return null;
      };
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i] as string;
        const was = (byId.get(id) as Row)[g.order];
        if (Number(was) === i) continue;
        let err: CmsError | null;
        try {
          err = await setPosition(id, i);
        } catch (e) {
          err = isCmsError(e) ? e : new CmsError('internal', 'the database could not be reached');
        }
        if (!err) {
          done.push({ id, was });
          continue;
        }
        // Put back what was already changed, newest first.
        let restored = true;
        for (const d of [...done].reverse()) {
          try {
            if (await setPosition(d.id, Number(d.was))) restored = false;
          } catch {
            restored = false;
          }
        }
        if (!restored) {
          throw new CmsError('partial_failure', 'the new order was saved only in part and could not be put back: reload the photos', {
            done: ['some_positions'],
            failed: ['positions'],
            cause: err.code,
          });
        }
        throw err;
      }
      if (done.length > 0) await h.history(client, m, field.path, recordId, ctx, 'media_reorder', { ids, orderBefore: current.map((r) => str(r[g.id])), orderAfter: ids });
    },

    async update(c, field, recordId, mediaId, patch, ctx) {
      const { m, g, child } = galleryOf(c, field);
      if (!g.alt) throw new CmsError('unsupported', `the gallery "${field.path}" stores no descriptions`);
      const client = await h.clientFor(ctx, 'mediaUpdate', m);
      // History: the description before (one read, only when the collection keeps a history).
      const was = h.historyOn(m) ? (await rows(client, g, child, recordId, 'mediaUpdate')).find((r) => str(r[g.id]) === mediaId) : undefined;
      const b = client.from(g.table).update({ [g.alt]: patch.alt }).eq(g.id, mediaId).eq(g.foreignKey, recordId).select(g.id);
      const res = await h.run(b, 'mediaUpdate', child);
      if (res.error) {
        if (INVALID_INPUT.has(res.error.code ?? '') && res.error.code !== '22001') throw new CmsError('not_found', `no photo "${mediaId}"`);
        throw h.storeError(res.error, res.status, 'mediaUpdate', child);
      }
      if (h.rowsOf(res, 'mediaUpdate', child).length === 0) {
        const visible = (await rows(client, g, child, recordId, 'mediaUpdate')).some((r) => str(r[g.id]) === mediaId);
        throw visible
          ? new CmsError('forbidden', `you may not change the photos of entry "${recordId}"`, { id: recordId })
          : new CmsError('not_found', `no photo "${mediaId}" in entry "${recordId}"`);
      }
      const before = was && g.alt ? was[g.alt] : null;
      await h.history(client, m, field.path, recordId, ctx, 'media_alt', { ids: [mediaId], altBefore: typeof before === 'string' ? before : null, altAfter: patch.alt });
    },

    async remove(c, field, recordId, mediaId, ctx) {
      const { m, g, child } = galleryOf(c, field);
      const client = await h.clientFor(ctx, 'mediaRemove', m);
      const bucket = bucketOf(client, g, 'mediaRemove', m);
      const found = (await rows(client, g, child, recordId, 'mediaRemove')).find((r) => str(r[g.id]) === mediaId);
      if (!found) throw new CmsError('not_found', `no photo "${mediaId}" in entry "${recordId}"`);
      const path = str(found[g.file]);
      // 1. The file FIRST.
      let fileRemoved = false;
      if (path) {
        fileRemoved = (await removeObjects(bucket, [path], 'mediaRemove', m)) === 1;
        if (!fileRemoved) {
          // Nothing deleted: refused by the storage policy, or the file is already missing.
          const visible = (await folderObjects(bucket, path.slice(0, path.lastIndexOf('/') + 1), 'mediaRemove', m)).includes(path);
          if (visible) throw new CmsError('forbidden', `you may not delete the photos of entry "${recordId}"`, { id: recordId });
        }
      }
      // 2. Then the row.
      let err: CmsError | null = null;
      try {
        const res = await h.run(client.from(g.table).delete().eq(g.id, mediaId).eq(g.foreignKey, recordId).select(g.id), 'mediaRemove', child);
        if (res.error) err = h.storeError(res.error, res.status, 'mediaRemove', child);
        else if (h.rowsOf(res, 'mediaRemove', child).length === 0) err = new CmsError('forbidden', `you may not delete the photos of entry "${recordId}"`, { id: recordId });
      } catch (e) {
        err = isCmsError(e) ? e : new CmsError('internal', 'the database could not be reached');
      }
      if (err) {
        if (!fileRemoved) throw err;
        h.report(new Error('a photo file was deleted but its row was not'), { op: 'mediaRemove', collection: m.key, returned: 'partial_failure' });
        throw new CmsError('partial_failure', 'the photo file was deleted, but the photo is still listed: reload, then delete it again', {
          done: ['file'],
          failed: ['row'],
          cause: err.code,
        });
      }
      const alt = g.alt ? found[g.alt] : null;
      await h.history(client, m, field.path, recordId, ctx, 'media_remove', { ids: [mediaId], altBefore: typeof alt === 'string' ? alt : null });
    },

    async clear(c, field, recordId, ctx) {
      const { m, g, child } = galleryOf(c, field);
      const client = await h.clientFor(ctx, 'mediaClear', m);
      const bucket = bucketOf(client, g, 'mediaClear', m);
      if (!(await h.visible(client, m, recordId, ctx, 'mediaClear'))) throw new CmsError('not_found', `no entry "${recordId}" in "${m.key}"`);
      const list = await rows(client, g, child, recordId, 'mediaClear');
      const folder = folderOf(g, recordId, ctx);
      const visible = g.clearFolder ? await folderObjects(bucket, folder, 'mediaClear', m) : [];
      const paths = [...new Set([...list.map((r) => str(r[g.file])).filter(Boolean), ...visible])];
      if (paths.length === 0 && list.length === 0) return { removed: 0 };
      const removed = paths.length > 0 ? await removeObjects(bucket, paths, 'mediaClear', m) : 0;
      if (removed === 0 && paths.length > 0) {
        // Nothing could be deleted although the gallery has files: refused by the storage
        // policy (a gallery whose rows all point to missing files also lands here: delete
        // those photos one by one first).
        throw new CmsError('forbidden', `you may not delete the photos of entry "${recordId}"`, { id: recordId });
      }
      if (removed > 0 && removed < visible.length) {
        throw new CmsError('partial_failure', 'only some files of the entry could be deleted', { done: ['some_files'], failed: ['files'], removed });
      }
      // Then the rows (most schemas also cascade them with the record).
      if (list.length > 0) {
        const res = await h.run(client.from(g.table).delete().eq(g.foreignKey, recordId).select(g.id), 'mediaClear', child);
        if (res.error || h.rowsOf(res, 'mediaClear', child).length === 0) {
          const cause = res.error ? h.storeError(res.error, res.status, 'mediaClear', child).code : 'forbidden';
          throw new CmsError('partial_failure', 'the files were deleted, but the photo rows were not', { done: ['files'], failed: ['rows'], removed, cause });
        }
      }
      return { removed };
    },
  };
}
