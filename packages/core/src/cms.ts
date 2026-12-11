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
  type Ctx,
  type Principal,
  type QueryInput,
  type RecordAdapter,
  type RecordEntry,
  type RecordHistoryEntry,
  type RecordRights,
  type RecordWriteEvent,
  type Values,
} from './records.js';
import {
  getCollection,
  isFileCollection,
  isRecordCollection,
  mediaConfig,
  recordListConfig,
  resolveField,
  SCHEMA_VERSION,
  validateSchema,
  type CollectionDef,
  type CollectionRoles,
  type FieldDef,
  type FileCollectionDef,
  type MostoCmsSchema,
  type NormalizedListConfig,
  type RecordCollectionDef,
  type RecordStatusMapping,
  type ResolvedField,
} from './schema.js';
import { validateValue, type FieldValue } from './values.js';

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
  permissions: boolean;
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
  capabilities: RecordCapabilities;
};

export const RECORD_OPERATIONS = [
  'queryEntries',
  'getEntry',
  'createEntry',
  'updateEntry',
  'deleteEntry',
  'entryHistory',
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
    return {
      query: true,
      create: write,
      update: write,
      // AI never deletes, whatever its scope.
      delete: write && roleAllows(c, 'delete') && access.actor !== 'ai',
      history: typeof records?.history === 'function',
      permissions: typeof records?.permissions === 'function',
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

  /** The saved entry, for the caller's form. Null if it cannot be read back (the write still stands). */
  async function readBack(c: RecordCollectionDef, store: RecordAdapter, id: string, locale: string): Promise<RecordEntry | null> {
    try {
      const raw = await store.get(c, id, recordCtx());
      return raw ? cleanEntry(c, raw, locale) : null;
    } catch {
      return null;
    }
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
    if (withPermissions && entries.length > 0) {
      const caps = recordCapabilities(c);
      let rights: Record<string, RecordRights> = {};
      if ((caps.update || caps.delete) && store.permissions) {
        rights = await store.permissions(c, entries.map((e) => e.id), recordCtx());
      }
      for (const e of entries) {
        const r = store.permissions ? rights[e.id] : { update: true, remove: true };
        e.can = { update: caps.update && Boolean(r?.update), remove: caps.delete && Boolean(r?.remove) };
      }
    }
    return {
      entries,
      ...(typeof res.total === 'number' && Number.isInteger(res.total) && res.total >= 0 ? { total: res.total } : {}),
      ...(typeof res.next === 'string' && res.next ? { next: res.next } : {}),
    };
  }

  async function getEntry(input: { collection: string; id: string; locale?: string }): Promise<RecordEntry> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    const raw = await store.get(c, input.id, recordCtx());
    if (!raw) throw new CmsError('not_found', `no entry "${input.id}" in "${c.key}"`);
    return cleanEntry(c, raw, input.locale ?? defaultLocale);
  }

  async function createEntry(input: { collection: string; values: Values; locale?: string }): Promise<{
    id: string;
    revision: string;
    entry: RecordEntry | null;
  }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    const values = validateRecordValues(c, input.values, { mode: 'create', actor: access.actor });
    const res = await store.create(c, values, recordCtx());
    const id = typeof res?.id === 'number' ? String(res.id) : str(res?.id, 'id');
    const revision = str(res?.revision, 'revision');
    await afterRecordWrite({ op: 'createEntry', collection: c.key, ids: [id] });
    return { id, revision, entry: await readBack(c, store, id, input.locale ?? defaultLocale) };
  }

  async function updateEntry(input: {
    collection: string;
    id: string;
    values: Values;
    /** The revision the caller read. Required for AI; without it, last write wins. */
    baseRevision?: string;
    locale?: string;
  }): Promise<{ id: string; revision: string; entry: RecordEntry | null }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    if (access.actor === 'ai' && input.baseRevision === undefined) {
      throw new CmsError('bad_request', 'an AI update must send the baseRevision it read');
    }
    const values = validateRecordValues(c, input.values, { mode: 'update', actor: access.actor });
    if (Object.keys(values).length === 0) throw new CmsError('bad_request', 'no values given');
    const res = await store.update(c, input.id, values, recordCtx({ ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}) }));
    const revision = str(res?.revision, 'revision');
    await afterRecordWrite({ op: 'updateEntry', collection: c.key, ids: [input.id] });
    return { id: input.id, revision, entry: await readBack(c, store, input.id, input.locale ?? defaultLocale) };
  }

  async function deleteEntry(input: { collection: string; id: string; baseRevision?: string }): Promise<{ id: string; deleted: true }> {
    // Hard rule, before anything else: AI never deletes, whatever its scope.
    if (access.actor === 'ai') {
      throw new CmsError('forbidden', 'AI callers cannot delete entries', { reason: 'ai_cannot_delete' });
    }
    const { c, store } = recordCollectionOrThrow(input.collection);
    requireRecordWrite(c);
    if (!roleAllows(c, 'delete')) {
      throw new CmsError('forbidden', `your role may not delete entries of "${c.key}"`, { reason: 'role' });
    }
    await store.remove(c, input.id, recordCtx({ ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}) }));
    await afterRecordWrite({ op: 'deleteEntry', collection: c.key, ids: [input.id] });
    return { id: input.id, deleted: true };
  }

  async function entryHistory(input: { collection: string; id: string; limit?: number }): Promise<{ entries: RecordHistoryEntry[] }> {
    const { c, store } = recordCollectionOrThrow(input.collection);
    if (!store.history) throw new CmsError('unsupported', `the ${store.name} adapter has no record history`);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), 100);
    const entries = await store.history(c, input.id, { ...recordCtx(), limit });
    const declared = new Set(c.fields.map((f) => f.path));
    // The fence applies to history too: an audit trail may hold columns the schema does not expose.
    return {
      entries: (Array.isArray(entries) ? entries.slice(0, limit) : []).map((e) =>
        e.changes ? { ...e, changes: e.changes.filter((ch) => declared.has(ch.path)) } : e,
      ),
    };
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
  };
}
