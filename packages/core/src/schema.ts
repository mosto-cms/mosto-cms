/**
 * The mosto-cms schema: the "fence".
 *
 * The single source of truth for WHAT can be changed on a site. Every channel
 * (the admin, a platform connector, a script) goes through the same schema:
 * any field path not declared here is refused with `field_not_editable`.
 *
 * Stored as `mosto-cms.schema.json` at the root of the site repository (it can
 * be authored in TypeScript with `defineSchema()` and emitted as JSON).
 *
 * Version 1 knows file collections only (JSON files in the repository).
 * Version 2 adds record collections (`storage: "records"`): entries that live
 * in the host app's own store (a database table), reached through a
 * `RecordAdapter`. The schema says WHAT is editable and how it looks; WHERE a
 * record collection lives (tables, columns) is adapter configuration in the
 * host app, never in the schema.
 */
import { CmsError } from './errors.js';
import { isIndexSegment } from './paths.js';

/** The version of a schema with file collections only. */
export const SCHEMA_VERSION = 1 as const;
/** The version that adds record collections and the record field kinds. */
export const SCHEMA_VERSION_2 = 2 as const;
export const SCHEMA_VERSIONS = [SCHEMA_VERSION, SCHEMA_VERSION_2] as const;
export type SchemaVersion = (typeof SCHEMA_VERSIONS)[number];

/** Kinds of file collections (schema v1). Every value is a string or a list of strings. */
export const FILE_FIELD_KINDS = [
  'text',
  'multiline',
  'image',
  'video',
  'url',
  'list',
  'imageList',
] as const;

/** Kinds added by schema v2, available in record collections only. */
export const RECORD_FIELD_KINDS = ['number', 'boolean', 'select', 'date', 'relation', 'gallery'] as const;

export const FIELD_KINDS = [...FILE_FIELD_KINDS, ...RECORD_FIELD_KINDS] as const;

export type FieldKind = (typeof FIELD_KINDS)[number];
export type FileFieldKind = (typeof FILE_FIELD_KINDS)[number];

/** Kinds whose value is a list of strings. */
export const LIST_KINDS: ReadonlySet<FieldKind> = new Set(['list', 'imageList']);

/** Kinds that only record collections may use. */
export const RECORD_ONLY_KINDS: ReadonlySet<FieldKind> = new Set(RECORD_FIELD_KINDS);

/**
 * `gallery` (record collections only): an ordered list of photos stored as
 * child rows plus files (a storage bucket), reached through the record
 * adapter's `media` (a `MediaAdapter`). Its value is read-only in
 * `createEntry`/`updateEntry`: photos change one action at a time with
 * `uploadRecordMedia`, `reorderRecordMedia`, `updateRecordMedia` and
 * `removeRecordMedia`. Defaults of its options:
 */
export const GALLERY_DEFAULTS = {
  /** Web images the core can recognise by their first bytes. */
  accept: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'] as string[],
  /**
   * 3,000,000 bytes: in base64 that is about 4.0 MB of JSON, under the
   * 4.5 MB request body limit of serverless functions on Vercel.
   */
  maxBytes: 3_000_000,
  maxItems: 30,
  altMaxLength: 250,
} as const;

/** MIME types a gallery may accept (each is checked against the file's first bytes). */
export const GALLERY_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'];
/** Hard ceiling of a gallery's `maxBytes` (a larger file needs another upload path). */
export const GALLERY_MAX_BYTES_LIMIT = 25 * 1024 * 1024;

/** A label: one string, or one string per locale (`{ "it": "Titolo", "en": "Title" }`). */
export type Label = string | Record<string, string>;

/** Hints for AI clients. Open data in the schema; how a client uses them is up to it. */
export type FieldAiHints = {
  /** Free-text guidance, e.g. "elegant tone, max 8 words". */
  instructions?: string;
  /** When true, clients acting as AI (`access.actor = "ai"`) cannot write this field. */
  locked?: boolean;
};

/** One choice of a `select` field. `value` is what is stored, `label` what editors see. */
export type SelectOption = { value: string; label: Label };

export type FieldDef = {
  /** Dot-path inside an entry, e.g. "it.hero.title", "specs.length", "gallery". */
  path: string;
  kind: FieldKind;
  label: Label;
  description?: Label;
  /** The value cannot be empty (an empty string, an empty list, or null). */
  required?: boolean;
  /** Max characters for string kinds, max characters per item for list kinds. */
  maxLength?: number;
  /** Max number of items for list kinds. */
  maxItems?: number;
  /** MIME types accepted for uploads into this field (image/video/imageList). */
  accept?: string[];
  ai?: FieldAiHints;
  /** `number`: smallest allowed value (inclusive). */
  min?: number;
  /** `number`: largest allowed value (inclusive). */
  max?: number;
  /** `number`: the value must be `min` (or 0) plus a whole multiple of `step`. */
  step?: number;
  /** `number`: whole numbers only. */
  integer?: boolean;
  /** `select`: the allowed values, in display order. */
  options?: SelectOption[];
  /** `date`: a date and time (RFC 3339) instead of a calendar date (`YYYY-MM-DD`). */
  time?: boolean;
  /** `relation`: key of the record collection the value points to (one entry id). */
  target?: string;
  /** Record collections: shown (lists, sort, filters) but never written by the CMS. */
  readOnly?: boolean;
  /** `gallery`: max size of one file in bytes (default 3,000,000; see GALLERY_DEFAULTS). */
  maxBytes?: number;
  /** `gallery`: every photo needs a description (alt text). Default false. */
  altRequired?: boolean;
  /** `gallery`: max characters of a photo's description (default 250). */
  altMaxLength?: number;
};

export type CollectionType = 'single' | 'list';
export type CollectionStorage = 'file' | 'records';

type CollectionBase = {
  /** Stable key used in field addresses (`<key>:<id>:<path>`). */
  key: string;
  label: Label;
  description?: Label;
  /** Path of the entry title shown in lists; `{locale}` is replaced by the requested locale. */
  titleField?: string;
  fields: FieldDef[];
};

/** A collection stored as a JSON file in the repository (schema v1, and the v2 default). */
export type FileCollectionDef = CollectionBase & {
  /** Absent or "file". */
  storage?: 'file';
  /** JSON file holding the entries, relative to the repository root. */
  file: string;
  /** Property of an entry used as its stable id. */
  idField: string;
  /** `single` for one-off pages (home, settings), `list` for boats, tours, products. */
  type: CollectionType;
};

export const FILTER_OPS = ['eq', 'in', 'gte', 'lte', 'range'] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
export type SortDir = 'asc' | 'desc';

/** How editors browse a record collection. Every name is a declared field path. */
export type RecordListConfig = {
  /** Columns of the list view. Default: up to 4 scalar fields, in declaration order. */
  columns?: string[];
  /** Fields matched by the search box (text, multiline, url, select). None: no search box. */
  search?: string[];
  /** Filters offered to editors, and the only ones `queryEntries` accepts. */
  filters?: Array<{ field: string; op: FilterOp; label?: Label }>;
  /** Fields a list may be sorted by, and the default order. */
  sort?: { fields: string[]; default?: { field: string; dir: SortDir } };
  /** Entries per page, 1-200. Default 25. */
  pageSize?: number;
};

/** A value a status field holds: a boolean flag or a select option. */
export type StatusValue = string | boolean;

/**
 * The record's public state, mapped onto one of its fields, so every editor
 * shows the same online/offline toggle (e.g. a boolean `published`).
 */
export type RecordStatusMapping = { field: string; published: StatusValue; draft: StatusValue };

/**
 * Coarse rules by the caller's roles (the host's role names). A missing list
 * means no restriction. Writing or deleting also needs `read`. The host's own
 * store (database row-level security) stays the real gate, row by row.
 */
export type CollectionRoles = { read?: string[]; write?: string[]; delete?: string[] };

/** Kinds a bulk action can set on many entries at once. */
export const BULK_FIELD_KINDS: ReadonlySet<FieldKind> = new Set(['boolean', 'select', 'relation']);

/** Most entries one bulk call (`updateEntries`, `deleteEntries`) may name. */
export const MAX_BULK_ITEMS = 50;

/**
 * Changes editors may apply to a selection of entries (`updateEntries`,
 * `deleteEntries`). Nothing is bulk-editable unless declared here. Each entry
 * is still written on its own, with its own revision and its own permission
 * check: a bulk call is never atomic.
 */
export type RecordBulkConfig = {
  /** Offer "put online" / "take offline" on the `status` field. Needs a `status` block. */
  status?: boolean;
  /**
   * Fields that may be set on a selection (boolean, select or relation).
   * `values`: only these values may be set in bulk (e.g. `["sold"]`); default: any valid value.
   */
  fields?: Array<{ field: string; values?: StatusValue[]; label?: Label }>;
  /**
   * Offer delete on a selection. Still needs the `delete` role; AI never deletes.
   * `true`: everyone with the `delete` role. A list of host roles: only those
   * (e.g. `["manager"]` while `roles.delete` also lets agents delete one entry at a time).
   */
  delete?: boolean | string[];
};

/** A link to the entry as it appears on the public site, e.g. `/shop/{slug}`. */
export type RecordPreviewConfig = {
  /**
   * A path on the site (`/…`) or an absolute `https://` URL. `{id}` and
   * `{<field path>}` are replaced with the entry's (URL-encoded) values; an
   * entry with an empty placeholder value has no link.
   */
  url: string;
};

/** A collection whose entries live in the host app's store, reached through a RecordAdapter (schema v2). */
export type RecordCollectionDef = CollectionBase & {
  storage: 'records';
  /** Always a list. */
  type?: 'list';
  /** Informational: the name of the id in the host's store. Ids are opaque strings to the CMS. */
  idField?: string;
  list?: RecordListConfig;
  status?: RecordStatusMapping;
  roles?: CollectionRoles;
  /**
   * Ask the record adapter what the caller may do on each listed entry (one
   * extra store call per page, opt-in so the cost is visible). Without it, a
   * list shows every entry with the collection's rights and the store decides
   * on save. Rights are a UI hint either way: the store stays the real gate.
   */
  rowRights?: boolean;
  bulk?: RecordBulkConfig;
  preview?: RecordPreviewConfig;
};

export type CollectionDef = FileCollectionDef | RecordCollectionDef;

export type MediaConfig = {
  /** Repository directory where uploads are committed, e.g. "public/uploads". */
  dir: string;
  /** Public URL prefix the site serves `dir` from, e.g. "/uploads". */
  publicPath: string;
  /** Max upload size in bytes (default 10 MB). */
  maxBytes?: number;
  /**
   * Accepted MIME types (default: common web images and mp4/webm video).
   * SVG is not in the default list: an SVG can carry script, and uploads are
   * served from the site's own origin. Add "image/svg+xml" here to allow it
   * (only for editors you trust).
   */
  accept?: string[];
};

export type MostoCmsSchema = {
  $schema?: string;
  /** 1, or 2 when the schema uses record collections. */
  version: SchemaVersion;
  site?: { name?: string; url?: string };
  /** Locales of the site, e.g. ["it", "en"]. A field whose first path segment is a locale belongs to it. */
  locales: string[];
  defaultLocale?: string;
  media?: MediaConfig;
  collections: CollectionDef[];
};

/** A field resolved from an address: a declared field, or one item of a declared list field. */
export type ResolvedField = FieldDef & {
  /** Set when the path targets one item of a list/imageList field ("gallery.2"). */
  item?: { parent: string; index: number };
};

export const DEFAULT_MEDIA: Required<MediaConfig> = {
  dir: 'public/uploads',
  publicPath: '/uploads',
  maxBytes: 10 * 1024 * 1024,
  accept: [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
    'video/mp4',
    'video/webm',
  ],
};

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 200;

/** Identity helper for authoring a schema in TypeScript with autocompletion. */
export function defineSchema<const T extends MostoCmsSchema>(schema: T): T {
  return schema;
}

export function mediaConfig(schema: MostoCmsSchema): Required<MediaConfig> {
  return { ...DEFAULT_MEDIA, ...(schema.media ?? {}) } as Required<MediaConfig>;
}

export function labelText(label: Label | undefined, locale?: string): string {
  if (label == null) return '';
  if (typeof label === 'string') return label;
  if (locale && label[locale]) return label[locale];
  return Object.values(label)[0] ?? '';
}

export function isRecordCollection(c: CollectionDef): c is RecordCollectionDef {
  return c.storage === 'records';
}

export function isFileCollection(c: CollectionDef): c is FileCollectionDef {
  return c.storage !== 'records';
}

export function getCollection(
  schema: MostoCmsSchema,
  key: string,
): CollectionDef | undefined {
  return schema.collections.find((c) => c.key === key);
}

/**
 * Resolve a path against a collection's declared fields: an exact match, or
 * one item of a declared list/imageList field ("gallery.2" → an image field
 * that edits item 2 only). Anything else is outside the fence: undefined.
 */
export function resolveField(
  collection: CollectionDef,
  path: string,
): ResolvedField | undefined {
  const exact = collection.fields.find((f) => f.path === path);
  if (exact) return exact;

  const m = path.match(/^(.+)\.(\d+)$/);
  if (m && isIndexSegment(m[2] as string)) {
    const parent = collection.fields.find((f) => f.path === m[1]);
    if (parent && LIST_KINDS.has(parent.kind)) {
      const item: ResolvedField = {
        path,
        kind: parent.kind === 'imageList' ? 'image' : 'text',
        label: parent.label,
        item: { parent: parent.path, index: Number(m[2]) },
      };
      if (parent.maxLength != null) item.maxLength = parent.maxLength;
      if (parent.accept) item.accept = parent.accept;
      if (parent.ai) item.ai = parent.ai;
      if (parent.required) item.required = true;
      return item;
    }
  }
  return undefined;
}

/** A record collection's list block with every default applied. */
export type NormalizedListConfig = {
  columns: string[];
  search: string[];
  filters: Array<{ field: string; op: FilterOp; label?: Label }>;
  sort: { fields: string[]; default: { field: string; dir: SortDir } | null };
  pageSize: number;
};

/** Kinds shown as default list columns (a gallery is a column only when listed explicitly). */
const SCALAR_COLUMN_KINDS: ReadonlySet<FieldKind> = new Set([
  'text',
  'url',
  'image',
  'number',
  'boolean',
  'select',
  'date',
  'relation',
]);

export function recordListConfig(c: RecordCollectionDef): NormalizedListConfig {
  const l = c.list ?? {};
  return {
    columns: l.columns ?? c.fields.filter((f) => SCALAR_COLUMN_KINDS.has(f.kind)).slice(0, 4).map((f) => f.path),
    search: l.search ?? [],
    filters: l.filters ?? [],
    sort: { fields: l.sort?.fields ?? [], default: l.sort?.default ?? null },
    pageSize: l.pageSize ?? DEFAULT_PAGE_SIZE,
  };
}

/** A record collection's bulk block, normalized; null when nothing may be changed in bulk. */
export type NormalizedBulkConfig = {
  status: boolean;
  fields: Array<{ field: string; values?: StatusValue[]; label?: Label }>;
  delete: boolean;
  /** Host roles that may delete in bulk; absent = everyone with the `delete` role. */
  deleteRoles?: string[];
  maxItems: number;
};

export function recordBulkConfig(c: RecordCollectionDef): NormalizedBulkConfig | null {
  const b = c.bulk;
  if (!b) return null;
  const out: NormalizedBulkConfig = {
    status: Boolean(b.status && c.status),
    fields: (b.fields ?? []).map((f) => ({ ...f, ...(f.values ? { values: [...f.values] } : {}) })),
    delete: b.delete === true || (Array.isArray(b.delete) && b.delete.length > 0),
    ...(Array.isArray(b.delete) && b.delete.length > 0 ? { deleteRoles: [...b.delete] } : {}),
    maxItems: MAX_BULK_ITEMS,
  };
  return out.status || out.fields.length > 0 || out.delete ? out : null;
}

const PREVIEW_PLACEHOLDER = /\{([^{}]+)\}/g;

/**
 * The preview link of an entry, from the collection's `preview.url`; null when
 * there is none or a placeholder has no value.
 */
export function recordPreviewUrl(c: Pick<RecordCollectionDef, 'preview'>, entry: { id: string; values: Record<string, unknown> }): string | null {
  const tpl = c.preview?.url;
  if (!tpl) return null;
  let missing = false;
  const url = tpl.replace(PREVIEW_PLACEHOLDER, (_m, name: string) => {
    const v = name === 'id' ? entry.id : entry.values[name];
    if (v === null || v === undefined || v === '' || typeof v === 'object') {
      missing = true;
      return '';
    }
    return encodeURIComponent(String(v));
  });
  return missing ? null : url;
}

/* ------------------------------ validation ------------------------------ */

const KEY_RE = /^[A-Za-z0-9_-]+$/;
const SEGMENT_FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

/** Kinds a search box can match. */
export const SEARCHABLE_KINDS: ReadonlySet<FieldKind> = new Set(['text', 'multiline', 'url', 'select']);
/** Kinds a list can be sorted by. */
export const SORTABLE_KINDS: ReadonlySet<FieldKind> = new Set(['text', 'url', 'number', 'boolean', 'select', 'date', 'relation']);
/** Filter operators allowed for each kind. */
export const FILTER_OPS_BY_KIND: Readonly<Partial<Record<FieldKind, readonly FilterOp[]>>> = {
  text: ['eq', 'in'],
  url: ['eq'],
  select: ['eq', 'in'],
  relation: ['eq', 'in'],
  boolean: ['eq'],
  number: ['eq', 'in', 'gte', 'lte', 'range'],
  date: ['eq', 'gte', 'lte', 'range'],
};

export function isSafeRelativePath(p: string): boolean {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512) return false;
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function isLabel(v: unknown): v is Label {
  if (typeof v === 'string') return v.length > 0;
  return (
    isPlainObject(v) &&
    Object.keys(v).length > 0 &&
    Object.values(v).every((x) => typeof x === 'string')
  );
}

function isFieldPath(p: unknown): p is string {
  return (
    typeof p === 'string' &&
    p.length > 0 &&
    p.split('.').every((s) => s !== '' && !SEGMENT_FORBIDDEN.has(s))
  );
}

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);
}

/**
 * Validate an unknown value as a mosto-cms schema (version 1 or 2). Throws
 * `invalid_schema` listing every issue found; returns a deep copy on success.
 */
export function validateSchema(input: unknown): MostoCmsSchema {
  const issues: string[] = [];
  const at = (where: string, msg: string) => issues.push(`${where}: ${msg}`);

  if (!isPlainObject(input)) {
    throw new CmsError('invalid_schema', 'schema must be a JSON object', {
      issues: ['(root): not an object'],
    });
  }
  if (!(SCHEMA_VERSIONS as readonly unknown[]).includes(input.version)) {
    at('version', `must be ${SCHEMA_VERSIONS.join(' or ')}`);
  }
  const v2 = input.version === SCHEMA_VERSION_2;

  const locales = input.locales;
  if (
    !Array.isArray(locales) ||
    locales.length === 0 ||
    !locales.every((l) => typeof l === 'string' && l.length > 0)
  ) {
    at('locales', 'must be a non-empty array of locale codes');
  } else if (new Set(locales).size !== locales.length) {
    at('locales', 'must not contain duplicates');
  }
  if (input.defaultLocale !== undefined) {
    if (!Array.isArray(locales) || !locales.includes(input.defaultLocale)) {
      at('defaultLocale', 'must be one of locales');
    }
  }

  if (input.site !== undefined && !isPlainObject(input.site)) {
    at('site', 'must be an object');
  }

  if (input.media !== undefined) {
    const m = input.media;
    if (!isPlainObject(m)) at('media', 'must be an object');
    else {
      if (typeof m.dir !== 'string' || !isSafeRelativePath(m.dir)) {
        at('media.dir', 'must be a safe relative directory');
      }
      if (typeof m.publicPath !== 'string' || !m.publicPath.startsWith('/')) {
        at('media.publicPath', 'must start with "/"');
      }
      if (
        m.maxBytes !== undefined &&
        !(Number.isInteger(m.maxBytes) && (m.maxBytes as number) > 0)
      ) {
        at('media.maxBytes', 'must be a positive integer');
      }
      if (
        m.accept !== undefined &&
        !(Array.isArray(m.accept) && m.accept.every((x) => typeof x === 'string'))
      ) {
        at('media.accept', 'must be an array of MIME types');
      }
    }
  }

  const cols = input.collections;
  if (!Array.isArray(cols)) {
    at('collections', 'must be an array');
  } else {
    const keys = new Set<string>();
    const recordKeys = new Set<string>();
    for (const c of cols) {
      if (isPlainObject(c) && c.storage === 'records' && typeof c.key === 'string') recordKeys.add(c.key);
    }
    cols.forEach((c, ci) => {
      const w = `collections[${ci}]`;
      if (!isPlainObject(c)) return at(w, 'must be an object');
      if (typeof c.key !== 'string' || !KEY_RE.test(c.key)) {
        at(`${w}.key`, 'must match [A-Za-z0-9_-]+');
      } else if (keys.has(c.key)) {
        at(`${w}.key`, `duplicate key "${c.key}"`);
      } else keys.add(c.key);

      const records = c.storage === 'records';
      if (c.storage !== undefined && c.storage !== 'file' && !records) {
        at(`${w}.storage`, 'must be "file" or "records"');
      }
      if (records && !v2) at(`${w}.storage`, 'record collections need "version": 2');

      if (records) {
        if (c.file !== undefined) {
          at(`${w}.file`, 'record collections have no file (where they live is set in the host app)');
        }
        if (c.idField !== undefined && !isFieldPath(c.idField)) {
          at(`${w}.idField`, 'must be a property name');
        }
        if (c.type !== undefined && c.type !== 'list') {
          at(`${w}.type`, 'must be "list" (or absent) for record collections');
        }
      } else {
        if (
          typeof c.file !== 'string' ||
          !isSafeRelativePath(c.file) ||
          !c.file.endsWith('.json')
        ) {
          at(`${w}.file`, 'must be a safe relative path to a .json file');
        }
        if (typeof c.idField !== 'string' || !isFieldPath(c.idField)) {
          at(`${w}.idField`, 'must be a property name');
        }
        if (c.type !== 'single' && c.type !== 'list') {
          at(`${w}.type`, 'must be "single" or "list"');
        }
        // Record-only blocks on a file collection are ignored, as v1 always
        // ignored unknown properties: every v1 schema stays valid.
      }
      if (!isLabel(c.label)) at(`${w}.label`, 'must be a string or a locale map');
      if (c.description !== undefined && !isLabel(c.description)) {
        at(`${w}.description`, 'must be a string or a locale map');
      }
      if (c.titleField !== undefined && typeof c.titleField !== 'string') {
        at(`${w}.titleField`, 'must be a string');
      }
      if (!Array.isArray(c.fields)) return at(`${w}.fields`, 'must be an array');
      const fields = new Map<string, Record<string, unknown>>();
      c.fields.forEach((f, fi) => {
        const fw = `${w}.fields[${fi}]`;
        if (!isPlainObject(f)) return at(fw, 'must be an object');
        if (!isFieldPath(f.path)) at(`${fw}.path`, 'must be a dot-path');
        else if (fields.has(f.path)) at(`${fw}.path`, `duplicate path "${f.path}"`);
        else fields.set(f.path, f);
        validateField(f, fw, records, recordKeys, at);
      });
      if (records) validateRecordBlocks(c, w, fields, at);
    });
  }

  if (issues.length > 0) {
    throw new CmsError(
      'invalid_schema',
      `invalid mosto-cms schema (${issues.length} issue${issues.length > 1 ? 's' : ''})`,
      { issues },
    );
  }
  return structuredClone(input) as MostoCmsSchema;
}

type At = (where: string, msg: string) => void;

function validateField(
  f: Record<string, unknown>,
  fw: string,
  records: boolean,
  recordKeys: ReadonlySet<string>,
  at: At,
): void {
  const kind = f.kind as FieldKind;
  if (records) {
    if (!FIELD_KINDS.includes(kind)) at(`${fw}.kind`, `must be one of ${FIELD_KINDS.join(', ')}`);
  } else if (RECORD_ONLY_KINDS.has(kind)) {
    at(`${fw}.kind`, `"${kind}" is only available in record collections`);
  } else if (!FILE_FIELD_KINDS.includes(kind as FileFieldKind)) {
    at(`${fw}.kind`, `must be one of ${FILE_FIELD_KINDS.join(', ')}`);
  }
  if (!isLabel(f.label)) at(`${fw}.label`, 'must be a string or a locale map');
  if (f.description !== undefined && !isLabel(f.description)) {
    at(`${fw}.description`, 'must be a string or a locale map');
  }
  if (f.required !== undefined && typeof f.required !== 'boolean') {
    at(`${fw}.required`, 'must be a boolean');
  }
  for (const k of ['maxLength', 'maxItems'] as const) {
    if (f[k] !== undefined && !(Number.isInteger(f[k]) && (f[k] as number) > 0)) {
      at(`${fw}.${k}`, 'must be a positive integer');
    }
  }
  if (
    f.accept !== undefined &&
    !(Array.isArray(f.accept) && f.accept.every((x) => typeof x === 'string'))
  ) {
    at(`${fw}.accept`, 'must be an array of MIME types');
  }
  if (f.ai !== undefined) {
    if (!isPlainObject(f.ai)) at(`${fw}.ai`, 'must be an object');
    else {
      if (f.ai.instructions !== undefined && typeof f.ai.instructions !== 'string') {
        at(`${fw}.ai.instructions`, 'must be a string');
      }
      if (f.ai.locked !== undefined && typeof f.ai.locked !== 'boolean') {
        at(`${fw}.ai.locked`, 'must be a boolean');
      }
    }
  }

  // Kind-specific properties exist in record collections only. On a file
  // collection they are ignored, as v1 ignored every unknown property.
  if (!records) return;
  const only = (prop: string, kinds: FieldKind[]) => {
    if (f[prop] !== undefined && !kinds.includes(kind)) {
      at(`${fw}.${prop}`, `only ${kinds.join('/')} fields have it`);
      return false;
    }
    return f[prop] !== undefined;
  };
  for (const k of ['min', 'max', 'step'] as const) {
    if (only(k, ['number']) && !(typeof f[k] === 'number' && Number.isFinite(f[k]))) {
      at(`${fw}.${k}`, 'must be a finite number');
    }
  }
  if (typeof f.min === 'number' && typeof f.max === 'number' && f.min > f.max) {
    at(`${fw}.max`, 'must not be less than min');
  }
  if (typeof f.step === 'number' && !(f.step > 0)) at(`${fw}.step`, 'must be greater than 0');
  if (only('integer', ['number']) && typeof f.integer !== 'boolean') {
    at(`${fw}.integer`, 'must be a boolean');
  }
  if (only('time', ['date']) && typeof f.time !== 'boolean') at(`${fw}.time`, 'must be a boolean');
  if (only('options', ['select']) || kind === 'select') {
    const opts = f.options;
    if (!Array.isArray(opts) || opts.length === 0) {
      at(`${fw}.options`, 'a select field needs a non-empty list of options');
    } else {
      const seen = new Set<string>();
      opts.forEach((o, oi) => {
        if (!isPlainObject(o) || typeof o.value !== 'string' || o.value.length === 0 || !isLabel(o.label)) {
          return at(`${fw}.options[${oi}]`, 'must be { value: non-empty string, label }');
        }
        if (seen.has(o.value)) at(`${fw}.options[${oi}]`, `duplicate value "${o.value}"`);
        seen.add(o.value);
      });
    }
  }
  if (only('target', ['relation']) || kind === 'relation') {
    if (typeof f.target !== 'string' || !recordKeys.has(f.target)) {
      at(`${fw}.target`, 'a relation field needs the key of a record collection of this schema');
    }
  }
  if (f.readOnly !== undefined && typeof f.readOnly !== 'boolean') {
    at(`${fw}.readOnly`, 'must be a boolean');
  }
  if (only('maxBytes', ['gallery']) && !(Number.isInteger(f.maxBytes) && (f.maxBytes as number) > 0 && (f.maxBytes as number) <= GALLERY_MAX_BYTES_LIMIT)) {
    at(`${fw}.maxBytes`, `must be a positive integer up to ${GALLERY_MAX_BYTES_LIMIT}`);
  }
  if (only('altRequired', ['gallery']) && typeof f.altRequired !== 'boolean') at(`${fw}.altRequired`, 'must be a boolean');
  if (only('altMaxLength', ['gallery']) && !(Number.isInteger(f.altMaxLength) && (f.altMaxLength as number) > 0 && (f.altMaxLength as number) <= 2000)) {
    at(`${fw}.altMaxLength`, 'must be an integer from 1 to 2000');
  }
  if (kind === 'gallery') {
    if (f.required !== undefined && f.required !== false) {
      at(`${fw}.required`, 'a gallery cannot be required (a new entry has no photos until it is saved)');
    }
    if (f.maxLength !== undefined) at(`${fw}.maxLength`, 'use altMaxLength for a gallery');
    if (Array.isArray(f.accept)) {
      const bad = (f.accept as unknown[]).filter((t) => !GALLERY_TYPES.includes(t as string));
      if (bad.length > 0 || f.accept.length === 0) {
        at(`${fw}.accept`, `a gallery accepts only ${GALLERY_TYPES.join(', ')}`);
      }
    }
  }
}

function validateRecordBlocks(
  c: Record<string, unknown>,
  w: string,
  fields: ReadonlyMap<string, Record<string, unknown>>,
  at: At,
): void {
  const kindOf = (p: unknown) => (typeof p === 'string' ? (fields.get(p)?.kind as FieldKind | undefined) : undefined);
  const declared = (p: unknown, where: string): boolean => {
    if (typeof p !== 'string' || !fields.has(p)) {
      at(where, `"${String(p)}" is not a declared field`);
      return false;
    }
    return true;
  };

  if (c.list !== undefined) {
    const l = c.list;
    if (!isPlainObject(l)) at(`${w}.list`, 'must be an object');
    else {
      if (l.columns !== undefined) {
        if (!isStringList(l.columns)) at(`${w}.list.columns`, 'must be a list of field paths');
        else l.columns.forEach((p, i) => declared(p, `${w}.list.columns[${i}]`));
      }
      if (l.search !== undefined) {
        if (!isStringList(l.search)) at(`${w}.list.search`, 'must be a list of field paths');
        else
          l.search.forEach((p, i) => {
            if (declared(p, `${w}.list.search[${i}]`) && !SEARCHABLE_KINDS.has(kindOf(p) as FieldKind)) {
              at(`${w}.list.search[${i}]`, `a ${kindOf(p)} field cannot be searched`);
            }
          });
      }
      if (l.filters !== undefined) {
        if (!Array.isArray(l.filters)) at(`${w}.list.filters`, 'must be an array');
        else {
          const seen = new Set<string>();
          l.filters.forEach((flt, i) => {
            const fw = `${w}.list.filters[${i}]`;
            if (!isPlainObject(flt)) return at(fw, 'must be { field, op }');
            if (!FILTER_OPS.includes(flt.op as FilterOp)) {
              return at(`${fw}.op`, `must be one of ${FILTER_OPS.join(', ')}`);
            }
            if (!declared(flt.field, `${fw}.field`)) return;
            const allowed = FILTER_OPS_BY_KIND[kindOf(flt.field) as FieldKind] ?? [];
            if (!allowed.includes(flt.op as FilterOp)) {
              at(`${fw}.op`, `"${String(flt.op)}" does not apply to a ${kindOf(flt.field)} field`);
            }
            const k = `${String(flt.field)}:${String(flt.op)}`;
            if (seen.has(k)) at(fw, `duplicate filter ${k}`);
            seen.add(k);
            if (flt.label !== undefined && !isLabel(flt.label)) at(`${fw}.label`, 'must be a string or a locale map');
          });
        }
      }
      if (l.sort !== undefined) {
        const s = l.sort;
        if (!isPlainObject(s) || !isStringList(s.fields)) at(`${w}.list.sort`, 'must be { fields: [...], default? }');
        else {
          s.fields.forEach((p, i) => {
            if (declared(p, `${w}.list.sort.fields[${i}]`) && !SORTABLE_KINDS.has(kindOf(p) as FieldKind)) {
              at(`${w}.list.sort.fields[${i}]`, `a ${kindOf(p)} field cannot be sorted`);
            }
          });
          if (s.default !== undefined) {
            const d = s.default;
            if (!isPlainObject(d) || typeof d.field !== 'string' || !s.fields.includes(d.field) || (d.dir !== 'asc' && d.dir !== 'desc')) {
              at(`${w}.list.sort.default`, 'must be { field: one of sort.fields, dir: "asc" | "desc" }');
            }
          }
        }
      }
      if (
        l.pageSize !== undefined &&
        !(Number.isInteger(l.pageSize) && (l.pageSize as number) >= 1 && (l.pageSize as number) <= MAX_PAGE_SIZE)
      ) {
        at(`${w}.list.pageSize`, `must be an integer from 1 to ${MAX_PAGE_SIZE}`);
      }
    }
  }

  if (c.status !== undefined) {
    const s = c.status;
    if (!isPlainObject(s)) at(`${w}.status`, 'must be { field, published, draft }');
    else if (declared(s.field, `${w}.status.field`)) {
      const f = fields.get(s.field as string) as Record<string, unknown>;
      const ok = (v: unknown): boolean => {
        if (f.kind === 'boolean') return typeof v === 'boolean';
        if (f.kind === 'select') return Array.isArray(f.options) && f.options.some((o) => isPlainObject(o) && o.value === v);
        return false;
      };
      if (f.kind !== 'boolean' && f.kind !== 'select') {
        at(`${w}.status.field`, 'must be a boolean or select field');
      } else {
        if (!ok(s.published)) at(`${w}.status.published`, `must be a value of the ${String(f.kind)} field`);
        if (!ok(s.draft)) at(`${w}.status.draft`, `must be a value of the ${String(f.kind)} field`);
        if (s.published === s.draft) at(`${w}.status`, 'published and draft must differ');
      }
    }
  }

  if (c.roles !== undefined) {
    const r = c.roles;
    if (!isPlainObject(r)) at(`${w}.roles`, 'must be { read?, write?, delete? }');
    else {
      for (const k of Object.keys(r)) {
        if (k !== 'read' && k !== 'write' && k !== 'delete') at(`${w}.roles.${k}`, 'unknown (read, write, delete)');
        else if (!isStringList(r[k])) at(`${w}.roles.${k}`, 'must be a list of role names');
      }
    }
  }

  if (c.rowRights !== undefined && typeof c.rowRights !== 'boolean') at(`${w}.rowRights`, 'must be a boolean');

  if (c.bulk !== undefined) {
    const b = c.bulk;
    if (!isPlainObject(b)) at(`${w}.bulk`, 'must be { status?, fields?, delete? }');
    else {
      for (const k of Object.keys(b)) {
        if (k !== 'status' && k !== 'fields' && k !== 'delete') at(`${w}.bulk.${k}`, 'unknown (status, fields, delete)');
      }
      if (b.status !== undefined && typeof b.status !== 'boolean') at(`${w}.bulk.status`, 'must be a boolean');
      if (b.status === true) {
        const s = c.status as Record<string, unknown> | undefined;
        if (!isPlainObject(s)) at(`${w}.bulk.status`, 'needs a status block');
        else if (fields.get(s.field as string)?.readOnly === true) at(`${w}.bulk.status`, 'the status field is read-only');
      }
      if (b.delete !== undefined && typeof b.delete !== 'boolean' && !(Array.isArray(b.delete) && b.delete.length > 0 && b.delete.every((r: unknown) => typeof r === 'string' && r.length > 0))) {
        at(`${w}.bulk.delete`, 'must be a boolean or a list of roles');
      }
      if (b.fields !== undefined) {
        if (!Array.isArray(b.fields)) at(`${w}.bulk.fields`, 'must be an array');
        else {
          const seen = new Set<string>();
          const statusField = isPlainObject(c.status) ? c.status.field : undefined;
          b.fields.forEach((bf, i) => {
            const fw = `${w}.bulk.fields[${i}]`;
            if (!isPlainObject(bf)) return at(fw, 'must be { field, values?, label? }');
            for (const k of Object.keys(bf)) if (k !== 'field' && k !== 'values' && k !== 'label') at(`${fw}.${k}`, 'unknown (field, values, label)');
            if (!declared(bf.field, `${fw}.field`)) return;
            const f = fields.get(bf.field as string) as Record<string, unknown>;
            if (!BULK_FIELD_KINDS.has(f.kind as FieldKind)) at(`${fw}.field`, `a ${String(f.kind)} field cannot be changed in bulk (boolean, select, relation)`);
            if (f.readOnly === true) at(`${fw}.field`, 'is read-only');
            if (bf.field === statusField) at(`${fw}.field`, 'is the status field: use bulk.status');
            if (seen.has(bf.field as string)) at(fw, `duplicate field ${String(bf.field)}`);
            seen.add(bf.field as string);
            if (bf.values !== undefined) {
              const fits = (v: unknown) =>
                f.kind === 'boolean'
                  ? typeof v === 'boolean'
                  : f.kind === 'select'
                    ? Array.isArray(f.options) && f.options.some((o) => isPlainObject(o) && o.value === v)
                    : false;
              if (!Array.isArray(bf.values) || bf.values.length === 0) at(`${fw}.values`, 'must be a non-empty list');
              else if (f.kind === 'relation') at(`${fw}.values`, 'is not allowed on a relation field');
              else bf.values.forEach((v, j) => !fits(v) && at(`${fw}.values[${j}]`, `must be a value of the ${String(f.kind)} field`));
            }
            if (bf.label !== undefined && !isLabel(bf.label)) at(`${fw}.label`, 'must be a string or a locale map');
          });
        }
      }
    }
  }

  if (c.preview !== undefined) {
    const p = c.preview;
    if (!isPlainObject(p) || typeof p.url !== 'string') at(`${w}.preview`, 'must be { url }');
    else {
      for (const k of Object.keys(p)) if (k !== 'url') at(`${w}.preview.${k}`, 'unknown (url)');
      const url = p.url;
      if (url.length > 2000 || /[\s<>"'\\]/.test(url) || !(/^\/(?!\/)/.test(url) || /^https?:\/\/[^/]/i.test(url))) {
        at(`${w}.preview.url`, 'must be a site path ("/…") or an http(s) URL, with no spaces or quotes');
      }
      for (const m of url.matchAll(/\{([^{}]*)\}/g)) {
        const name = m[1] as string;
        if (name === 'id') continue;
        const f = fields.get(name);
        if (!f) at(`${w}.preview.url`, `{${name}} is not a declared field`);
        else if (LIST_KINDS.has(f.kind as FieldKind)) at(`${w}.preview.url`, `{${name}} is a list field`);
      }
    }
  }

  if (c.titleField !== undefined && typeof c.titleField === 'string' && !c.titleField.includes('{locale}')) {
    declared(c.titleField, `${w}.titleField`);
  }
}
