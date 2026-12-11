/**
 * Bulk changes on a record list (`updateEntries` / `deleteEntries`): the bar
 * over a selection, the actions the schema's `bulk` block declares, and the
 * report of what was done row by row. A bulk call is never atomic: every
 * entry is written on its own (its revision, its permissions), so the report
 * names each entry that was NOT changed, and why, and offers to retry them.
 */
import { useEffect, useState } from 'react';

import type { BulkItemResult, BulkResult, FieldDef, RecordValue } from '@mosto-cms/core';

import { useStore, useUi } from './context.js';
import type { MessageKey, Translate } from './i18n.js';
import { labelFor } from './model.js';
import { issueText, type RecordCollectionInfo, type RecordEntry } from './records-model.js';
import { useRecords } from './records.js';
import { useStableId } from './ui.js';

/** The protocol's cap per call; larger selections are sent in batches of this size. */
export const BULK_BATCH = 50;

export type BulkAction =
  | { kind: 'status'; online: boolean }
  | { kind: 'field'; field: string; value: RecordValue; valueLabel: string }
  | { kind: 'delete' };

export type BulkReport = {
  action: BulkAction;
  count: number;
  ok: number;
  failures: Array<{ id: string; title: string; code: string; reason: string }>;
};

const plural = (t: Translate, key: string, count: number, vars: Record<string, string | number> = {}) =>
  t(`${key}.${count === 1 ? 'one' : 'other'}` as MessageKey, { count, ...vars });

/** The values an action writes. */
export function actionValues(info: RecordCollectionInfo, action: BulkAction): Record<string, RecordValue> {
  if (action.kind === 'status' && info.status) return { [info.status.field]: action.online ? info.status.published : info.status.draft };
  if (action.kind === 'field') return { [action.field]: action.value };
  return {};
}

/** Why one entry was not changed, in plain words. */
export function failureReason(
  r: Extract<BulkItemResult, { ok: false }>,
  ctx: { action: BulkAction; fields: FieldDef[]; t: Translate; lang: string; locales: string[] },
): string {
  const { t } = ctx;
  switch (r.code) {
    case 'conflict':
      return r.reason === 'referenced' ? t('bulk.why.referenced') : t('bulk.why.conflict');
    case 'forbidden':
      return ctx.action.kind === 'delete' ? t('bulk.why.forbiddenDelete') : t('bulk.why.forbidden');
    case 'not_found':
      return t('bulk.why.not_found');
    case 'unauthorized':
      return t('bulk.why.unauthorized');
    case 'validation_failed': {
      const issue = r.issues?.[0];
      if (!issue) return t('bulk.why.other');
      const f = ctx.fields.find((x) => x.path === issue.path);
      const name = f ? labelFor(f.label, ctx.lang, ctx.locales) || f.path : issue.path;
      return `${name}: ${issueText(issue, f, t)}`;
    }
    default:
      return t('bulk.why.other');
  }
}

/** Sends an action for the given entries in batches of 50; resolves with the report. */
export async function runBulkAction(opts: {
  client: { call<T>(op: string, input?: Record<string, unknown>): Promise<T> };
  info: RecordCollectionInfo;
  action: BulkAction;
  entries: RecordEntry[];
  t: Translate;
  lang: string;
  locales: string[];
  onProgress?(done: number): void;
}): Promise<BulkReport> {
  const { client, info, action, entries } = opts;
  const results: BulkItemResult[] = [];
  for (let i = 0; i < entries.length; i += BULK_BATCH) {
    const batch = entries.slice(i, i + BULK_BATCH);
    const items = batch.map((e) => ({ id: e.id, baseRevision: e.revision }));
    const res =
      action.kind === 'delete'
        ? await client.call<BulkResult>('deleteEntries', { collection: info.key, items })
        : await client.call<BulkResult>('updateEntries', { collection: info.key, items, values: actionValues(info, action) });
    results.push(...res.results);
    opts.onProgress?.(results.length);
    // A lost session ends the run: the next batch would be refused too.
    if (res.results.some((r) => !r.ok && r.code === 'unauthorized')) {
      for (const e of entries.slice(i + BULK_BATCH)) results.push({ id: e.id, ok: false, code: 'unauthorized', message: '' });
      break;
    }
  }
  const titleOf = new Map(entries.map((e) => [e.id, e.title ?? e.id]));
  const failures = results
    .filter((r): r is Extract<BulkItemResult, { ok: false }> => !r.ok)
    .map((r) => ({ id: r.id, title: titleOf.get(r.id) ?? r.id, code: r.code, reason: failureReason(r, { action, fields: info.fields, t: opts.t, lang: opts.lang, locales: opts.locales }) }));
  return { action, count: entries.length, ok: results.filter((r) => r.ok).length, failures };
}

/** The confirmation question for an action on `count` entries. */
export function confirmText(info: RecordCollectionInfo, action: BulkAction, count: number, t: Translate, lang: string, locales: string[]) {
  if (action.kind === 'delete') {
    return { title: plural(t, 'bulk.confirmDelete', count), body: t('bulk.confirmDeleteBody'), confirmLabel: t('bulk.confirmDeleteYes'), tone: 'danger' as const };
  }
  if (action.kind === 'status') {
    return { title: plural(t, action.online ? 'bulk.confirmOnline' : 'bulk.confirmOffline', count), body: t('bulk.confirmBody'), confirmLabel: t('bulk.confirm') };
  }
  const f = info.fields.find((x) => x.path === action.field);
  const field = f ? labelFor(f.label, lang, locales) || f.path : action.field;
  return { title: plural(t, 'bulk.confirmSet', count, { field, value: action.valueLabel }), body: t('bulk.confirmBody'), confirmLabel: t('bulk.confirm') };
}

/** Entries worth trying again: not the ones that are gone, nor a lost session (signing in comes first). */
export function retryableIds(r: BulkReport): string[] {
  return r.failures.filter((f) => f.code !== 'not_found' && f.code !== 'unauthorized').map((f) => f.id);
}

/** The line that sums up a report. */
export function reportText(r: BulkReport, t: Translate): string {
  if (r.failures.length === 0) return plural(t, r.action.kind === 'delete' ? 'bulk.deletedAll' : 'bulk.doneAll', r.ok);
  if (r.ok === 0) return t('bulk.nothing');
  return t(r.action.kind === 'delete' ? 'bulk.partialDelete' : 'bulk.partial', { ok: r.ok, count: r.count });
}

/* -------------------------------- the bar -------------------------------- */

export function BulkBar({
  info,
  count,
  busy,
  progress,
  onClear,
  onAction,
}: {
  info: RecordCollectionInfo;
  count: number;
  busy: boolean;
  progress: { done: number; count: number } | null;
  onClear(): void;
  onAction(action: BulkAction): void;
}) {
  const { t } = useUi();
  const bulk = info.bulk;
  const canUpdate = info.capabilities.bulkUpdate === true;
  const canDelete = info.capabilities.bulkDelete === true;
  return (
    <div className="mc-bulkbar" role="region" aria-label={t('bulk.actions')} data-testid="mc-bulkbar">
      <div className="mc-bulkbar-count">
        <strong aria-live="polite">{plural(t, 'bulk.selected', count)}</strong>
        <button type="button" className="mc-btn mc-btn-quiet mc-btn-small" onClick={onClear} disabled={busy}>
          {t('bulk.selectNone')}
        </button>
        {progress ? (
          <span className="mc-bulkbar-progress" role="status">
            <span className="mc-spinner" aria-hidden="true" /> {t('bulk.working', { done: progress.done, count: progress.count })}
          </span>
        ) : null}
      </div>
      <div className="mc-bulkbar-actions">
        {canUpdate && bulk?.status && info.status ? (
          <>
            <button type="button" className="mc-btn mc-btn-small" disabled={busy} onClick={() => onAction({ kind: 'status', online: true })} data-testid="mc-bulk-online">
              {t('bulk.setOnline')}
            </button>
            <button type="button" className="mc-btn mc-btn-small" disabled={busy} onClick={() => onAction({ kind: 'status', online: false })} data-testid="mc-bulk-offline">
              {t('bulk.setOffline')}
            </button>
          </>
        ) : null}
        {canUpdate
          ? (bulk?.fields ?? []).map((bf) => {
              const field = info.fields.find((f) => f.path === bf.field);
              return field ? <BulkFieldControl key={bf.field} field={field} decl={bf} busy={busy} onApply={onAction} /> : null;
            })
          : null}
        {canDelete ? (
          <button type="button" className="mc-btn mc-btn-small mc-btn-danger mc-push" disabled={busy} onClick={() => onAction({ kind: 'delete' })} data-testid="mc-bulk-delete">
            {t('bulk.delete')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const NONE = '\u0000none';

/** "Set <field>: [value] Apply" for one declared bulk field (select, boolean, relation). */
function BulkFieldControl({ field, decl, busy, onApply }: { field: FieldDef; decl: NonNullable<RecordCollectionInfo['bulk']>['fields'][number]; busy: boolean; onApply(a: BulkAction): void }) {
  const store = useStore();
  const { t, lang } = useUi();
  const rec = useRecords();
  const id = useStableId('mc-bulkf');
  const locales = store.site.locales;
  const [value, setValue] = useState('');
  const [targets, setTargets] = useState<RecordEntry[] | null>(null);
  const name = decl.label ? labelFor(decl.label, lang, locales) : labelFor(field.label, lang, locales) || field.path;

  useEffect(() => {
    if (field.kind !== 'relation' || !field.target || !rec.collections.some((c) => c.key === field.target)) return;
    store.client
      .call<{ entries: RecordEntry[] }>('queryEntries', { collection: field.target, limit: 100, locale: rec.locale })
      .then((r) => {
        setTargets(r.entries);
        rec.putTitles(field.target as string, r.entries);
      })
      .catch(() => setTargets([]));
  }, [field.kind, field.target]);

  let options: Array<{ value: string; label: string }>;
  if (field.kind === 'select') {
    options = (field.options ?? []).filter((o) => !decl.values || decl.values.includes(o.value)).map((o) => ({ value: o.value, label: labelFor(o.label, lang, locales) }));
  } else if (field.kind === 'boolean') {
    options = [
      { value: 'true', label: t('records.yes') },
      { value: 'false', label: t('records.no') },
    ].filter((o) => !decl.values || decl.values.includes(o.value === 'true'));
  } else {
    options = [...(field.required ? [] : [{ value: NONE, label: t('records.none') }]), ...(targets ?? []).map((e) => ({ value: e.id, label: e.title ?? e.id }))];
  }

  const apply = () => {
    const chosen = options.find((o) => o.value === value);
    if (!chosen) return;
    const v: RecordValue = field.kind === 'boolean' ? value === 'true' : value === NONE ? null : value;
    onApply({ kind: 'field', field: field.path, value: v, valueLabel: chosen.label });
  };

  return (
    <div className="mc-bulkfield">
      <label className="mc-sr" htmlFor={id}>
        {t('bulk.setField', { field: name })}
      </label>
      <select id={id} className="mc-select mc-input-small" value={value} disabled={busy} onChange={(e) => setValue(e.target.value)} data-testid={`mc-bulk-field-${field.path}`}>
        <option value="">{t('bulk.setField', { field: name })}…</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <button type="button" className="mc-btn mc-btn-small" disabled={busy || value === ''} onClick={apply} data-testid={`mc-bulk-apply-${field.path}`}>
        {t('bulk.apply')}
      </button>
    </div>
  );
}

/* ------------------------------- the report ------------------------------- */

export function BulkReportNotice({ report, busy, onRetry, onClose }: { report: BulkReport; busy: boolean; onRetry(): void; onClose(): void }) {
  const { t } = useUi();
  const retryable = retryableIds(report).length;
  return (
    <div className={`mc-notice mc-bulk-report${report.failures.length === 0 ? ' mc-notice-ok' : ''}`} role={report.failures.length > 0 ? 'alert' : 'status'} data-testid="mc-bulk-report">
      <div>{reportText(report, t)}</div>
      {report.failures.length > 0 ? (
        <ul className="mc-bulk-failures">
          {report.failures.map((f) => (
            <li key={f.id}>
              <strong>{f.title}</strong>: {f.reason}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="mc-row">
        {retryable > 0 ? (
          <button type="button" className="mc-btn mc-btn-primary mc-btn-small" disabled={busy} onClick={onRetry} data-testid="mc-bulk-retry">
            {plural(t, 'bulk.retry', retryable)}
          </button>
        ) : null}
        <button type="button" className="mc-btn mc-btn-small" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
    </div>
  );
}
