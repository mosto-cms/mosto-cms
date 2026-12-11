/**
 * Record collections in the admin: the pure logic behind the list view and
 * the record form (form inputs ↔ protocol values, changed fields, client
 * checks, filters, cell text, the online/offline status). No React, no DOM.
 */
import {
  checkRecordValue,
  type FieldDef,
  type Filter,
  type FilterOp,
  type Label,
  type RecordCollectionInfo,
  type RecordEntry,
  type RecordStatusMapping,
  type RecordValue,
  type Sort,
  type ValueIssue,
  type Values,
} from '@mosto-cms/core';

import type { MessageKey, Translate } from './i18n.js';
import { isMediaKind, labelFor } from './model.js';

export type { RecordCollectionInfo, RecordEntry };

/** What a form control holds: text for most kinds, a flag, or a list. */
export type FormInput = string | boolean | string[] | null;
export type FormInputs = Record<string, FormInput>;

/**
 * A field the record form sends. `readOnly` fields are the store's own;
 * media fields wait for a media adapter (uploads for records are not
 * available yet), so the form shows them without changing them.
 */
export function isWritable(field: FieldDef): boolean {
  return !field.readOnly && !isMediaKind(field.kind) && field.kind !== 'gallery';
}

/** Kinds a list cell shows as a thumbnail: an image, or a gallery's first photo (its cover). */
export function isThumbKind(kind: string | undefined): boolean {
  return kind === 'image' || kind === 'gallery';
}

/** The thumbnail address of a list cell, or ''. */
export function thumbOf(field: FieldDef, value: RecordValue | undefined): string {
  if (field.kind === 'gallery') {
    const first = Array.isArray(value) ? (value[0] as unknown) : null;
    return first && typeof first === 'object' && typeof (first as { url?: unknown }).url === 'string' ? (first as { url: string }).url : '';
  }
  return typeof value === 'string' ? value : '';
}

const pad = (n: number) => String(n).padStart(2, '0');

/** RFC 3339 → the `datetime-local` input's local `YYYY-MM-DDTHH:mm`. */
export function isoToLocalInput(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The `datetime-local` input's local time → RFC 3339 in UTC. */
export function localInputToIso(local: string): string {
  const t = Date.parse(local);
  return Number.isFinite(t) ? new Date(t).toISOString() : local;
}

/** A stored value as its form control shows it. */
export function toInput(field: FieldDef, value: RecordValue | undefined): FormInput {
  const v = value ?? null;
  switch (field.kind) {
    case 'gallery':
      // Photos are not a form input: the photo grid saves them on its own.
      return null;
    case 'boolean':
      return typeof v === 'boolean' ? v : null;
    case 'list':
    case 'imageList':
      return Array.isArray(v) ? v.map(String) : [];
    case 'number':
      return typeof v === 'number' ? String(v) : '';
    case 'date':
      if (typeof v !== 'string') return '';
      return field.time ? isoToLocalInput(v) : v;
    default:
      return typeof v === 'string' ? v : v == null ? '' : String(v);
  }
}

/** A form control's content as the protocol value (an empty control clears the field). */
export function fromInput(field: FieldDef, input: FormInput | undefined): RecordValue {
  const v = input ?? null;
  switch (field.kind) {
    case 'boolean':
      return typeof v === 'boolean' ? v : null;
    case 'list':
    case 'imageList':
      return Array.isArray(v) && v.length > 0 ? v : null;
    case 'number': {
      if (typeof v !== 'string' || v.trim() === '') return null;
      const n = Number(v.trim().replace(',', '.'));
      // Not a number: kept as text, so the check says "expects a number".
      return Number.isFinite(n) ? n : v;
    }
    case 'date':
      if (typeof v !== 'string' || v === '') return null;
      return field.time ? localInputToIso(v) : v;
    default:
      return typeof v === 'string' && v !== '' ? v : null;
  }
}

/** A stored value compared the way the form sees it (empty string, empty list and null are the same). */
function normalized(field: FieldDef, value: RecordValue | undefined): RecordValue {
  return fromInput(field, toInput(field, value));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The form's starting inputs: an entry's values, or empty controls for a new one. */
export function initialInputs(fields: FieldDef[], values: Values = {}): FormInputs {
  const out: FormInputs = {};
  for (const f of fields) out[f.path] = toInput(f, values[f.path]);
  return out;
}

/** Writable fields whose value differs from the entry as read: what `updateEntry` sends. */
export function changedValues(fields: FieldDef[], original: Values, inputs: FormInputs): Values {
  const out: Values = {};
  for (const f of fields) {
    if (!isWritable(f) || !(f.path in inputs)) continue;
    const next = fromInput(f, inputs[f.path]);
    if (!same(next, normalized(f, original[f.path]))) out[f.path] = next;
  }
  return out;
}

/** Writable fields with a value: what `createEntry` sends. */
export function createValues(fields: FieldDef[], inputs: FormInputs): Values {
  const out: Values = {};
  for (const f of fields) {
    if (!isWritable(f)) continue;
    const v = fromInput(f, inputs[f.path]);
    if (v !== null) out[f.path] = v;
  }
  return out;
}

/**
 * The same checks as the server, before sending: the values about to be
 * sent, plus (on create) every required writable field left empty.
 */
export function checkValues(fields: FieldDef[], values: Values, mode: 'create' | 'update'): ValueIssue[] {
  const issues: ValueIssue[] = [];
  for (const f of fields) {
    if (!isWritable(f)) continue;
    const given = Object.prototype.hasOwnProperty.call(values, f.path);
    if (!given) {
      if (mode === 'create' && f.required) issues.push({ path: f.path, code: 'required', message: 'is required' });
      continue;
    }
    const issue = checkRecordValue(f, values[f.path]);
    if (issue) issues.push({ ...issue, path: f.path });
  }
  return issues;
}

/** The issues of a `validation_failed` answer, by field path (list items fold into their field). */
export function issuesByField(issues: unknown, fields: FieldDef[]): Record<string, ValueIssue> {
  const out: Record<string, ValueIssue> = {};
  if (!Array.isArray(issues)) return out;
  const paths = new Set(fields.map((f) => f.path));
  for (const raw of issues) {
    if (!raw || typeof raw !== 'object') continue;
    const i = raw as Partial<ValueIssue>;
    if (typeof i.path !== 'string') continue;
    let path = i.path;
    if (!paths.has(path)) {
      const m = /^(.+)\.\d+$/.exec(path);
      if (m && paths.has(m[1] as string)) path = m[1] as string;
    }
    if (!out[path]) out[path] = { path, code: (i.code ?? 'type') as ValueIssue['code'], message: String(i.message ?? '') };
  }
  return out;
}

/** A field problem in the editor's language. */
export function issueText(issue: ValueIssue, field: FieldDef | undefined, t: Translate): string {
  const vars = {
    min: field?.min ?? '',
    max: field?.max ?? '',
    step: field?.step ?? '',
    limit: field?.maxLength ?? field?.maxItems ?? '',
  };
  const key = `issue.${issue.code}` as MessageKey;
  const text = t(key, vars);
  return text === key ? t('issue.type') : text;
}

/* ------------------------------ list view ------------------------------ */

export type SortState = { field: string; dir: 'asc' | 'desc' } | null;

/** One declared filter's control value: text, chosen options, or a min/max pair. */
export type FilterInput = string | string[] | { min: string; max: string };

function typed(field: FieldDef | undefined, s: string): string | number | boolean {
  if (field?.kind === 'number') {
    const n = Number(s.replace(',', '.'));
    return Number.isFinite(n) ? n : s;
  }
  if (field?.kind === 'boolean') return s === 'true';
  return s;
}

/** The filters to send, from the controls (empty controls are left out). */
export function buildFilters(declared: Array<{ field: string; op: FilterOp }>, fields: FieldDef[], inputs: Record<number, FilterInput | undefined>): Filter[] {
  const out: Filter[] = [];
  declared.forEach((d, i) => {
    const v = inputs[i];
    const field = fields.find((f) => f.path === d.field);
    if (v == null) return;
    if (d.op === 'in') {
      const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => x.trim()).filter(Boolean);
      if (list.length > 0) out.push({ field: d.field, op: 'in', value: list.map((x) => typed(field, x) as string | number) });
      return;
    }
    if (d.op === 'range') {
      if (typeof v !== 'object' || Array.isArray(v)) return;
      const value: { min?: string | number; max?: string | number } = {};
      if (v.min.trim() !== '') value.min = typed(field, v.min.trim()) as string | number;
      if (v.max.trim() !== '') value.max = typed(field, v.max.trim()) as string | number;
      if (value.min !== undefined || value.max !== undefined) out.push({ field: d.field, op: 'range', value });
      return;
    }
    const s = Array.isArray(v) ? (v[0] ?? '') : typeof v === 'string' ? v : '';
    if (s.trim() === '') return;
    if (d.op === 'eq') out.push({ field: d.field, op: 'eq', value: typed(field, s.trim()) });
    else out.push({ field: d.field, op: d.op, value: typed(field, s.trim()) as string | number });
  });
  return out;
}

/** The sort to send: the editor's choice, or nothing (the server applies the schema's default). */
export function sortParam(sort: SortState): Sort[] | undefined {
  return sort ? [{ field: sort.field, dir: sort.dir }] : undefined;
}

/** Clicking a column header: ascending first, then descending. */
export function nextSort(current: SortState, field: string): SortState {
  if (current?.field === field) return { field, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { field, dir: 'asc' };
}

/* ------------------------------- status -------------------------------- */

export function isPublished(status: RecordStatusMapping, value: RecordValue | undefined): boolean {
  return value === status.published;
}

/** The value the online/offline toggle writes: offline when online, online otherwise. */
export function toggledStatus(status: RecordStatusMapping, value: RecordValue | undefined): string | boolean {
  return isPublished(status, value) ? status.draft : status.published;
}

/* ----------------------------- cell text ------------------------------ */

export function optionLabel(field: FieldDef, value: string, lang: string, locales: string[]): string {
  const o = field.options?.find((x) => x.value === value);
  return o ? labelFor(o.label as Label, lang, locales) : value;
}

const LOCALE_TAG: Record<string, string> = { it: 'it-IT', en: 'en-GB' };

/** A value as a list cell shows it. Relations show the target's title when known. */
export function cellText(field: FieldDef, value: RecordValue | undefined, ctx: { lang: string; locales: string[]; t: Translate; relationTitle?: (id: string) => string | undefined }): string {
  const v = value ?? null;
  if (v === null || v === '') return '';
  const tag = LOCALE_TAG[ctx.lang] ?? ctx.lang;
  switch (field.kind) {
    case 'boolean':
      return v === true ? ctx.t('records.yes') : ctx.t('records.no');
    case 'number':
      return typeof v === 'number' ? v.toLocaleString(tag, { maximumFractionDigits: 6 }) : String(v);
    case 'select':
      return optionLabel(field, String(v), ctx.lang, ctx.locales);
    case 'date': {
      if (typeof v !== 'string') return '';
      if (!field.time) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
        if (!m) return v;
        return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toLocaleDateString(tag, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      }
      const t = Date.parse(v);
      return Number.isFinite(t) ? new Date(t).toLocaleString(tag, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : v;
    }
    case 'relation':
      return ctx.relationTitle?.(String(v)) ?? String(v);
    case 'list':
    case 'imageList':
      return Array.isArray(v) ? v.join(', ') : String(v);
    default:
      return String(v);
  }
}
