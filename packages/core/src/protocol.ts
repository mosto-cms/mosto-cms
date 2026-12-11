/**
 * Transport-agnostic request handling for mosto-cms/1 and mosto-cms/2.
 *
 * An HTTP transport (e.g. `POST /api/mosto-cms`) authenticates the caller,
 * builds a `Cms` scoped to that caller, then hands the parsed JSON body to
 * `handleRequest`. Input is validated here, so every transport gets the same
 * `bad_request` errors.
 */
import {
  operationsFor,
  PROTOCOL_VERSION,
  type Change,
  type Cms,
  type OperationName,
  type ProtocolVersion,
} from './cms.js';
import { CmsError, ERROR_HTTP_STATUS, toCmsError, type CmsErrorCode } from './errors.js';
import type { BulkItem, Filter, QueryInput, Sort, Values } from './records.js';

export type ProtocolRequest = { op: OperationName; input?: Record<string, unknown> };

export type ProtocolSuccess = { ok: true; protocol: ProtocolVersion; result: unknown };
export type ProtocolFailure = {
  ok: false;
  protocol: ProtocolVersion;
  error: { code: CmsErrorCode; message: string; details?: Record<string, unknown> };
};
export type ProtocolResponse = ProtocolSuccess | ProtocolFailure;

function obj(v: unknown, where: string): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new CmsError('bad_request', `${where} must be an object`);
  }
  return v as Record<string, unknown>;
}

function str(v: unknown, where: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw new CmsError('bad_request', `${where} must be a non-empty string`);
  }
  return v;
}

function optStr(v: unknown, where: string): string | undefined {
  return v === undefined ? undefined : str(v, where);
}

function value(v: unknown, where: string): string | string[] {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
  throw new CmsError('bad_request', `${where} must be a string or an array of strings`);
}

function changes(v: unknown): Change[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw new CmsError('bad_request', 'input.changes must be a non-empty array');
  }
  if (v.length > 500) throw new CmsError('too_large', 'at most 500 changes per call');
  return v.map((raw, i) => {
    const c = obj(raw, `changes[${i}]`);
    const out: Change = {
      collection: str(c.collection, `changes[${i}].collection`),
      id: str(c.id, `changes[${i}].id`),
      path: str(c.path, `changes[${i}].path`),
      value: value(c.value, `changes[${i}].value`),
    };
    if (c.before !== undefined) out.before = value(c.before, `changes[${i}].before`);
    return out;
  });
}

function optBool(v: unknown, where: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new CmsError('bad_request', `${where} must be a boolean`);
  return v;
}

/** Record values: an object of field path → value (checked against the schema by the Cms). */
function values(v: unknown, where: string): Values {
  const o = obj(v, where);
  if (v == null) throw new CmsError('bad_request', `${where} must be an object`);
  if (Object.keys(o).length > 500) throw new CmsError('too_large', 'at most 500 values per call');
  return o as Values;
}

/** The query part of `queryEntries`; filters and sort are checked against the schema by the Cms. */
function queryInput(i: Record<string, unknown>): QueryInput {
  const q: QueryInput = {};
  if (i.search !== undefined) {
    if (typeof i.search !== 'string') throw new CmsError('bad_request', 'input.search must be a string');
    q.search = i.search;
  }
  if (i.filters !== undefined) {
    if (!Array.isArray(i.filters)) throw new CmsError('bad_request', 'input.filters must be an array');
    q.filters = i.filters as Filter[];
  }
  if (i.sort !== undefined) {
    if (!Array.isArray(i.sort)) throw new CmsError('bad_request', 'input.sort must be an array');
    q.sort = i.sort as Sort[];
  }
  if (i.limit !== undefined) {
    if (typeof i.limit !== 'number') throw new CmsError('bad_request', 'input.limit must be a number');
    q.limit = i.limit;
  }
  const cursor = optStr(i.cursor, 'input.cursor');
  if (cursor !== undefined) q.cursor = cursor;
  const withTotal = optBool(i.withTotal, 'input.withTotal');
  if (withTotal !== undefined) q.withTotal = withTotal;
  return q;
}

/**
 * Parse and validate a raw request body. Throws `bad_request`. Record
 * operations exist only for `mosto-cms/2`: for a v1 client they are unknown
 * ops, exactly as before they existed.
 */
export function parseRequest(body: unknown, protocol: ProtocolVersion = PROTOCOL_VERSION): ProtocolRequest {
  const b = obj(body, 'body');
  const ops = operationsFor(protocol);
  if (typeof b.op !== 'string' || !(ops as readonly string[]).includes(b.op)) {
    throw new CmsError('bad_request', `unknown op "${String(b.op)}"`, { operations: [...ops] });
  }
  return { op: b.op as OperationName, input: obj(b.input, 'input') };
}

/** Run one already-parsed request against a Cms. Throws CmsError. */
export async function dispatch(cms: Cms, req: ProtocolRequest): Promise<unknown> {
  const i = req.input ?? {};
  switch (req.op) {
    case 'describe':
      return cms.describe();
    case 'listEditableFields':
      return cms.listEditableFields({ ...(i.collection !== undefined ? { collection: str(i.collection, 'input.collection') } : {}) });
    case 'listEntries': {
      const locale = optStr(i.locale, 'input.locale');
      return cms.listEntries({ collection: str(i.collection, 'input.collection'), ...(locale ? { locale } : {}) });
    }
    case 'getField': {
      const path = optStr(i.path, 'input.path');
      return cms.getField({
        collection: str(i.collection, 'input.collection'),
        id: str(i.id, 'input.id'),
        ...(path ? { path } : {}),
      });
    }
    case 'previewChange':
      return cms.previewChange({ changes: changes(i.changes) });
    case 'publish': {
      const message = i.message === undefined ? undefined : String(i.message);
      let baseRevisions: Record<string, string> | undefined;
      if (i.baseRevisions !== undefined) {
        const br = obj(i.baseRevisions, 'input.baseRevisions');
        baseRevisions = Object.fromEntries(
          Object.entries(br).map(([k, v]) => [k, str(v, `input.baseRevisions.${k}`)]),
        );
      }
      return cms.publish({
        changes: changes(i.changes),
        ...(message !== undefined ? { message } : {}),
        ...(baseRevisions ? { baseRevisions } : {}),
      });
    }
    case 'uploadAsset': {
      let field: { collection: string; path: string } | undefined;
      if (i.field !== undefined) {
        const f = obj(i.field, 'input.field');
        field = { collection: str(f.collection, 'input.field.collection'), path: str(f.path, 'input.field.path') };
      }
      return cms.uploadAsset({
        filename: str(i.filename, 'input.filename'),
        contentType: str(i.contentType, 'input.contentType'),
        dataBase64: str(i.dataBase64, 'input.dataBase64'),
        ...(field ? { field } : {}),
      });
    }
    case 'history': {
      const collection = optStr(i.collection, 'input.collection');
      if (i.limit !== undefined && typeof i.limit !== 'number') {
        throw new CmsError('bad_request', 'input.limit must be a number');
      }
      return cms.history({
        ...(typeof i.limit === 'number' ? { limit: i.limit } : {}),
        ...(collection ? { collection } : {}),
      });
    }
    case 'revert': {
      const message = optStr(i.message, 'input.message');
      return cms.revert({
        revision: str(i.revision, 'input.revision'),
        ...(message ? { message } : {}),
        ...(i.force === true ? { force: true } : {}),
      });
    }
    case 'queryEntries': {
      const locale = optStr(i.locale, 'input.locale');
      const withPermissions = optBool(i.withPermissions, 'input.withPermissions');
      return cms.queryEntries({
        collection: str(i.collection, 'input.collection'),
        ...queryInput(i),
        ...(locale ? { locale } : {}),
        ...(withPermissions ? { withPermissions } : {}),
      });
    }
    case 'getEntry': {
      const locale = optStr(i.locale, 'input.locale');
      const withPermissions = optBool(i.withPermissions, 'input.withPermissions');
      return cms.getEntry({
        collection: str(i.collection, 'input.collection'),
        id: str(i.id, 'input.id'),
        ...(locale ? { locale } : {}),
        ...(withPermissions ? { withPermissions } : {}),
      });
    }
    case 'createEntry': {
      const locale = optStr(i.locale, 'input.locale');
      return cms.createEntry({
        collection: str(i.collection, 'input.collection'),
        values: values(i.values, 'input.values'),
        ...(locale ? { locale } : {}),
      });
    }
    case 'updateEntry': {
      const locale = optStr(i.locale, 'input.locale');
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      return cms.updateEntry({
        collection: str(i.collection, 'input.collection'),
        id: str(i.id, 'input.id'),
        values: values(i.values, 'input.values'),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(locale ? { locale } : {}),
      });
    }
    case 'deleteEntry': {
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      return cms.deleteEntry({
        collection: str(i.collection, 'input.collection'),
        id: str(i.id, 'input.id'),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
      });
    }
    case 'updateEntries':
      return cms.updateEntries({
        collection: str(i.collection, 'input.collection'),
        items: i.items as BulkItem[],
        values: values(i.values, 'input.values'),
      });
    case 'deleteEntries':
      return cms.deleteEntries({ collection: str(i.collection, 'input.collection'), items: i.items as BulkItem[] });
    case 'entryHistory': {
      if (i.limit !== undefined && typeof i.limit !== 'number') {
        throw new CmsError('bad_request', 'input.limit must be a number');
      }
      const cursor = optStr(i.cursor, 'input.cursor');
      return cms.entryHistory({
        collection: str(i.collection, 'input.collection'),
        id: str(i.id, 'input.id'),
        ...(typeof i.limit === 'number' ? { limit: i.limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      });
    }
    case 'uploadRecordMedia': {
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      if (i.alt !== undefined && i.alt !== null && typeof i.alt !== 'string') throw new CmsError('bad_request', 'input.alt must be a string or null');
      return cms.uploadRecordMedia({
        ...mediaTarget(i),
        contentType: str(i.contentType, 'input.contentType'),
        dataBase64: str(i.dataBase64, 'input.dataBase64'),
        ...(i.alt !== undefined ? { alt: i.alt as string | null } : {}),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
      });
    }
    case 'reorderRecordMedia': {
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      if (!Array.isArray(i.order) || !i.order.every((x) => typeof x === 'string')) {
        throw new CmsError('bad_request', 'input.order must be an array of photo ids');
      }
      return cms.reorderRecordMedia({ ...mediaTarget(i), order: i.order as string[], ...(baseRevision !== undefined ? { baseRevision } : {}) });
    }
    case 'updateRecordMedia': {
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      if (!('alt' in i) || (i.alt !== null && typeof i.alt !== 'string')) throw new CmsError('bad_request', 'input.alt must be a string or null');
      return cms.updateRecordMedia({
        ...mediaTarget(i),
        mediaId: str(i.mediaId, 'input.mediaId'),
        alt: i.alt as string | null,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
      });
    }
    case 'removeRecordMedia': {
      const baseRevision = optStr(i.baseRevision, 'input.baseRevision');
      return cms.removeRecordMedia({ ...mediaTarget(i), mediaId: str(i.mediaId, 'input.mediaId'), ...(baseRevision !== undefined ? { baseRevision } : {}) });
    }
  }
}

function mediaTarget(i: Record<string, unknown>): { collection: string; id: string; field: string } {
  return { collection: str(i.collection, 'input.collection'), id: str(i.id, 'input.id'), field: str(i.field, 'input.field') };
}

/**
 * Full request cycle: parse, dispatch, and wrap the outcome in the standard
 * envelope with a suggested HTTP status. Never throws.
 */
export async function handleRequest(
  cms: Cms,
  body: unknown,
): Promise<{ status: number; body: ProtocolResponse }> {
  try {
    const result = await dispatch(cms, parseRequest(body, cms.protocol));
    return { status: 200, body: { ok: true, protocol: cms.protocol, result } };
  } catch (err) {
    const e = toCmsError(err);
    return {
      status: ERROR_HTTP_STATUS[e.code],
      body: { ok: false, protocol: cms.protocol, error: e.toJSON() },
    };
  }
}

/** Helper for transports: an `unauthorized` response without touching the Cms. */
export function unauthorizedResponse(message = 'missing or invalid key'): {
  status: number;
  body: ProtocolFailure;
} {
  return {
    status: 401,
    body: { ok: false, protocol: PROTOCOL_VERSION, error: { code: 'unauthorized', message } },
  };
}
