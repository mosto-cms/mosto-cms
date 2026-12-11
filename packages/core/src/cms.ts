/**
 * The mosto-cms operations over a schema, a content adapter and (v2) a record
 * adapter.
 *
 * `createCms()` is the engine every channel shares. It is stateless between
 * calls (safe for serverless): `publish` receives the full list of changes and
 * applies them in one atomic commit, each one checked against the fence.
 *
 * Protocol versions: a client that speaks `mosto-cms/2` (header
 * `X-Mosto-Protocol: mosto-cms/2`, see `negotiateProtocol`) also sees record
 * collections and their operations. Every other client gets `mosto-cms/1`,
 * where record collections do not exist and file collections behave exactly
 * as before.
 */
import type { ContentAdapter, FileChange, HistoryEntry } from './adapter.js';
import { CmsError, toCmsError } from './errors.js';
import {
  entryId,
  findEntry,
  parseCollectionFile,
  serializeCollectionFile,
  type CollectionDoc,
} from './entries.js';
import { getByPath, jsonEqual, setByPath } from './paths.js';
import {
  fenceValues,
  normalizeQuery,
  recordTitle,
  validateRecordValues,
  type BulkItem,
  type BulkItemResult,
  type BulkResult,
  type MediaAdapter,
  type MediaItem,
  type Ctx,
  type Principal,
  type QueryInput,
  type RecordAdapter,
  type RecordEntry,
  type RecordHistoryEntry,
  type RecordRights,
  type RecordWriteEvent,
  type ValueIssue,
  type Values,
} from './records.js';
import {
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  HISTORY_OPS,
  readStoredHistoryValue,
  type RecordHistoryChange,
  type RecordHistoryOp,
  type RecordWarning,
  type WriteAudit,
} from './record-history.js';
import {
  getCollection,
  isFileCollection,
  isRecordCollection,
  MAX_BULK_ITEMS,
  mediaConfig,
  recordBulkConfig,
  recordListConfig,
  resolveField,
  SCHEMA_VERSION,
  validateSchema,
  type CollectionDef,
  type CollectionRoles,
  type FieldDef,
  type FileCollectionDef,
  type MostoCmsSchema,
  type NormalizedBulkConfig,
  type NormalizedListConfig,
  type RecordCollectionDef,
  type RecordPreviewConfig,
  type RecordStatusMapping,
  type ResolvedField,
} from './schema.js';
import { validateValue, type FieldValue } from './values.js';
import { checkMediaAlt, checkMediaFile, galleryOptions, normalizeMediaItems } from './record-media.js';

export const PROTOCOL_VERSION = 'mosto-cms/1';
export const PROTOCOL_VERSION_2 = 'mosto-cms/2';
export const PROTOCOL_VERSIONS = [PROTOCOL_VERSION, PROTOCOL_VERSION_2] as const;
export type ProtocolVersion = (typeof PROTOCOL_VERSIONS)[number];

/** Request header a client uses to say which protocol versions it speaks. */
export const PROTOCOL_HEADER = 'X-Mosto-Protocol';

/**
 * The protocol version to answer with, from the client's `X-Mosto-Protocol`
 * header: a comma-separated list of versions it speaks (`mosto-cms/2`, or
 * `mosto-cms/2, mosto-cms/1`). The highest known version wins; an absent,
 * empty or unknown value is `mosto-cms/1`, the behaviour of every client that
 * predates v2.
 */
export function negotiateProtocol(header: string | null | undefined): ProtocolVersion {
  const offered = String(header ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase());
  return offered.includes(PROTOCOL_VERSION_2) ? PROTOCOL_VERSION_2 : PROTOCOL_VERSION;
}

export type Access = {
  /** Write operations allowed (publish, uploadAsset, revert). Default true. */
  write?: boolean;
  /** Collections this caller may see and change. Default: all. */
  collections?: string[];
  /** Who is acting. `ai` cannot write fields marked `ai.locked`. Default `human`. */
  actor?: 'human' | 'ai';
};

export type Change = {
  collection: string;
  id: string;
  path: string;
  value: FieldValue;
  /** Optional: the value the caller saw. If the field changed since, `conflict`. */
  before?: FieldValue;
};

export type ChangeResult = {
  collection: string;
  id: string;
  path: string;
  kind: ResolvedField['kind'];
  before: FieldValue | null;
  after: FieldValue;
  changed: boolean;
};

export type CmsOptions = {
  schema: MostoCmsSchema;
  adapter: ContentAdapter;
  access?: Access;
  /** Commit author for writes (e.g. the signed-in editor). */
  author?: { name: string; email: string };
  /** Random source for upload names (tests). */
  randomId?: () => string;
  /** The protocol version negotiated with the client. Default `mosto-cms/1`. */
  protocol?: ProtocolVersion;
  /** Storage of record collections (v2). Without it, record collections are hidden. */
  records?: RecordAdapter;
  /**
   * The caller, passed to the record adapter. Default: built from `author`
   * and `access` (no roles, via `editor-session`). Its `access` is always
   * replaced by the effective access of this Cms.
   */
  principal?: Omit<Principal, 'access'> & { access?: Access };
  /** The incoming request, passed to the record adapter. */
  request?: Request;
  /**
   * Called after every successful record write (create, update, delete), so
   * the host can expire its caches. A failure is logged, the write stays a success.
   */
  revalidate?: (event: RecordWriteEvent) => void | Promise<void>;
};

/** What a record collection lets this caller do. */
export type RecordCapabilities = {
  query: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
  history: boolean;
  /** Entries come with per-row rights (`withPermissions`): the schema opts in (`rowRights`) and the adapter can tell. */
  permissions: boolean;
  /** `updateEntries`: the schema declares bulk changes and the caller may write. */
  bulkUpdate: boolean;
  /** `deleteEntries`: the schema allows bulk delete and the caller may delete (never AI). */
  bulkDelete: boolean;
  /** The record adapter stores photos: `gallery` fields can be read and changed (with `update`). */
  media: boolean;
};

export type DescribeResult = {
  protocol: ProtocolVersion;
  schemaVersion: number;
  site: MostoCmsSchema['site'] | null;
  locales: string[];
  defaultLocale: string;
  collections: Array<{
    key: string;
    /** `mosto-cms/2` only. */
    storage?: 'file' | 'records';
    type: 'single' | 'list';
    label: CollectionDef['label'];
    fields: number;
    /** `mosto-cms/2`, record collections only. */
    capabilities?: RecordCapabilities;
  }>;
  /** `records` is reported to `mosto-cms/2` clients only. */
  capabilities: { history: boolean; revert: boolean; uploadAsset: boolean; records?: boolean };
  /** Upload limits, so a client can check a file before sending it. */
  media: { publicPath: string; maxBytes: number; accept: string[] };
  /** `roles` is reported to `mosto-cms/2` clients only. */
  access: { write: boolean; collections: string[] | 'all'; actor: 'human' | 'ai'; roles?: string[] };
  operations: string[];
};

/** `listEditableFields` item of a file collection. */
export type FileCollectionInfo = {
  key: string;
  /** `mosto-cms/2` only. */
  storage?: 'file';
  type: FileCollectionDef['type'];
  label: CollectionDef['label'];
  idField: string;
  file: string;
  fields: FieldDef[];
};

/** `listEditableFields` item of a record collection (`mosto-cms/2` only). */
export type RecordCollectionInfo = {
  key: string;
  storage: 'records';
  type: 'list';
  label: CollectionDef['label'];
  description?: CollectionDef['label'];
  idField?: string;
  titleField?: string;
  fields: FieldDef[];
  list: NormalizedListConfig;
  status?: RecordStatusMapping;
  /** Bulk changes this collection declares (absent: none). */
  bulk?: NormalizedBulkConfig;
  /** Link template of an entry on the public site. */
  preview?: RecordPreviewConfig;
  capabilities: RecordCapabilities;
};

export const RECORD_OPERATIONS = [
  'queryEntries',
  'getEntry',
  'createEntry',
  'updateEntry',
  'deleteEntry',
  'entryHistory',
  'updateEntries',
  'deleteEntries',
  'uploadRecordMedia',
  'reorderRecordMedia',
  'updateRecordMedia',
  'removeRecordMedia',
] as const;

export const OPERATIONS = [
  'describe',
  'listEditableFields',
  'listEntries',
  'getField',
  'previewChange',
  'publish',
  'uploadAsset',
  'history',
  'revert',
] as const;

/** Operations of `mosto-cms/2`: every v1 operation plus the record operations. */
export const OPERATIONS_V2 = [...OPERATIONS, ...RECORD_OPERATIONS] as const;

export type OperationName = (typeof OPERATIONS_V2)[number];

/** The operations a client of `protocol` may call. */
export function operationsFor(protocol: ProtocolVersion): readonly OperationName[] {
  return protocol === PROTOCOL_VERSION_2 ? OPERATIONS_V2 : OPERATIONS;
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'asset'
  );
}

function defaultRandomId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

type Loaded = { collection: FileCollectionDef; doc: CollectionDoc; revision: string };

export type Cms = ReturnType<typeof createCms>;

export function createCms(options: CmsOptions) {
  const schema = validateSchema(options.schema);
  const { adapter } = options;
  const access = {
    write: options.access?.write ?? true,
    collections: options.access?.collections ?? null,
    actor: options.access?.actor ?? 'human',
  };
  const randomId = options.randomId ?? defaultRandomId;
  const defaultLocale = schema.defaultLocale ?? (schema.locales[0] as string);
  const protocol: ProtocolVersion = options.protocol === PROTOCOL_VERSION_2 ? PROTOCOL_VERSION_2 : PROTOCOL_VERSION;
  const v2 = protocol === PROTOCOL_VERSION_2;
  const records = options.records ?? null;
  const media: MediaAdapter | null = records?.media ?? null;
  const principal: Principal = {
    ...(options.principal ?? {
      id: options.author?.email ?? 'anonymous',
      email: options.author?.email ?? '',
      name: options.author?.name ?? '',
      roles: [],
      via: 'editor-session' as const,
    }),
    access: {
      write: access.write,
      actor: access.actor,
      ...(access.collections ? { collections: [...access.collections] } : {}),
    },
  };
  const roles = new Set(principal.roles);

  /* ------------------------------ guards ------------------------------ */

  /** In this caller's collection scope (the key's or the host's `collections`). */
  function inScope(c: CollectionDef): boolean {
    return access.collections == null || access.collections.includes(c.key);
  }

  /** Bulk delete is offered and, when it names roles, the caller holds one of them. */
  function bulkDeleteAllowed(bulk: NormalizedBulkConfig | null): boolean {
    if (!bulk?.delete) return false;
    return !bulk.deleteRoles || bulk.deleteRoles.some((r) => roles.has(r));
  }

  function roleAllows(c: CollectionDef, op: keyof CollectionRoles): boolean {
    if (!isRecordCollection(c)) return true;
    const allowed = c.roles?.[op];
    return !allowed || allowed.some((r) => roles.has(r));
  }

  /**
   * Whether the collection exists for this client at all. Record collections
   * exist only for `mosto-cms/2` clients and only when a record adapter is set:
   * a `mosto-cms/1` client never learns about them.
   */
  function exists(c: CollectionDef): boolean {
    return !isRecordCollection(c) || (v2 && records != null);
  }

  /** Listed by describe/listEditableFields. */
  function visible(c: CollectionDef): boolean {
    return exists(c) && inScope(c) && roleAllows(c, 'read');
  }

  function collectionOrThrow(key: string): CollectionDef {
    const c = getCollection(schema, key);
    if (!c || !exists(c)) throw new CmsError('not_found', `unknown collection "${key}"`);
    if (!inScope(c)) {
      throw new CmsError('forbidden', `collection "${key}" is outside this key's scope`);
    }
    if (!roleAllows(c, 'read')) {
      throw new CmsError('forbidden', `your role may not read "${key}"`, { reason: 'role' });
    }
    return c;
  }

  /** File-collection operations (getField, publish…) on a record collection: unsupported. */
  function fileCollectionOrThrow(key: string): FileCollectionDef {
    const c = collectionOrThrow(key);
    if (isRecordCollection(c)) {
      throw new CmsError('unsupported', `"${key}" is a record collection: use queryEntries, getEntry, createEntry, updateEntry, deleteEntry`, {
        storage: 'records',
      });
    }
    return c;
  }

  function recordCollectionOrThrow(key: string): { c: RecordCollectionDef; store: RecordAdapter } {
    const c = collectionOrThrow(key);
    if (!isRecordCollection(c)) {
      throw new CmsError('unsupported', `"${key}" is a file collection: use listEntries, getField, publish`, { storage: 'file' });
    }
    return { c, store: records as RecordAdapter };
  }

  function requireWrite(): void {
    if (!access.write) throw new CmsError('forbidden', 'this key is read-only');
  }

  /** The fence: resolve a path or refuse it. */
  function fieldOrThrow(c: CollectionDef, path: string, forWrite: boolean): ResolvedField {
    const field = resolveField(c, path);
    if (!field) {
      throw new CmsError(
        'field_not_editable',
        `"${path}" is not an editable field of "${c.key}"`,
        { collection: c.key, path },
      );
    }
    if (forWrite && access.actor === 'ai' && field.ai?.locked) {
      throw new CmsError('field_not_editable', `"${path}" of "${c.key}" is locked for AI`, {
        collection: c.key,
        path,
        reason: 'ai_locked',
      });
    }
    return field;
  }

  async function load(c: FileCollectionDef, at?: string): Promise<Loaded> {
    const file = await adapter.readFile(c.file, at ? { at } : undefined);
    if (!file) throw new CmsError('not_found', `content file "${c.file}" not found`);
    return { collection: c, doc: parseCollectionFile(c, file.text), revision: file.revision };
  }

  function recordCapabilities(c: RecordCollectionDef): RecordCapabilities {
    const write = access.write && roleAllows(c, 'write');
    // AI never deletes, whatever its scope.
    const del = write && roleAllows(c, 'delete') && access.actor !== 'ai';
    const bulk = recordBulkConfig(c);
    return {
      query: true,
      create: write,
      update: write,
      delete: del,
      history: typeof records?.history === 'function' && (records.hasHistory?.(c) ?? true),
      permissions: c.rowRights === true && typeof records?.permissions === 'function',
      bulkUpdate: write && Boolean(bulk && (bulk.status || bulk.fields.length > 0)),
      bulkDelete: del && bulkDeleteAllowed(bulk),
      media: media != null,
    };
  }

  /* ---------------------------- operations ---------------------------- */

  function describe(): DescribeResult {
    const media = mediaConfig(schema);
    if (!v2) {
      // mosto-cms/1: exactly the answer of every version before record collections.
      return {
        protocol,
        schemaVersion: SCHEMA_VERSION,
        site: schema.site ?? null,
        locales: schema.locales,
        defaultLocale,
        collections: schema.collections.filter(visible).filter(isFileCollection).map((c) => ({
          key: c.key,
          type: c.type,
          label: c.label,
          fields: c.fields.length,
        })),
        capabilities: {
          history: typeof adapter.history === 'function',
          revert: typeof adapter.history === 'function' && typeof adapter.getRevision === 'function',
          uploadAsset: access.write,
        },
        media: { publicPath: media.publicPath, maxBytes: media.maxBytes, accept: media.accept },
        access: {
          write: access.write,
          collections: access.collections ?? 'all',
          actor: access.actor,
        },
        operations: [...OPERATIONS],
      };
    }
    return {
      protocol,
      schemaVersion: schema.version,
      site: schema.site ?? null,
      locales: schema.locales,
      defaultLocale,
      collections: schema.collections.filter(visible).map((c) =>
        isRecordCollection(c)
          ? { key: c.key, storage: 'records', type: 'list', label: c.label, fields: c.fields.length, capabilities: recordCapabilities(c) }
          : { key: c.key, storage: 'file', type: c.type, label: c.label, fields: c.fields.length },
      ),
      capabilities: {
        history: typeof adapter.history === 'function',
        revert: typeof adapter.history === 'function' && typeof adapter.getRevision === 'function',
        uploadAsset: access.write,
        records: records != null,
      },
      media: { publicPath: media.publicPath, maxBytes: media.maxBytes, accept: media.accept },
      access: {
        write: access.write,
        collections: access.collections ?? 'all',
        actor: access.actor,
        roles: [...roles],
      },
      operations: [...OPERATIONS_V2],
    };
  }

  function listEditableFields(input: { collection?: string } = {}): Array<FileCollectionInfo | RecordCollectionInfo> {
    const cols = input.collection
      ? [collectionOrThrow(input.collection)]
      : schema.collections.filter(visible);
    return cols.map((c): FileCollectionInfo | RecordCollectionInfo => {
      if (isRecordCollection(c)) {
        return {
          key: c.key,
          storage: 'records',
          type: 'list',
          label: c.label,
          ...(c.description ? { description: c.description } : {}),
          ...(c.idField ? { idField: c.idField } : {}),
          ...(c.titleField ? { titleField: c.titleField } : {}),
          fields: c.fields,
          list: recordListConfig(c),
          ...(c.status ? { status: c.status } : {}),
          ...(recordBulkConfig(c) ? { bulk: recordBulkConfig(c) as NormalizedBulkConfig } : {}),
          ...(c.preview ? { preview: { url: c.preview.url } } : {}),
          capabilities: recordCapabilities(c),
        };
      }
      return {
        key: c.key,
        ...(v2 ? { storage: 'file' as const } : {}),
        type: c.type,
        label: c.label,
        idField: c.idField,
        file: c.file,
        fields: c.fields,
      };
    });
  }

  async function listEntries(input: { collection: string; locale?: string }): Promise<
    Array<{ id: string; title: string }>
  > {
    const c = fileCollectionOrThrow(input.collection);
    const locale = input.locale ?? defaultLocale;
    const { doc } = await load(c);
    return doc.entries.map((e) => {
      const id = entryId(c, e);
      let title: unknown;
      if (c.titleField) {
        title = getByPath(e, c.titleField.replace(/\{locale\}/g, locale));
      }
      if (typeof title !== 'string' || !title) {
        const loc = e[locale] as Record<string, unknown> | undefined;
        title = [loc?.name, loc?.title, e.name, e.title, e.shortName].find(
          (v) => typeof v === 'string' && v,
        );
      }
      return { id, title: typeof title === 'string' && title ? title : id };
    });
  }

  async function getField(input: { collection: string; id: string; path?: string }): Promise<
    | { collection: string; id: string; path: string; kind: ResolvedField['kind']; value: FieldValue | null; revision: string }
    | { collection: string; id: string; revision: string; fields: Record<string, FieldValue | null> }
  > {
    const c = fileCollectionOrThrow(input.collection);
    if (input.path != null) {
      const field = fieldOrThrow(c, input.path, false);
      const { doc, revision } = await load(c);
      const value = getByPath(findEntry(c, doc, input.id), input.path);
      return {
        collection: c.key,
        id: input.id,
        path: input.path,
        kind: field.kind,
        value: (value ?? null) as FieldValue | null,
        revision,
      };
    }
    const { doc, revision } = await load(c);
    const entry = findEntry(c, doc, input.id);
    const fields: Record<string, FieldValue | null> = {};
    for (const f of c.fields) fields[f.path] = (getByPath(entry, f.path) ?? null) as FieldValue | null;
    return { collection: c.key, id: input.id, revision, fields };
  }

  /** Apply changes to freshly loaded docs (in memory). Shared by preview and publish. */
  async function applyChanges(changes: Change[], ignoreBefore = false): Promise<{
    results: ChangeResult[];
    loaded: Map<string, Loaded>;
    /** Changes whose `before` no longer matched because the field already holds the new value. */
    alreadyApplied: number;
  }> {
    if (changes.length === 0) throw new CmsError('bad_request', 'no changes given');
    const seen = new Set<string>();
    const loaded = new Map<string, Loaded>();
    const results: ChangeResult[] = [];
    let alreadyApplied = 0;

    for (const ch of changes) {
      const c = fileCollectionOrThrow(ch.collection);
      const field = fieldOrThrow(c, ch.path, true);
      validateValue(field, ch.value);
      const key = `${c.key}:${ch.id}:${ch.path}`;
      if (seen.has(key)) throw new CmsError('bad_request', `duplicate change for ${key}`);
      seen.add(key);

      let l = loaded.get(c.file);
      if (!l) {
        l = await load(c);
        loaded.set(c.file, l);
      }
      const entry = findEntry(c, l.doc, ch.id);
      const current = getByPath(entry, ch.path);
      if (!ignoreBefore && ch.before !== undefined && !jsonEqual(current, ch.before)) {
        // The field already holds the requested value: the same publish landed
        // before (a retry after a lost answer) or someone made the same edit.
        // Nothing to write and nothing to refuse, so retries are idempotent.
        if (jsonEqual(current, ch.value)) {
          alreadyApplied++;
          results.push({
            collection: c.key,
            id: ch.id,
            path: ch.path,
            kind: field.kind,
            before: (current ?? null) as FieldValue | null,
            after: ch.value,
            changed: false,
          });
          continue;
        }
        throw new CmsError('conflict', `${key} changed since it was read`, {
          field: key,
          expected: ch.before,
          current: current ?? null,
        });
      }
      setByPath(entry, ch.path, ch.value);
      results.push({
        collection: c.key,
        id: ch.id,
        path: ch.path,
        kind: field.kind,
        before: (current ?? null) as FieldValue | null,
        after: ch.value,
        changed: !jsonEqual(current, ch.value),
      });
    }
    return { results, loaded, alreadyApplied };
  }

  async function previewChange(input: { changes: Change[] }): Promise<{
    changes: ChangeResult[];
    revisions: Record<string, string>;
  }> {
    const { results, loaded } = await applyChanges(input.changes);
    return {
      changes: results,
      revisions: Object.fromEntries([...loaded].map(([file, l]) => [file, l.revision])),
    };
  }

  async function publish(input: {
    message?: string;
    changes: Change[];
    /** Strict mode: each file must still be at this revision (as returned by previewChange). */
    baseRevisions?: Record<string, string>;
  }): Promise<{
    published: boolean;
    /** True when nothing was committed because every change was already live (e.g. a retry). */
    alreadyPublished?: boolean;
    revision: string | null;
    url?: string;
    files: string[];
    changes: ChangeResult[];
  }> {
    requireWrite();
    const message = (input.message ?? '').trim() || 'Update content via Mosto CMS';

    const attempt = async () => {
      const { results, loaded, alreadyApplied } = await applyChanges(input.changes);
      const files: FileChange[] = [];
      for (const [file, l] of loaded) {
        const strict = input.baseRevisions?.[file];
        if (strict !== undefined && strict !== l.revision) {
          throw new CmsError('conflict', `${file} changed since revision ${strict}`, {
            file,
            expected: strict,
            current: l.revision,
          });
        }
        const touched = results.some((r) => r.changed && (getCollection(schema, r.collection) as FileCollectionDef | undefined)?.file === file);
        if (!touched) continue;
        files.push({
          path: file,
          content: { encoding: 'utf8', data: serializeCollectionFile(l.doc) },
          baseRevision: l.revision,
        });
      }
      if (files.length === 0) {
        return {
          published: false,
          ...(alreadyApplied > 0 ? { alreadyPublished: true } : {}),
          revision: null,
          files: [],
          changes: results,
        };
      }
      const commit = await adapter.commit({
        message: message.slice(0, 200),
        files,
        ...(options.author ? { author: options.author } : {}),
      });
      return {
        published: true,
        revision: commit.revision,
        ...(commit.url ? { url: commit.url } : {}),
        files: files.map((f) => f.path),
        changes: results,
      };
    };

    try {
      return await attempt();
    } catch (err) {
      // A concurrent write to the same file between our read and our commit:
      // retry once on fresh content. Field-level `before` checks still apply,
      // so we never overwrite a field someone else changed.
      if (err instanceof CmsError && err.code === 'conflict' && !err.details?.field && !input.baseRevisions) {
        return attempt();
      }
      throw err;
    }
  }

  async function uploadAsset(input: {
    filename: string;
    contentType: string;
    dataBase64: string;
    /** Optional target field, to apply its `accept` list. */
    field?: { collection: string; path: string };
  }): Promise<{ path: string; file: string; bytes: number; revision: string }> {
    requireWrite();
    const media = mediaConfig(schema);
    const type = String(input.contentType || '').toLowerCase().trim();
    let accept = media.accept;
    if (input.field) {
      const c = collectionOrThrow(input.field.collection);
      const f = fieldOrThrow(c, input.field.path, true);
      if (f.kind !== 'image' && f.kind !== 'video' && f.kind !== 'imageList') {
        throw new CmsError('invalid_value', `field "${f.path}" does not hold media`);
      }
      if (f.accept) accept = f.accept;
    }
    const ext = EXT_BY_TYPE[type];
    if (!ext || !accept.includes(type)) {
      throw new CmsError('unsupported', `unsupported file type "${input.contentType}"`, {
        accept,
      });
    }
    const base64 = String(input.dataBase64 || '').replace(/^data:[^;,]+;base64,/, '').replace(/\s/g, '');
    if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw new CmsError('bad_request', 'dataBase64 must be non-empty base64');
    }
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    const bytes = Math.floor((base64.length * 3) / 4) - padding;
    if (bytes > media.maxBytes) {
      throw new CmsError('too_large', `file is ${bytes} bytes, max ${media.maxBytes}`, {
        maxBytes: media.maxBytes,
      });
    }
    const name = `${slugify(String(input.filename || '').replace(/\.[^.]+$/, ''))}-${randomId()}.${ext}`;
    const file = `${media.dir.replace(/\/+$/, '')}/${name}`;
    const commit = await adapter.commit({
      message: `Upload ${name} via Mosto CMS`,
      files: [{ path: file, content: { encoding: 'base64', data: base64 }, baseRevision: null }],
      ...(options.author ? { author: options.author } : {}),
    });
    return {
      path: `${media.publicPath.replace(/\/+$/, '')}/${name}`,
      file,
      bytes,
      revision: commit.revision,
    };
  }

  function contentFiles(collection?: string): string[] {
    const cols = collection ? [fileCollectionOrThrow(collection)] : schema.collections.filter(visible).filter(isFileCollection);
    return [...new Set(cols.map((c) => c.file))];
  }

  async function history(input: { limit?: number; collection?: string } = {}): Promise<{
    entries: HistoryEntry[];
  }> {
    if (!adapter.history) {
      throw new CmsError('unsupported', `the ${adapter.name} adapter has no history`);
    }
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), 100);
    return { entries: await adapter.history({ paths: contentFiles(input.collection), limit }) };
  }

  /**
   * Undo one revision, field by field and inside the fence: every editable
   * field that revision changed goes back to its previous value. Fields it did
   * not change, and anything outside the schema, are left alone. If a field
   * changed again afterwards, `conflict` (unless `force`).
   */
  async function revert(input: { revision: string; message?: string; force?: boolean }): Promise<
    Awaited<ReturnType<typeof publish>> & { reverted: string }
  > {
    requireWrite();
    if (!adapter.getRevision || !adapter.history) {
      throw new CmsError('unsupported', `the ${adapter.name} adapter cannot revert`);
    }
    const files = contentFiles();
    const rev = await adapter.getRevision(input.revision, { paths: files });
    if (!rev) throw new CmsError('not_found', `revision "${input.revision}" not found`);
    if (!rev.parent) throw new CmsError('unsupported', 'cannot revert the first revision');

    const changes: Change[] = [];
    for (const c of schema.collections.filter(visible).filter(isFileCollection)) {
      if (!rev.files.includes(c.file)) continue;
      const [after, before] = await Promise.all([load(c, rev.revision), load(c, rev.parent)]);
      for (const entryAfter of after.doc.entries) {
        const id = entryId(c, entryAfter);
        const entryBefore = before.doc.entries.find((e) => entryId(c, e) === id);
        if (!entryBefore) continue; // entry created by that revision: out of scope in v1
        for (const f of c.fields) {
          const a = getByPath(entryAfter, f.path);
          const b = getByPath(entryBefore, f.path);
          if (jsonEqual(a, b) || b === undefined) continue;
          if (typeof b !== 'string' && !(Array.isArray(b) && b.every((x) => typeof x === 'string'))) continue;
          const change: Change = { collection: c.key, id, path: f.path, value: b as FieldValue };
          if (!input.force && a !== undefined) change.before = a as FieldValue;
          changes.push(change);
        }
      }
    }
    if (changes.length === 0) {
      throw new CmsError('bad_request', `revision "${input.revision}" has no editable changes to revert`);
    }
    const result = await publish({
      message: input.message ?? `Revert "${rev.message.split('\n')[0]}"`,
      changes,
    });
    return { ...result, reverted: rev.revision };
  }

  /* ------------------------- record operations (v2) ------------------------- */

  function recordCtx(extra?: { baseRevision?: string }): Ctx & { baseRevision?: string } {
    return {
      principal: structuredClone(principal),
      ...(options.request ? { request: options.request } : {}),
      ...(extra?.baseRevision !== undefined ? { baseRevision: extra.baseRevision } : {}),
    };
  }

  /** Who writes, for the record history: AI writes always name the person they act for (checked before). */
  function writeAudit(batch?: { id: string; ids: string[] }): WriteAudit {
    return {
      actor: access.actor === 'ai' ? 'ai' : 'human',
      actorId: principal.id,
      actorLabel: principal.email || principal.name || principal.id,
      via: principal.via,
      ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
      ...(batch ? { batchId: batch.id, batchIds: [...batch.ids] } : {}),
    };
  }

  /** The warnings of one write (`ctx.warn`), added to its result. */
  type Warnings = { add(code: RecordWarning): void; out(): { warnings?: RecordWarning[] } };
  function warnings(): Warnings {
    const list = new Set<RecordWarning>();
    return {
      add: (code) => {
        if (code === 'history_failed') list.add(code);
      },
      out: () => (list.size > 0 ? { warnings: [...list] } : {}),
    };
  }

  /** The context of a write call: the caller, who writes (`audit`) and a warning sink. */
  function writeCtx(w: Warnings, extra?: { baseRevision?: string | undefined; batch?: { id: string; ids: string[] } }): Ctx & { baseRevision?: string } {
    return {
      ...recordCtx(extra?.baseRevision !== undefined ? { baseRevision: extra.baseRevision } : undefined),
      audit: writeAudit(extra?.batch),
      warn: (code) => w.add(code),
    };
  }

  /** Writes need a writable scope and a role allowed to write; AI writes name the person they act for. */
  function requireRecordWrite(c: RecordCollectionDef): void {
    requireWrite();
    if (!roleAllows(c, 'write')) {
      throw new CmsError('forbidden', `your role may not change "${c.key}"`, { reason: 'role' });
    }
    if (access.actor === 'ai' && !principal.onBehalfOf) {
      throw new CmsError('forbidden', 'an AI write must say who it acts for (onBehalfOf)', { reason: 'ai_needs_on_behalf_of' });
    }
  }

  function str(v: unknown, what: string): string {
    if (typeof v !== 'string' || v.length === 0) throw new CmsError('internal', `the ${records?.name ?? 'record'} adapter returned an invalid ${what}`);
    return v;
  }

  /** An adapter's entry, checked and fenced (undeclared fields never leave the core). */
  function cleanEntry(c: RecordCollectionDef, raw: unknown, locale: string): RecordEntry {
    if (raw == null || typeof raw !== 'object') str(undefined, 'entry');
    const e = raw as { id?: unknown; values?: unknown; revision?: unknown };
    const id = typeof e.id === 'number' ? String(e.id) : str(e.id, 'entry id');
    const entry: RecordEntry = { id, values: fenceValues(c, e.values), revision: str(e.revision, 'entry revision') };
    entry.title = recordTitle(c, entry, locale);
    return entry;
  }

  async function afterRecordWrite(event: RecordWriteEvent): Promise<void> {
    if (!options.revalidate) return;
    try {
      await options.revalidate(event);
    } catch (err) {
      // The write is done; a failed cache expiry only delays the update.
      console.warn('[mosto-cms] revalidation after a record write failed:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * `can` on each entry: the collection's rights for this caller (roles, write
   * scope, AI rules), narrowed row by row when the schema opts in (`rowRights`)
   * and the adapter can tell: ONE `permissions` call for all the entries. An
   * entry the adapter leaves out gets no rights. A UI hint only: every write is
   * still checked by the store.
   */
  async function addRights(c: RecordCollectionDef, store: RecordAdapter, entries: RecordEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const caps = recordCapabilities(c);
    let rights: Record<string, RecordRights> | null = null;
    if (caps.permissions && (caps.update || caps.delete)) {
      try {
        const got = await store.permissions?.(c, entries.map((e) => e.id), recordCtx(), structuredClone(entries));
        rights = got && typeof got === 'object' ? got : {};
      } catch (err) {
        if (err instanceof CmsError && err.code === 'unauthorized') throw err;
        // A hint only: fall back to the collection's rights; the store still decides every write.
        console.warn('[mosto-cms] per-row rights failed, showing the collection rights:', err instanceof Error ? err.message : err);
      }
    }
    for (const e of entries) {
      const r = rights ? rights[e.id] : { update: true, remove: true };
      e.can = { update: caps.update && r?.update === true, remove: caps.delete && r?.remove === true };
    }
  }

  /** The saved entry, for the caller's form. Null if it cannot be read back (the write still stands). */
  async function readBack(c: RecordCollectionDef, store: RecordAdapter, id: string, locale: string): Promise<RecordEntry | null> {
    try {
      const raw = await store.get(c, id, recordCtx());
      return raw ? await withGalleries(c, cleanEntry(c, raw, locale)) : null;
    } catch {
      return null;
    }
  }

  function galleriesOf(c: RecordCollectionDef): FieldDef[] {
    return c.fields.filter((f) => f.kind === 'gallery');
  }

  async function galleryItems(c: RecordCollectionDef, field: FieldDef, id: string): Promise<MediaItem[]> {
    const m = media as MediaAdapter;
    return normalizeMediaItems(await m.list(c, field, id, recordCtx()), m.name);
  }

  /** Every photo of the entry's galleries (only when the record adapter stores photos). */
  async function withGalleries(c: RecordCollectionDef, entry: RecordEntry): Promise<RecordEntry> {
    if (!media) return entry;
    for (const f of galleriesOf(c)) entry.values[f.path] = await galleryItems(c, f, entry.id);
    return entry;
  }

  async function queryEntries(
    input: QueryInput & { collection: string; locale?: string; withPermissions?: boolean },
  ): Promise<{ entries: RecordEntry[]; total?: number; next?: string }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    const locale = input.locale ?? defaultLocale;
    const { collection: _c, locale: _l, withPermissions, ...q } = input;
    const query = normalizeQuery(c, q);
    const res = await store.query(c, query, recordCtx());
    if (!res || !Array.isArray(res.entries)) str(undefined, 'query result');
    const entries = res.entries.map((e) => cleanEntry(c, e, locale));
    if (media && entries.length > 0) {
      // Lists show a gallery by its cover: only galleries that are list columns, one photo each.
      const columns = new Set(recordListConfig(c).columns);
      for (const f of galleriesOf(c).filter((g) => columns.has(g.path))) {
        const covers = await media.covers(c, f, entries.map((e) => e.id), recordCtx());
        for (const e of entries) {
          const cover = covers?.[e.id];
          e.values[f.path] = cover ? normalizeMediaItems([cover], media.name).slice(0, 1) : [];
        }
      }
    }
    if (withPermissions) await addRights(c, store, entries);
    return {
      entries,
      ...(typeof res.total === 'number' && Number.isInteger(res.total) && res.total >= 0 ? { total: res.total } : {}),
      ...(typeof res.next === 'string' && res.next ? { next: res.next } : {}),
    };
  }

  async function getEntry(input: { collection: string; id: string; locale?: string; withPermissions?: boolean }): Promise<RecordEntry> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    const raw = await store.get(c, input.id, recordCtx());
    if (!raw) throw new CmsError('not_found', `no entry "${input.id}" in "${c.key}"`);
    const entry = await withGalleries(c, cleanEntry(c, raw, input.locale ?? defaultLocale));
    if (input.withPermissions) await addRights(c, store, [entry]);
    return entry;
  }

  async function createEntry(input: { collection: string; values: Values; locale?: string }): Promise<{
    id: string;
    revision: string;
    entry: RecordEntry | null;
    warnings?: RecordWarning[];
  }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    const values = validateRecordValues(c, input.values, { mode: 'create', actor: access.actor });
    const w = warnings();
    const res = await store.create(c, values, writeCtx(w));
    const id = typeof res?.id === 'number' ? String(res.id) : str(res?.id, 'id');
    const revision = str(res?.revision, 'revision');
    await afterRecordWrite({ op: 'createEntry', collection: c.key, ids: [id] });
    return { id, revision, entry: await readBack(c, store, id, input.locale ?? defaultLocale), ...w.out() };
  }

  async function updateEntry(input: {
    collection: string;
    id: string;
    values: Values;
    /** The revision the caller read. Required for AI; without it, last write wins. */
    baseRevision?: string;
    locale?: string;
  }): Promise<{ id: string; revision: string; entry: RecordEntry | null; warnings?: RecordWarning[] }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    if (access.actor === 'ai' && input.baseRevision === undefined) {
      throw new CmsError('bad_request', 'an AI update must send the baseRevision it read');
    }
    const values = validateRecordValues(c, input.values, { mode: 'update', actor: access.actor });
    if (Object.keys(values).length === 0) throw new CmsError('bad_request', 'no values given');
    const w = warnings();
    const res = await store.update(c, input.id, values, writeCtx(w, { baseRevision: input.baseRevision }));
    const revision = str(res?.revision, 'revision');
    await afterRecordWrite({ op: 'updateEntry', collection: c.key, ids: [input.id] });
    return { id: input.id, revision, entry: await readBack(c, store, input.id, input.locale ?? defaultLocale), ...w.out() };
  }

  async function deleteEntry(input: { collection: string; id: string; baseRevision?: string }): Promise<{ id: string; deleted: true; warnings?: RecordWarning[] }> {
    // Hard rule, before anything else: AI never deletes, whatever its scope.
    if (access.actor === 'ai') {
      throw new CmsError('forbidden', 'AI callers cannot delete entries', { reason: 'ai_cannot_delete' });
    }
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    if (!roleAllows(c, 'delete')) {
      throw new CmsError('forbidden', `your role may not delete entries of "${c.key}"`, { reason: 'role' });
    }
    const w = warnings();
    await removeWithPhotos(c, store, input.id, input.baseRevision, w);
    await afterRecordWrite({ op: 'deleteEntry', collection: c.key, ids: [input.id] });
    return { id: input.id, deleted: true, ...w.out() };
  }


  /**
   * Delete a record; a record with photos loses its photo files FIRST (storage
   * permissions usually check the parent record, so once it is gone its files
   * could no longer be deleted). Files gone but the record refused: `partial_failure`.
   */
  async function removeWithPhotos(
    c: RecordCollectionDef,
    store: RecordAdapter,
    id: string,
    baseRevision: string | undefined,
    w: Warnings,
    batch?: { id: string; ids: string[] },
  ): Promise<void> {
    const input = { id, baseRevision };
    const galleries = media ? galleriesOf(c) : [];
    let filesRemoved = 0;
    if (galleries.length > 0) {
      // Photos first: storage permissions usually check the parent record, so
      // once the record is gone its files could no longer be deleted.
      const entry = await store.get(c, input.id, recordCtx());
      if (!entry) throw new CmsError('not_found', `no entry "${input.id}" in "${c.key}"`);
      if (input.baseRevision !== undefined && entry.revision !== input.baseRevision) {
        throw new CmsError('conflict', `entry "${input.id}" of "${c.key}" changed since it was read`, {
          id: input.id,
          expected: input.baseRevision,
          current: entry.revision,
        });
      }
      if (store.permissions) {
        // When the host can tell, refuse before any file is touched.
        const rights = await store.permissions(c, [input.id], recordCtx());
        if (rights[input.id] && !rights[input.id]!.remove) {
          throw new CmsError('forbidden', `you may not delete entry "${input.id}" of "${c.key}"`, { id: input.id });
        }
      }
      for (const f of galleries) {
        try {
          filesRemoved += (await (media as MediaAdapter).clear(c, f, input.id, recordCtx())).removed;
        } catch (err) {
          if (filesRemoved === 0) throw err;
          await afterRecordWrite({ op: 'removeRecordMedia', collection: c.key, ids: [input.id], field: f.path });
          throw partial(`some photos of entry "${input.id}" were deleted, then deleting the others failed: the entry was not deleted`, err, {
            done: ['some_photos'],
            failed: ['photos', 'entry'],
          });
        }
      }
    }
    try {
      await store.remove(c, input.id, writeCtx(w, { baseRevision: input.baseRevision, ...(batch ? { batch } : {}) }));
    } catch (err) {
      if (filesRemoved === 0) throw err;
      await afterRecordWrite({ op: 'removeRecordMedia', collection: c.key, ids: [input.id] });
      throw partial(`the photos of entry "${input.id}" were deleted, but the entry itself was not`, err, { done: ['photos'], failed: ['entry'], photos: filesRemoved });
    }
  }

  /** A `partial_failure` that keeps the code of the step that failed. */
  function partial(message: string, cause: unknown, details: Record<string, unknown>): CmsError {
    const e = toCmsError(cause);
    if (e.code === 'partial_failure') return e;
    return new CmsError('partial_failure', message, { ...details, cause: e.code });
  }

  /* --------------------------- record photos (v2) --------------------------- */

  /** The checks before every media write: collection, writable gallery, visible entry, revision. */
  async function mediaTarget(input: { collection: string; id: string; field: string; baseRevision?: string }): Promise<{
    c: RecordCollectionDef;
    field: FieldDef;
    m: MediaAdapter;
  }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    const field = c.fields.find((f) => f.path === input.field);
    if (!field || field.kind !== 'gallery') {
      throw new CmsError('field_not_editable', `"${input.field}" is not a gallery of "${c.key}"`, { collection: c.key, path: input.field });
    }
    if (!media) throw new CmsError('unsupported', `the ${store.name} adapter stores no photos (no media adapter)`);
    requireRecordWrite(c);
    if (field.readOnly) {
      throw new CmsError('field_not_editable', `"${field.path}" of "${c.key}" is read-only`, { collection: c.key, path: field.path, reason: 'read_only' });
    }
    if (access.actor === 'ai' && field.ai?.locked) {
      throw new CmsError('field_not_editable', `"${field.path}" of "${c.key}" is locked for AI`, { collection: c.key, path: field.path, reason: 'ai_locked' });
    }
    const entry = await store.get(c, input.id, recordCtx());
    if (!entry) throw new CmsError('not_found', `no entry "${input.id}" in "${c.key}"`);
    if (input.baseRevision !== undefined && entry.revision !== input.baseRevision) {
      throw new CmsError('conflict', `entry "${input.id}" of "${c.key}" changed since it was read`, {
        id: input.id,
        expected: input.baseRevision,
        current: entry.revision,
      });
    }
    return { c, field, m: media };
  }

  function altOrThrow(c: RecordCollectionDef, field: FieldDef, alt: unknown): string | null {
    const r = checkMediaAlt(field, alt);
    if ('issue' in r) {
      throw new CmsError('validation_failed', `invalid photo description for "${c.key}": ${r.issue.message}`, { collection: c.key, issues: [r.issue] });
    }
    return r.value;
  }

  /** After a successful media write: expire caches, then read the gallery back (the write stands even if that fails). */
  async function afterMediaWrite(
    c: RecordCollectionDef,
    field: FieldDef,
    id: string,
    op: 'uploadRecordMedia' | 'reorderRecordMedia' | 'updateRecordMedia' | 'removeRecordMedia',
    mediaIds: string[],
  ): Promise<MediaItem[] | null> {
    await afterRecordWrite({ op, collection: c.key, ids: [id], field: field.path, mediaIds });
    try {
      return await galleryItems(c, field, id);
    } catch {
      return null;
    }
  }

  async function uploadRecordMedia(input: {
    collection: string;
    id: string;
    field: string;
    contentType: string;
    dataBase64: string;
    alt?: string | null;
    baseRevision?: string;
  }): Promise<{ id: string; field: string; item: MediaItem; items: MediaItem[] | null; warnings?: RecordWarning[] }> {
    const { c, field, m } = await mediaTarget(input);
    const alt = altOrThrow(c, field, input.alt ?? null);
    const file = checkMediaFile(field, input);
    const { maxItems } = galleryOptions(field);
    const current = await galleryItems(c, field, input.id);
    if (current.length >= maxItems) {
      throw new CmsError('validation_failed', `"${field.path}" holds at most ${maxItems} photos`, {
        collection: c.key,
        issues: [{ path: field.path, code: 'max_items', message: `more than ${maxItems} items` }],
      });
    }
    const w = warnings();
    const raw = await m.upload(c, field, input.id, { ...file, alt }, writeCtx(w));
    const [added] = normalizeMediaItems([raw], m.name);
    if (!added) throw new CmsError('internal', `the ${m.name} media adapter returned an invalid item`);
    const items = await afterMediaWrite(c, field, input.id, 'uploadRecordMedia', [added.id]);
    const item = items?.find((i) => i.id === added.id) ?? { ...added, position: current.length };
    return { id: input.id, field: field.path, item, items, ...w.out() };
  }

  async function reorderRecordMedia(input: {
    collection: string;
    id: string;
    field: string;
    order: string[];
    baseRevision?: string;
  }): Promise<{ id: string; field: string; items: MediaItem[] | null; warnings?: RecordWarning[] }> {
    const { c, field, m } = await mediaTarget(input);
    const order = input.order;
    if (!Array.isArray(order) || order.length > 1000 || !order.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 256)) {
      throw new CmsError('bad_request', 'input.order must be the list of photo ids in the new order');
    }
    if (new Set(order).size !== order.length) throw new CmsError('bad_request', 'input.order lists a photo twice');
    const current = await galleryItems(c, field, input.id);
    const ids = current.map((i) => i.id);
    if (order.length !== ids.length || !order.every((x) => ids.includes(x))) {
      throw new CmsError('conflict', `the photos of "${field.path}" changed since they were read: reload them`, {
        reason: 'media_changed',
        current: ids,
      });
    }
    if (order.every((x, i) => x === ids[i])) return { id: input.id, field: field.path, items: current };
    const w = warnings();
    await m.reorder(c, field, input.id, [...order], writeCtx(w));
    const items = await afterMediaWrite(c, field, input.id, 'reorderRecordMedia', [...order]);
    return { id: input.id, field: field.path, items, ...w.out() };
  }

  async function updateRecordMedia(input: {
    collection: string;
    id: string;
    field: string;
    mediaId: string;
    alt: string | null;
    baseRevision?: string;
  }): Promise<{ id: string; field: string; item: MediaItem | null; items: MediaItem[] | null; warnings?: RecordWarning[] }> {
    const { c, field, m } = await mediaTarget(input);
    const alt = altOrThrow(c, field, input.alt);
    const current = await galleryItems(c, field, input.id);
    if (!current.some((i) => i.id === input.mediaId)) {
      throw new CmsError('not_found', `no photo "${input.mediaId}" in "${field.path}" of entry "${input.id}"`);
    }
    const w = warnings();
    await m.update(c, field, input.id, input.mediaId, { alt }, writeCtx(w));
    const items = await afterMediaWrite(c, field, input.id, 'updateRecordMedia', [input.mediaId]);
    return { id: input.id, field: field.path, item: items?.find((i) => i.id === input.mediaId) ?? null, items, ...w.out() };
  }

  async function removeRecordMedia(input: {
    collection: string;
    id: string;
    field: string;
    mediaId: string;
    baseRevision?: string;
  }): Promise<{ id: string; field: string; removed: string; items: MediaItem[] | null; warnings?: RecordWarning[] }> {
    // Hard rule, before anything else: AI never deletes, photos included.
    if (access.actor === 'ai') {
      throw new CmsError('forbidden', 'AI callers cannot delete photos', { reason: 'ai_cannot_delete' });
    }
    const { c, field, m } = await mediaTarget(input);
    const current = await galleryItems(c, field, input.id);
    if (!current.some((i) => i.id === input.mediaId)) {
      throw new CmsError('not_found', `no photo "${input.mediaId}" in "${field.path}" of entry "${input.id}"`);
    }
    const w = warnings();
    try {
      await m.remove(c, field, input.id, input.mediaId, writeCtx(w));
    } catch (err) {
      // The file may be gone even though the row stayed: expire caches either way.
      if (toCmsError(err).code === 'partial_failure') {
        await afterRecordWrite({ op: 'removeRecordMedia', collection: c.key, ids: [input.id], field: field.path, mediaIds: [input.mediaId] });
      }
      throw err;
    }
    const items = await afterMediaWrite(c, field, input.id, 'removeRecordMedia', [input.mediaId]);
    return { id: input.id, field: field.path, removed: input.mediaId, items, ...w.out() };
  }

  /**
   * The changes of one entry, newest first (an audit trail kept by the
   * adapter). The caller needs the read role on the collection and must be
   * able to read the entry (the adapter's `get`, so the store's row rules
   * apply); the store's own permissions on its history decide the rest.
   */
  async function entryHistory(input: { collection: string; id: string; limit?: number; cursor?: string }): Promise<{
    entries: RecordHistoryEntry[];
    next?: string;
  }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    if (!store.history) throw new CmsError('unsupported', `the ${store.name} adapter has no record history`);
    if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 256) throw new CmsError('bad_request', 'input.id must be the id of an entry');
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1)) throw new CmsError('bad_request', 'input.limit must be a positive integer');
    const limit = Math.min(input.limit ?? HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT);
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length === 0 || input.cursor.length > 2048)) {
      throw new CmsError('bad_request', 'input.cursor must be the "next" of a previous page');
    }
    // Only the history of an entry the caller may read (row rules included).
    if (!(await store.get(c, input.id, recordCtx()))) throw new CmsError('not_found', `no entry "${input.id}" in "${c.key}"`);
    const raw = await store.history(c, input.id, { ...recordCtx(), limit, ...(input.cursor !== undefined ? { cursor: input.cursor } : {}) });
    const page = Array.isArray(raw) ? { entries: raw } : raw && typeof raw === 'object' && Array.isArray(raw.entries) ? raw : null;
    if (!page) throw new CmsError('internal', `the ${store.name} adapter returned an invalid history`);
    const entries = page.entries.slice(0, limit).map((e) => cleanHistoryEntry(c, e)).filter((e): e is RecordHistoryEntry => e !== null);
    return { entries, ...(typeof page.next === 'string' && page.next ? { next: page.next } : {}) };
  }

  /**
   * An adapter's history entry, checked. The fence applies to history too: an
   * audit trail may hold columns the schema does not expose, and photo
   * actions only for declared galleries.
   */
  function cleanHistoryEntry(c: RecordCollectionDef, raw: unknown): RecordHistoryEntry | null {
    if (raw == null || typeof raw !== 'object') return null;
    const e = raw as Partial<RecordHistoryEntry>;
    if (!HISTORY_OPS.includes(e.op as RecordHistoryOp) || typeof e.date !== 'string') return null;
    const field = (path: string) => c.fields.find((f) => f.path === path);
    const a = (e.actor ?? {}) as RecordHistoryEntry['actor'];
    const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const actor: RecordHistoryEntry['actor'] = {};
    for (const k of ['id', 'email', 'name', 'label', 'onBehalfOf'] as const) {
      const v = text(a[k]);
      if (v) actor[k] = v;
    }
    if (a.via === 'host-session' || a.via === 'editor-session' || a.via === 'key') actor.via = a.via;
    if (a.ai === true) actor.ai = true;
    const out: RecordHistoryEntry = { date: e.date, op: e.op as RecordHistoryOp, actor };
    if (text(e.id)) out.id = e.id as string;
    if (text(e.revision)) out.revision = e.revision as string;
    if (text(e.batchId)) out.batchId = e.batchId as string;
    if (out.batchId && Number.isInteger(e.batchSize) && (e.batchSize as number) > 0) out.batchSize = e.batchSize as number;
    if (out.op.startsWith('media_')) {
      const m = e.media;
      if (!m || field(m.field)?.kind !== 'gallery') return null;
      const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      const alt = (v: unknown) => (typeof v === 'string' ? v : null);
      out.media = { field: m.field, ids: ids(m.ids) };
      if (m.alt) out.media.alt = { before: alt(m.alt.before), after: alt(m.alt.after) };
      if (m.order) out.media.order = { before: ids(m.order.before), after: ids(m.order.after) };
      return out;
    }
    out.changes = (Array.isArray(e.changes) ? e.changes : [])
      .filter((ch) => ch && typeof ch.path === 'string' && field(ch.path) && field(ch.path)?.kind !== 'gallery')
      .map((ch): RecordHistoryChange => {
        const b = readStoredHistoryValue(ch.before);
        const af = readStoredHistoryValue(ch.after);
        return {
          path: ch.path,
          before: ch.redacted ? null : b.value,
          after: ch.redacted ? null : af.value,
          ...(ch.truncated || b.truncated || af.truncated ? { truncated: true as const } : {}),
          ...(ch.redacted || b.redacted || af.redacted ? { redacted: true as const } : {}),
        };
      });
    return out;
  }

  /* ------------------------------ bulk (v2) ------------------------------ */

  /** The items of a bulk call: 1-50 distinct ids, each with the revision the caller read (AI: required). */
  function bulkItems(raw: unknown): BulkItem[] {
    if (!Array.isArray(raw) || raw.length === 0) throw new CmsError('bad_request', 'input.items must be a non-empty array of { id, baseRevision? }');
    if (raw.length > MAX_BULK_ITEMS) {
      throw new CmsError('too_large', `at most ${MAX_BULK_ITEMS} entries per bulk call`, { max: MAX_BULK_ITEMS });
    }
    const seen = new Set<string>();
    return raw.map((it, i) => {
      const item = it as { id?: unknown; baseRevision?: unknown } | null;
      if (item == null || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) {
        throw new CmsError('bad_request', `input.items[${i}].id must be a non-empty string`);
      }
      if (item.baseRevision !== undefined && (typeof item.baseRevision !== 'string' || item.baseRevision.length === 0)) {
        throw new CmsError('bad_request', `input.items[${i}].baseRevision must be a non-empty string`);
      }
      if (seen.has(item.id)) throw new CmsError('bad_request', `input.items: "${item.id}" is named twice`);
      seen.add(item.id);
      if (access.actor === 'ai' && item.baseRevision === undefined) {
        throw new CmsError('bad_request', 'an AI bulk update must send the baseRevision it read for every entry');
      }
      return item.baseRevision !== undefined ? { id: item.id, baseRevision: item.baseRevision } : { id: item.id };
    });
  }

  /** A failure of one entry, with nothing of the store's own wording unless it is a typed CmsError. */
  function itemFailure(id: string, err: unknown): BulkItemResult {
    if (!(err instanceof CmsError)) return { id, ok: false, code: 'internal', message: 'the store failed on this entry' };
    const issues = err.code === 'validation_failed' && Array.isArray(err.details?.issues) ? (err.details.issues as ValueIssue[]) : undefined;
    const reason = typeof err.details?.reason === 'string' ? err.details.reason : undefined;
    return { id, ok: false, code: err.code, message: err.message, ...(issues ? { issues } : {}), ...(reason ? { reason } : {}) };
  }

  /**
   * Run one write per item, in order, never atomically: each entry succeeds
   * or fails on its own (its revision, its permission, the zero-row rule).
   * A lost session stops the batch (the rest is reported `unauthorized`,
   * nothing more is tried). One revalidation with the ids that were written.
   */
  async function runBulk(
    c: RecordCollectionDef,
    op: 'updateEntries' | 'deleteEntries',
    items: BulkItem[],
    write: (item: BulkItem, w: Warnings, batch: { id: string; ids: string[] }) => Promise<string | undefined>,
  ): Promise<BulkResult> {
    const results: BulkItemResult[] = [];
    // Every history row of this call shares the batch id; `ids` lets an adapter read all "before" rows at once.
    const batch = { id: globalThis.crypto.randomUUID(), ids: items.map((i) => i.id) };
    const all = new Set<RecordWarning>();
    let stop: BulkItemResult | null = null;
    for (const item of items) {
      if (stop) {
        results.push({ ...stop, id: item.id } as BulkItemResult);
        continue;
      }
      try {
        const w = warnings();
        const revision = await write(item, w, batch);
        const extra = w.out();
        for (const code of extra.warnings ?? []) all.add(code);
        results.push({ id: item.id, ok: true, ...(revision !== undefined ? { revision } : {}), ...extra });
      } catch (err) {
        const failure = itemFailure(item.id, err);
        results.push(failure);
        if (!failure.ok && failure.code === 'unauthorized') stop = failure;
      }
    }
    const written = results.filter((r) => r.ok).map((r) => r.id);
    if (written.length > 0) await afterRecordWrite({ op, collection: c.key, ids: written });
    return {
      results,
      succeeded: written.length,
      failed: results.length - written.length,
      ...(all.size > 0 ? { warnings: [...all] } : {}),
      ...(written.length > 0 ? { batchId: batch.id } : {}),
    };
  }

  /**
   * Set the same values on up to 50 entries. Only the fields the schema's
   * `bulk` block declares (and only its `values`, when listed); the values are
   * checked once, before any write, exactly as for `updateEntry`.
   */
  async function updateEntries(input: { collection: string; items: BulkItem[]; values: Values }): Promise<BulkResult> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    const bulk = recordBulkConfig(c);
    if (!bulk || (!bulk.status && bulk.fields.length === 0)) {
      throw new CmsError('unsupported', `"${c.key}" declares no bulk changes`);
    }
    const items = bulkItems(input.items);
    if (input.values == null || typeof input.values !== 'object' || Array.isArray(input.values)) {
      throw new CmsError('bad_request', 'input.values must be an object');
    }
    for (const path of Object.keys(input.values)) {
      const isStatus = bulk.status && c.status?.field === path;
      if (!isStatus && !bulk.fields.some((f) => f.field === path)) {
        throw new CmsError('field_not_editable', `"${path}" of "${c.key}" cannot be changed in bulk`, { collection: c.key, path, reason: 'not_bulk' });
      }
    }
    const values = validateRecordValues(c, input.values, { mode: 'update', actor: access.actor });
    if (Object.keys(values).length === 0) throw new CmsError('bad_request', 'no values given');
    const issues: ValueIssue[] = [];
    for (const [path, v] of Object.entries(values)) {
      const allowed = c.status?.field === path ? [c.status.published, c.status.draft] : bulk.fields.find((f) => f.field === path)?.values;
      if (allowed && !allowed.includes(v as string | boolean)) {
        issues.push({ path, code: 'option', message: `cannot be set to ${JSON.stringify(v)} in bulk` });
      }
    }
    if (issues.length > 0) {
      throw new CmsError('validation_failed', `invalid bulk values for "${c.key}": ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`, {
        collection: c.key,
        issues,
      });
    }
    return runBulk(c, 'updateEntries', items, async (item, w, batch) => {
      const res = await store.update(c, item.id, values, writeCtx(w, { baseRevision: item.baseRevision, batch }));
      // Written even if the adapter's answer is odd: report it as done (retrying would write twice).
      return typeof res?.revision === 'string' && res.revision ? res.revision : undefined;
    });
  }

  /** Delete up to 50 entries, one by one. People only: AI never deletes. */
  async function deleteEntries(input: { collection: string; items: BulkItem[] }): Promise<BulkResult> {
    if (access.actor === 'ai') {
      throw new CmsError('forbidden', 'AI callers cannot delete entries', { reason: 'ai_cannot_delete' });
    }
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    if (!roleAllows(c, 'delete')) {
      throw new CmsError('forbidden', `your role may not delete entries of "${c.key}"`, { reason: 'role' });
    }
    const bulk = recordBulkConfig(c);
    if (!bulk?.delete) throw new CmsError('unsupported', `"${c.key}" does not allow deleting in bulk`);
    if (!bulkDeleteAllowed(bulk)) {
      throw new CmsError('forbidden', `your role may not delete entries of "${c.key}" in bulk`, { reason: 'role' });
    }
    const items = bulkItems(input.items);
    return runBulk(c, 'deleteEntries', items, async (item, w, batch) => {
      await removeWithPhotos(c, store, item.id, item.baseRevision, w, batch);
      return undefined;
    });
  }

  /** Adapter failures that are not CmsErrors become `internal`, like every other failure. */
  function guarded<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        throw toCmsError(err);
      }
    };
  }

  return {
    schema,
    /** The protocol version this Cms answers with. */
    protocol,
    describe,
    listEditableFields,
    listEntries,
    getField,
    previewChange,
    publish,
    uploadAsset,
    history,
    revert,
    queryEntries: guarded(queryEntries),
    getEntry: guarded(getEntry),
    createEntry: guarded(createEntry),
    updateEntry: guarded(updateEntry),
    deleteEntry: guarded(deleteEntry),
    entryHistory: guarded(entryHistory),
    updateEntries: guarded(updateEntries),
    deleteEntries: guarded(deleteEntries),
    uploadRecordMedia: guarded(uploadRecordMedia),
    reorderRecordMedia: guarded(reorderRecordMedia),
    updateRecordMedia: guarded(updateRecordMedia),
    removeRecordMedia: guarded(removeRecordMedia),
  };
}
