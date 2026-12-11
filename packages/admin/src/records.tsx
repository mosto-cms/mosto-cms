/**
 * Record collections (`mosto-cms/2`): a list view driven by the schema's
 * `list` block (columns, search, filters, sort, cursor pages, the
 * online/offline status) and a record form (one input per field kind).
 *
 * Saving is per record: one form, one write (`createEntry` / `updateEntry`
 * with the revision the editor read), never the site's global Publish. A
 * refused write is never shown as saved.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { recordPreviewUrl, type FieldDef, type RecordRights, type ValueIssue } from '@mosto-cms/core';

import { AdminError } from './client.js';
import { useStore, useUi } from './context.js';
import type { Confirm } from './dialog.js';
import { ListControl } from './field-editor.js';
import { GalleryField } from './gallery.js';
import { labelFor, splitLocale } from './model.js';
import {
  buildFilters,
  cellText,
  changedValues,
  checkValues,
  createValues,
  initialInputs,
  isPublished,
  isThumbKind,
  isWritable,
  issuesByField,
  issueText,
  nextSort,
  optionLabel,
  sortParam,
  thumbOf,
  toInput,
  toggledStatus,
  type FilterInput,
  type FormInput,
  type FormInputs,
  type RecordCollectionInfo,
  type RecordEntry,
  type SortState,
} from './records-model.js';
import { BulkBar, BulkReportNotice, confirmText, retryableIds, runBulkAction, type BulkAction, type BulkReport } from './records-bulk.js';
import { RecordHistory } from './record-history.js';
import { errorText, Notice, Spinner, useStableId } from './ui.js';

/* ------------------------------- context ------------------------------- */

export type RecordsCtx = {
  collections: RecordCollectionInfo[];
  /** The site locale used for titles (`{locale}` in `titleField`). */
  locale: string;
  confirm: Confirm;
  /** A record form has unsaved changes. */
  dirty: boolean;
  setDirty(dirty: boolean): void;
  /** Known titles by `collection:id`, for relation cells and pickers. */
  titles: Record<string, string>;
  wantTitles(collection: string, ids: string[]): void;
  putTitles(collection: string, entries: Array<Pick<RecordEntry, 'id' | 'title'>>): void;
};

export const RecordsContext = createContext<RecordsCtx | null>(null);

export function useRecords(): RecordsCtx {
  const r = useContext(RecordsContext);
  if (!r) throw new Error('Mosto CMS admin: missing records context');
  return r;
}

/** The title cache behind relation cells and pickers. */
export function useTitleCache(client: { call<T>(op: string, input?: Record<string, unknown>): Promise<T> }, locale: string) {
  const [titles, setTitles] = useState<Record<string, string>>({});
  const asked = useRef(new Set<string>());
  const titlesRef = useRef(titles);
  titlesRef.current = titles;

  const putTitles = useCallback((collection: string, entries: Array<Pick<RecordEntry, 'id' | 'title'>>) => {
    if (entries.length === 0) return;
    setTitles((t) => {
      const next = { ...t };
      for (const e of entries) next[`${collection}:${e.id}`] = e.title || e.id;
      return next;
    });
  }, []);

  const wantTitles = useCallback(
    (collection: string, ids: string[]) => {
      for (const id of new Set(ids)) {
        const key = `${collection}:${id}`;
        if (!id || titlesRef.current[key] !== undefined || asked.current.has(key)) continue;
        asked.current.add(key);
        client
          .call<RecordEntry>('getEntry', { collection, id, locale })
          .then((e) => putTitles(collection, [{ id, title: e.title ?? id }]))
          .catch(() => putTitles(collection, [{ id, title: id }]));
      }
    },
    [client, locale, putTitles],
  );
  return useMemo(() => ({ titles, wantTitles, putTitles }), [titles, wantTitles, putTitles]);
}

/* ------------------------------- helpers ------------------------------- */

function useDebounced<T>(value: T, key: string, ms: number): T {
  const [v, setV] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    const h = setTimeout(() => setV(latest.current), ms);
    return () => clearTimeout(h);
  }, [key, ms]);
  return v;
}

const errCode = (err: unknown) => (err instanceof AdminError ? err.code : 'internal');

function fieldLabel(f: FieldDef | undefined, lang: string, locales: string[], fallback = ''): string {
  if (!f) return fallback;
  const text = labelFor(f.label, lang, locales) || f.path;
  const loc = splitLocale(f.path, locales).locale;
  // "Name (EN)" unless the label already names the language.
  return loc && locales.length > 1 && !text.toUpperCase().includes(`(${loc.toUpperCase()})`) ? `${text} (${loc.toUpperCase()})` : text;
}

/* -------------------------------- view --------------------------------- */

type View = { type: 'list' } | { type: 'form'; id: string | null; can?: RecordRights | undefined };

/** One record collection: the list, and the form of one entry over it. */
export function RecordsView({ info, onExit }: { info: RecordCollectionInfo; onExit(): void }) {
  const [view, setView] = useState<View>({ type: 'list' });
  const [nonce, setNonce] = useState(0);
  return (
    <>
      {/* The list stays mounted under the form, so search, filters and pages are kept. */}
      <div hidden={view.type !== 'list'} className="mc-records">
        <RecordList info={info} nonce={nonce} onOpen={(e) => setView({ type: 'form', id: e.id, can: e.can })} onNew={() => setView({ type: 'form', id: null })} onExit={onExit} />
      </div>
      {view.type === 'form' ? (
        <RecordForm
          key={view.id ?? 'new'}
          info={info}
          id={view.id}
          can={view.can}
          onBack={() => setView({ type: 'list' })}
          onChanged={() => setNonce((n) => n + 1)}
          onCreated={(e) => setView({ type: 'form', id: e.id, can: e.can })}
        />
      ) : null}
    </>
  );
}

/* -------------------------------- list --------------------------------- */

type ListState = { entries: RecordEntry[]; next?: string | undefined; total?: number | undefined };

function RecordList({ info, nonce, onOpen, onNew, onExit }: { info: RecordCollectionInfo; nonce: number; onOpen(e: RecordEntry): void; onNew(): void; onExit(): void }) {
  const store = useStore();
  const { t, lang } = useUi();
  const rec = useRecords();
  const locales = store.site.locales;
  const fields = info.fields;
  const byPath = useMemo(() => new Map(fields.map((f) => [f.path, f])), [fields]);
  const label = labelFor(info.label, lang, locales);

  const [search, setSearch] = useState('');
  const [filterInputs, setFilterInputs] = useState<Record<number, FilterInput | undefined>>({});
  const [sort, setSort] = useState<SortState>(null);
  const [data, setData] = useState<ListState | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [progress, setProgress] = useState<{ done: number; count: number } | null>(null);
  const [report, setReport] = useState<BulkReport | null>(null);
  const seq = useRef(0);

  const rawKey = JSON.stringify({ search, filterInputs });
  const debounced = useDebounced({ search, filterInputs }, rawKey, 300);
  const filters = useMemo(() => buildFilters(info.list.filters, fields, debounced.filterInputs), [info.list.filters, fields, debounced.filterInputs]);
  const queryKey = JSON.stringify({ s: debounced.search.trim(), filters, sort, nonce });

  const query = useCallback(
    (cursor?: string) =>
      store.client.call<ListState>('queryEntries', {
        collection: info.key,
        ...(info.list.search.length > 0 && debounced.search.trim() ? { search: debounced.search.trim() } : {}),
        ...(filters.length > 0 ? { filters } : {}),
        ...(sortParam(sort) ? { sort: sortParam(sort) } : {}),
        limit: info.list.pageSize,
        ...(cursor ? { cursor } : {}),
        withTotal: true,
        withPermissions: true,
        locale: rec.locale,
      }),
    [store.client, info.key, info.list.search.length, info.list.pageSize, debounced.search, filters, sort, rec.locale],
  );

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof AdminError && err.code === 'unauthorized') store.report(err);
      else setError(errorText(err, t));
    },
    [store, t],
  );

  // First page whenever the query changes (the latest answer wins).
  useEffect(() => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    query()
      .then((r) => {
        if (my !== seq.current) return;
        setData({ entries: r.entries, next: r.next, total: r.total });
        rec.putTitles(info.key, r.entries);
      })
      .catch((err: unknown) => my === seq.current && fail(err))
      .finally(() => my === seq.current && setLoading(false));
  }, [queryKey]);

  // A new search, filter or order starts a new selection.
  const selectionKey = JSON.stringify({ s: debounced.search.trim(), filters, sort });
  useEffect(() => {
    setSelected(new Set());
    setReport(null);
  }, [selectionKey]);

  // Titles of related entries shown in relation columns.
  const relationColumns = info.list.columns.map((p) => byPath.get(p)).filter((f): f is FieldDef => f?.kind === 'relation' && Boolean(f.target));
  useEffect(() => {
    if (!data) return;
    for (const f of relationColumns) rec.wantTitles(f.target as string, data.entries.map((e) => e.values[f.path]).filter((v): v is string => typeof v === 'string'));
  }, [data]);

  const loadMore = async () => {
    if (!data?.next) return;
    const my = seq.current;
    setMore(true);
    try {
      const r = await query(data.next);
      if (my !== seq.current) return;
      setData((d) => (d ? { entries: [...d.entries, ...r.entries.filter((e) => !d.entries.some((x) => x.id === e.id))], next: r.next, total: r.total ?? d.total } : d));
      rec.putTitles(info.key, r.entries);
    } catch (err) {
      fail(err);
    } finally {
      setMore(false);
    }
  };

  const status = info.status;
  const statusField = status ? byPath.get(status.field) : undefined;
  const columns = info.list.columns.filter((p) => byPath.has(p));
  if (status && !columns.includes(status.field)) columns.push(status.field);
  const leadImage = isThumbKind(byPath.get(columns[0] ?? '')?.kind);

  const sortable = new Set(info.list.sort.fields);
  const shownSort: SortState = sort ?? info.list.sort.default;

  const toggleStatus = async (e: RecordEntry) => {
    if (!status) return;
    const value = toggledStatus(status, e.values[status.field]);
    const title = e.title ?? e.id;
    setBusyRow(e.id);
    setNotice(null);
    try {
      const r = await store.client.call<{ id: string; revision: string; entry: RecordEntry | null }>('updateEntry', {
        collection: info.key,
        id: e.id,
        values: { [status.field]: value },
        baseRevision: e.revision,
        locale: rec.locale,
      });
      const fresh: RecordEntry = r.entry ? { ...r.entry, can: e.can } : { ...e, revision: r.revision, values: { ...e.values, [status.field]: value } };
      setData((d) => (d ? { ...d, entries: d.entries.map((x) => (x.id === e.id ? fresh : x)) } : d));
      store.toast(value === status.published ? t('records.nowOnline', { title }) : t('records.nowOffline', { title }));
    } catch (err) {
      const code = errCode(err);
      if (code === 'unauthorized') store.report(err);
      else if (code === 'conflict' || code === 'not_found') {
        setNotice(t('records.listChanged'));
        seq.current++;
        const my = seq.current;
        query()
          .then((r) => my === seq.current && setData({ entries: r.entries, next: r.next, total: r.total }))
          .catch(fail);
      } else setNotice(code === 'forbidden' ? t('records.forbidden') : errorText(err, t));
    } finally {
      setBusyRow(null);
    }
  };

  /* selection and bulk changes */
  const bulkOn = info.capabilities.bulkUpdate === true || info.capabilities.bulkDelete === true;
  const canEditRow = (e: RecordEntry) => (e.can ? e.can.update : info.capabilities.update);
  const selectable = data ? data.entries.filter(canEditRow) : [];
  const allOnPage = selectable.length > 0 && selectable.every((e) => selected.has(e.id));
  const someOnPage = selectable.some((e) => selected.has(e.id));
  const toggleRow = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const reloadKeeping = async (keep: string[]) => {
    const my = ++seq.current;
    try {
      const r = await query();
      if (my !== seq.current) return;
      setData({ entries: r.entries, next: r.next, total: r.total });
      rec.putTitles(info.key, r.entries);
      const present = new Set(r.entries.map((e) => e.id));
      setSelected(new Set(keep.filter((id) => present.has(id))));
    } catch (err) {
      if (my === seq.current) fail(err);
    }
  };

  const doBulk = async (action: BulkAction, only?: string[]) => {
    const pool = data?.entries ?? [];
    const wanted = new Set(only ?? [...selected]);
    const chosen = pool.filter((e) => wanted.has(e.id) && canEditRow(e));
    if (chosen.length === 0 || progress) return;
    if (!(await rec.confirm(confirmText(info, action, chosen.length, t, lang, locales)))) return;
    setReport(null);
    setNotice(null);
    setProgress({ done: 0, count: chosen.length });
    try {
      const r = await runBulkAction({ client: store.client, info, action, entries: chosen, t, lang, locales, onProgress: (done) => setProgress({ done, count: chosen.length }) });
      setReport(r);
      if (r.failures.length === 0) store.toast(r.action.kind === 'delete' ? t(r.ok === 1 ? 'bulk.deletedAll.one' : 'bulk.deletedAll.other', { count: r.ok }) : t(r.ok === 1 ? 'bulk.doneAll.one' : 'bulk.doneAll.other', { count: r.ok }));
      await reloadKeeping(retryableIds(r));
      if (r.failures.some((f) => f.code === 'unauthorized')) store.report(new AdminError('unauthorized', t('bulk.why.unauthorized'), 401));
    } catch (err) {
      // The whole call was refused (role, values, session): nothing was written.
      if (err instanceof AdminError && err.code === 'unauthorized') store.report(err);
      else setNotice(errCode(err) === 'forbidden' ? t('records.forbidden') : errorText(err, t));
    } finally {
      setProgress(null);
    }
  };

  const hasFilters = search.trim() !== '' || Object.values(filterInputs).some((v) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim() !== '' : v ? v.min.trim() !== '' || v.max.trim() !== '' : false));
  const count = data ? (data.total !== undefined ? t('records.count', { shown: data.entries.length, total: data.total }) : t('records.countShown', { shown: data.entries.length })) : '';

  return (
    <div className="mc-content-inner mc-records-inner">
      <div className="mc-records-head">
        <button type="button" className="mc-btn mc-btn-quiet mc-btn-small mc-phone-only" style={{ alignSelf: 'flex-start' }} onClick={onExit}>
          ← {t('records.backToContent')}
        </button>
        <div className="mc-records-title">
          <div>
            <h1 className="mc-page-title">{label}</h1>
            <p className="mc-records-count" aria-live="polite">
              {loading && !data ? t('records.loading') : count}
            </p>
          </div>
          {info.capabilities.create ? (
            <button type="button" className="mc-btn mc-btn-primary" onClick={onNew} data-testid="mc-record-new">
              + {t('records.new')}
            </button>
          ) : null}
        </div>
      </div>

      <div className="mc-records-tools">
        {info.list.search.length > 0 ? (
          <div className="mc-search">
            <label className="mc-sr" htmlFor={`mc-search-${info.key}`}>
              {t('records.searchIn', { collection: label })}
            </label>
            <input id={`mc-search-${info.key}`} className="mc-input" type="search" placeholder={`${t('records.search')}…`} value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        ) : null}
        {info.list.filters.length > 0 ? (
          <div className="mc-filters" role="group" aria-label={t('records.filters')}>
            {info.list.filters.map((d, i) => (
              <FilterControl key={`${d.field}-${d.op}`} decl={d} field={byPath.get(d.field)} value={filterInputs[i]} onChange={(v) => setFilterInputs((s) => ({ ...s, [i]: v }))} />
            ))}
          </div>
        ) : null}
        {hasFilters ? (
          <div>
            <button
              type="button"
              className="mc-btn mc-btn-quiet mc-btn-small"
              onClick={() => {
                setSearch('');
                setFilterInputs({});
              }}
            >
              {t('records.clearFilters')}
            </button>
          </div>
        ) : null}
      </div>

      {notice ? (
        <Notice
          actions={
            <button type="button" className="mc-btn mc-btn-small" onClick={() => setNotice(null)}>
              {t('common.close')}
            </button>
          }
        >
          {notice}
        </Notice>
      ) : null}

      {error ? (
        <Notice
          tone="error"
          actions={
            <button
              type="button"
              className="mc-btn mc-btn-small"
              onClick={() => {
                setError(null);
                seq.current++;
                const my = seq.current;
                setLoading(true);
                query()
                  .then((r) => my === seq.current && setData({ entries: r.entries, next: r.next, total: r.total }))
                  .catch(fail)
                  .finally(() => my === seq.current && setLoading(false));
              }}
            >
              {t('common.retry')}
            </button>
          }
        >
          {error}
        </Notice>
      ) : null}

      {report ? <BulkReportNotice report={report} busy={progress !== null} onRetry={() => void doBulk(report.action, retryableIds(report))} onClose={() => setReport(null)} /> : null}

      {bulkOn && selected.size > 0 ? (
        <BulkBar info={info} count={selected.size} busy={progress !== null} progress={progress} onClear={() => setSelected(new Set())} onAction={(a) => void doBulk(a)} />
      ) : null}

      {!data && loading ? <Spinner label={t('records.loading')} /> : null}

      {data && data.entries.length === 0 && !loading && !error ? (
        <div className="mc-records-empty" role="status">
          <p>{hasFilters ? t('records.noResults') : t('records.empty')}</p>
          {!hasFilters && info.capabilities.create ? (
            <button type="button" className="mc-btn" onClick={onNew}>
              + {t('records.new')}
            </button>
          ) : null}
        </div>
      ) : null}

      {data && data.entries.length > 0 ? (
        <div className="mc-table-wrap" aria-busy={loading || undefined}>
          <table className={`mc-table${leadImage ? ' mc-table-lead-image' : ''}${bulkOn ? ' mc-table-select' : ''}`}>
            <caption className="mc-sr">{label}</caption>
            <thead>
              <tr>
                {bulkOn ? (
                  <th scope="col" className="mc-col-check" data-sticky={0}>
                    <Checkbox
                      label={t('bulk.selectPage')}
                      checked={allOnPage}
                      indeterminate={someOnPage && !allOnPage}
                      disabled={selectable.length === 0 || progress !== null}
                      onChange={() => setSelected(allOnPage ? new Set() : new Set([...selected, ...selectable.map((e) => e.id)]))}
                      testId="mc-select-page"
                    />
                  </th>
                ) : null}
                {columns.map((p, ci) => {
                  const f = byPath.get(p);
                  const name = p === status?.field ? fieldLabel(f, lang, locales) || t('records.status') : fieldLabel(f, lang, locales);
                  const sorted = shownSort?.field === p ? shownSort.dir : null;
                  return (
                    <th key={p} scope="col" data-sticky={ci === 0 ? 1 : ci === 1 && leadImage ? 2 : undefined} aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : sortable.has(p) ? 'none' : undefined} className={isThumbKind(f?.kind) ? 'mc-col-image' : undefined}>
                      {sortable.has(p) ? (
                        <button type="button" className="mc-sort" aria-label={t('records.sortBy', { field: name })} onClick={() => setSort(nextSort(shownSort, p))}>
                          {name}
                          <span aria-hidden="true" className="mc-sort-mark">
                            {sorted === 'asc' ? '↑' : sorted === 'desc' ? '↓' : '↕'}
                          </span>
                        </button>
                      ) : isThumbKind(f?.kind) ? (
                        <span className="mc-sr">{name}</span>
                      ) : (
                        name
                      )}
                    </th>
                  );
                })}
                {info.preview ? (
                  <th scope="col" className="mc-col-link">
                    <span className="mc-sr">{t('records.viewOnline')}</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => {
                const title = e.title ?? e.id;
                const editable = canEditRow(e);
                // A lock only when this row is narrower than the collection (another person's row).
                const locked = !editable && info.capabilities.update;
                const preview = info.preview && (!status || isPublished(status, e.values[status.field])) ? recordPreviewUrl({ preview: info.preview }, e) : null;
                return (
                  <tr key={e.id} className={`mc-tr${selected.has(e.id) ? ' mc-tr-selected' : ''}${locked ? ' mc-tr-locked' : ''}`} onClick={() => onOpen(e)} data-testid="mc-record-row" data-locked={locked || undefined}>
                    {bulkOn ? (
                      <td className="mc-col-check" data-sticky={0} onClick={(ev) => ev.stopPropagation()}>
                        <Checkbox label={locked ? `${t('bulk.selectRow', { title })}: ${t('records.readOnlyRow')}` : t('bulk.selectRow', { title })} checked={selected.has(e.id)} disabled={!editable || progress !== null} onChange={() => toggleRow(e.id)} />
                      </td>
                    ) : null}
                    {columns.map((p, ci) => {
                      const f = byPath.get(p) as FieldDef;
                      const sticky = ci === 0 ? 1 : ci === 1 && leadImage ? 2 : undefined;
                      const isLead = ci === 0 || (ci === 1 && leadImage);
                      let content: ReactNode;
                      if (status && p === status.field && statusField) {
                        content = <StatusPill entry={e} status={status} field={statusField} canUpdate={(e.can?.update ?? info.capabilities.update) && isWritable(statusField)} busy={busyRow === e.id} onToggle={() => void toggleStatus(e)} />;
                      } else if (isThumbKind(f.kind)) {
                        const src = thumbOf(f, e.values[p]);
                        content = src ? <img className="mc-cell-thumb" src={src} alt="" loading="lazy" /> : <span className="mc-cell-thumb mc-thumb-empty" aria-hidden="true" />;
                      } else {
                        content = cellText(f, e.values[p], { lang, locales, t, relationTitle: (id) => (f.target ? rec.titles[`${f.target}:${id}`] : undefined) });
                      }
                      return (
                        <td key={p} data-sticky={sticky} className={isThumbKind(f.kind) ? 'mc-col-image' : f.kind === 'number' ? 'mc-num' : undefined}>
                          {ci === 0 ? (
                            <button
                              type="button"
                              className="mc-open"
                              aria-label={t('records.open', { title })}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                onOpen(e);
                              }}
                            >
                              {locked && !leadImage ? <LockIcon label={t('records.readOnlyRow')} /> : null}
                              {content || <span className="mc-muted">{isLead ? title : '—'}</span>}
                            </button>
                          ) : locked && ci === 1 && leadImage ? (
                            // The lock goes next to the name, not over the photo.
                            <>
                              <LockIcon label={t('records.readOnlyRow')} />
                              {content}
                            </>
                          ) : (
                            content
                          )}
                        </td>
                      );
                    })}
                    {info.preview ? (
                      <td className="mc-col-link" onClick={(ev) => ev.stopPropagation()}>
                        {preview ? (
                          <a className="mc-view-link" href={preview} target="_blank" rel="noopener noreferrer" aria-label={t('records.viewOnlineOf', { title })} title={t('records.viewOnline')}>
                            ↗
                          </a>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {data?.next ? (
        <div>
          <button type="button" className="mc-btn" onClick={() => void loadMore()} disabled={more} data-testid="mc-load-more">
            {more ? (
              <>
                <span className="mc-spinner" aria-hidden="true" /> {t('records.loading')}
              </>
            ) : (
              t('records.loadMore')
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** A real checkbox (keyboard and screen readers for free), with an optional mixed state. */
function Checkbox({ label, checked, indeterminate = false, disabled, onChange, testId }: { label: string; checked: boolean; indeterminate?: boolean; disabled?: boolean; onChange(): void; testId?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return <input ref={ref} type="checkbox" className="mc-check" aria-label={label} checked={checked} disabled={disabled} onChange={onChange} data-testid={testId} />;
}

function LockIcon({ label }: { label: string }) {
  return (
    <span className="mc-lock" role="img" aria-label={label} title={label}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M8 1a3.5 3.5 0 0 0-3.5 3.5V7H4a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-.5V4.5A3.5 3.5 0 0 0 8 1Zm-2 3.5a2 2 0 1 1 4 0V7H6V4.5Z" />
      </svg>
    </span>
  );
}

function StatusPill({ entry, status, field, canUpdate, busy, onToggle }: { entry: RecordEntry; status: NonNullable<RecordCollectionInfo['status']>; field: FieldDef; canUpdate: boolean; busy: boolean; onToggle(): void }) {
  const { t, lang } = useUi();
  const store = useStore();
  const v = entry.values[status.field];
  const online = isPublished(status, v);
  const offline = v === status.draft || v === null || v === undefined;
  const text = online ? t('records.online') : offline || field.kind === 'boolean' ? t('records.offline') : optionLabel(field, String(v), lang, store.site.locales);
  const title = entry.title ?? entry.id;
  if (!canUpdate) {
    return <span className={`mc-pill${online ? ' mc-pill-on' : ''}`}>{text}</span>;
  }
  return (
    <button
      type="button"
      role="switch"
      aria-checked={online}
      aria-label={online ? t('records.setOffline', { title }) : t('records.setOnline', { title })}
      className={`mc-pill mc-pill-switch${online ? ' mc-pill-on' : ''}`}
      disabled={busy}
      onClick={(ev) => {
        ev.stopPropagation();
        onToggle();
      }}
    >
      <span className="mc-pill-dot" aria-hidden="true" />
      {text}
    </button>
  );
}

function FilterControl({ decl, field, value, onChange }: { decl: RecordCollectionInfo['list']['filters'][number]; field: FieldDef | undefined; value: FilterInput | undefined; onChange(v: FilterInput | undefined): void }) {
  const { t, lang } = useUi();
  const store = useStore();
  const locales = store.site.locales;
  const id = useStableId('mc-flt');
  if (!field) return null;
  const name = decl.label ? labelFor(decl.label, lang, locales) : fieldLabel(field, lang, locales);

  // Options as chips: select and boolean fields.
  if ((field.kind === 'select' || field.kind === 'boolean') && (decl.op === 'eq' || decl.op === 'in')) {
    const options = field.kind === 'boolean' ? [{ value: 'true', label: t('records.yes') }, { value: 'false', label: t('records.no') }] : (field.options ?? []).map((o) => ({ value: o.value, label: labelFor(o.label, lang, locales) }));
    const chosen = Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : [];
    const multi = decl.op === 'in';
    return (
      <div className="mc-filter" role="group" aria-labelledby={`${id}-l`}>
        <span className="mc-filter-label" id={`${id}-l`}>
          {name}
        </span>
        <div className="mc-chips">
          {options.map((o) => {
            const on = chosen.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                className="mc-chip"
                aria-pressed={on}
                onClick={() => {
                  if (multi) onChange(on ? chosen.filter((x) => x !== o.value) : [...chosen, o.value]);
                  else onChange(on ? [] : [o.value]);
                }}
              >
                {o.label}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (field.kind === 'relation' && field.target && (decl.op === 'eq' || decl.op === 'in')) {
    const current = Array.isArray(value) ? (value[0] ?? '') : typeof value === 'string' ? value : '';
    return (
      <div className="mc-filter">
        <label className="mc-filter-label" htmlFor={id}>
          {name}
        </label>
        <RelationSelect id={id} target={field.target} value={current} onChange={(v) => onChange(v ? [v] : [])} />
      </div>
    );
  }

  const inputType = field.kind === 'number' ? 'number' : field.kind === 'date' ? (field.time ? 'datetime-local' : 'date') : 'text';
  if (decl.op === 'range' || decl.op === 'gte' || decl.op === 'lte') {
    const v = value && typeof value === 'object' && !Array.isArray(value) ? value : { min: '', max: '' };
    const single = typeof value === 'string' ? value : decl.op === 'lte' ? v.max : v.min;
    if (decl.op !== 'range') {
      return (
        <div className="mc-filter">
          <label className="mc-filter-label" htmlFor={id}>
            {name} · {decl.op === 'gte' ? t('records.from') : t('records.to')}
          </label>
          <input id={id} className="mc-input mc-input-small" type={inputType} value={single} onChange={(e) => onChange(e.target.value)} />
        </div>
      );
    }
    return (
      <fieldset className="mc-filter mc-filter-range">
        <legend className="mc-filter-label">{name}</legend>
        <div className="mc-row" style={{ flexWrap: 'nowrap' }}>
          <label className="mc-sr" htmlFor={`${id}-min`}>
            {name}: {t('records.from')}
          </label>
          <input id={`${id}-min`} className="mc-input mc-input-small" type={inputType} placeholder={t('records.from')} value={v.min} onChange={(e) => onChange({ ...v, min: e.target.value })} />
          <span aria-hidden="true">–</span>
          <label className="mc-sr" htmlFor={`${id}-max`}>
            {name}: {t('records.to')}
          </label>
          <input id={`${id}-max`} className="mc-input mc-input-small" type={inputType} placeholder={t('records.to')} value={v.max} onChange={(e) => onChange({ ...v, max: e.target.value })} />
        </div>
      </fieldset>
    );
  }
  return (
    <div className="mc-filter">
      <label className="mc-filter-label" htmlFor={id}>
        {name}
      </label>
      <input id={id} className="mc-input mc-input-small" type={inputType} value={typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : ''} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** A plain select of a target collection's entries (first 100), for a relation filter. */
function RelationSelect({ id, target, value, onChange }: { id: string; target: string; value: string; onChange(v: string): void }) {
  const store = useStore();
  const { t } = useUi();
  const rec = useRecords();
  const [items, setItems] = useState<RecordEntry[] | null>(null);
  const visible = rec.collections.some((c) => c.key === target);
  useEffect(() => {
    if (!visible) return;
    store.client
      .call<{ entries: RecordEntry[] }>('queryEntries', { collection: target, limit: 100, locale: rec.locale })
      .then((r) => {
        setItems(r.entries);
        rec.putTitles(target, r.entries);
      })
      .catch(() => setItems([]));
  }, [target, visible]);
  return (
    <select id={id} className="mc-select mc-input-small" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('records.any')}</option>
      {(items ?? []).map((e) => (
        <option key={e.id} value={e.id}>
          {e.title ?? e.id}
        </option>
      ))}
    </select>
  );
}

/* -------------------------------- form --------------------------------- */

type FormError = { tone: 'warn' | 'error'; text: string; reload?: boolean };

function RecordForm({ info, id, can, onBack, onChanged, onCreated }: { info: RecordCollectionInfo; id: string | null; can?: RecordRights | undefined; onBack(): void; onChanged(): void; onCreated(e: RecordEntry): void }) {
  const store = useStore();
  const { t, lang } = useUi();
  const rec = useRecords();
  const locales = store.site.locales;
  const fields = info.fields;
  const isNew = id === null;

  const [entry, setEntry] = useState<RecordEntry | null>(null);
  const [inputs, setInputs] = useState<FormInputs>(() => (isNew ? initialInputs(fields) : {}));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Record<string, ValueIssue>>({});
  const [formError, setFormError] = useState<FormError | null>(null);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);

  const load = useCallback(async () => {
    if (isNew || id === null) return;
    setLoadError(null);
    try {
      const e = await store.client.call<RecordEntry>('getEntry', { collection: info.key, id, locale: rec.locale, withPermissions: true });
      setEntry(e);
      setInputs(initialInputs(fields, e.values));
      setIssues({});
    } catch (err) {
      if (err instanceof AdminError && err.code === 'unauthorized') store.report(err);
      else setLoadError(err instanceof AdminError && err.code === 'not_found' ? t('records.notFound') : errorText(err, t));
    }
  }, [isNew, id, store, info.key, rec.locale, fields, t]);

  useEffect(() => {
    void load();
  }, []);

  const changes = useMemo(() => (isNew ? createValues(fields, inputs) : entry ? changedValues(fields, entry.values, inputs) : {}), [isNew, fields, inputs, entry]);
  const dirty = Object.keys(changes).length > 0;
  const { setDirty } = rec;
  useEffect(() => {
    setDirty(dirty);
  }, [dirty, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  // The rights of this row as read with it (fresher than the list's), else the list's, else the collection's.
  const rights = entry?.can ?? can;
  const canUpdate = isNew ? info.capabilities.create : info.capabilities.update && (rights?.update ?? true);
  const canDelete = !isNew && info.capabilities.delete && (rights?.remove ?? true);
  const status = info.status;
  const preview = !isNew && entry && info.preview && (!status || isPublished(status, entry.values[status.field])) ? recordPreviewUrl({ preview: info.preview }, entry) : null;
  const title = isNew ? t('records.newTitle') : (entry?.title ?? id ?? '');

  const leave = async () => {
    if (dirty && !(await rec.confirm({ title: t('records.leaveTitle'), body: t('records.leaveBody'), confirmLabel: t('records.leaveConfirm') }))) return;
    setDirty(false);
    onBack();
  };

  const focusFirstIssue = (found: Record<string, ValueIssue>) => {
    const first = fields.find((f) => found[f.path]);
    if (!first) return;
    setTimeout(() => {
      const el = [...(formRef.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].find((x) => x.getAttribute('data-field') === first.path);
      el?.focus();
    }, 0);
  };

  const save = async () => {
    if (busy || !dirty) return;
    setFormError(null);
    const local = checkValues(fields, changes, isNew ? 'create' : 'update');
    if (local.length > 0) {
      const found = issuesByField(local, fields);
      setIssues(found);
      setFormError({ tone: 'error', text: t('records.checkFields') });
      focusFirstIssue(found);
      return;
    }
    setIssues({});
    setBusy('save');
    try {
      type Saved = { id: string; revision: string; entry: RecordEntry | null };
      const r = isNew
        ? await store.client.call<Saved>('createEntry', { collection: info.key, values: changes, locale: rec.locale })
        : await store.client.call<Saved>('updateEntry', { collection: info.key, id, values: changes, baseRevision: entry?.revision, locale: rec.locale });
      const saved = r.entry ?? (await store.client.call<RecordEntry>('getEntry', { collection: info.key, id: r.id, locale: rec.locale }).catch(() => null));
      setDirty(false);
      onChanged();
      if (saved) rec.putTitles(info.key, [saved]);
      store.toast(isNew ? t('records.created') : t('records.saved'));
      if (isNew) {
        onCreated(saved ?? { id: r.id, revision: r.revision, values: changes });
        return;
      }
      if (saved) {
        setEntry(saved);
        setInputs(initialInputs(fields, saved.values));
      } else {
        void load();
      }
    } catch (err) {
      const code = errCode(err);
      if (code === 'unauthorized') store.report(err);
      else if (code === 'validation_failed') {
        const found = issuesByField((err as AdminError).details.issues, fields);
        setIssues(found);
        setFormError({ tone: 'error', text: Object.keys(found).length > 0 ? t('records.checkFields') : errorText(err, t) });
        focusFirstIssue(found);
      } else if (code === 'conflict') setFormError({ tone: 'warn', text: t('records.conflict'), reload: true });
      else if (code === 'forbidden') setFormError({ tone: 'error', text: t('records.forbidden') });
      else if (code === 'not_found') setFormError({ tone: 'error', text: t('records.notFound') });
      else setFormError({ tone: 'error', text: errorText(err, t) });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!entry || busy) return;
    const ok = await rec.confirm({ title: t('records.deleteTitle', { title }), body: t('records.deleteBody'), confirmLabel: t('records.deleteConfirm'), tone: 'danger' });
    if (!ok) return;
    setFormError(null);
    setBusy('delete');
    try {
      await store.client.call('deleteEntry', { collection: info.key, id: entry.id, baseRevision: entry.revision });
      setDirty(false);
      onChanged();
      store.toast(t('records.deleted'));
      onBack();
    } catch (err) {
      const code = errCode(err);
      if (code === 'unauthorized') store.report(err);
      else if (code === 'conflict') setFormError({ tone: 'warn', text: t('records.conflict'), reload: true });
      else if (code === 'forbidden') setFormError({ tone: 'error', text: t('records.forbiddenDelete') });
      else if (code === 'not_found') setFormError({ tone: 'error', text: t('records.notFound') });
      else setFormError({ tone: 'error', text: errorText(err, t) });
    } finally {
      setBusy(null);
    }
  };

  const set = (path: string, v: FormInput) => {
    setInputs((s) => ({ ...s, [path]: v }));
    if (issues[path]) {
      setIssues((all) => {
        const next = { ...all };
        delete next[path];
        return next;
      });
    }
  };

  return (
    <div className="mc-content-inner mc-record-form">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button type="button" className="mc-btn mc-btn-quiet mc-btn-small" style={{ alignSelf: 'flex-start' }} onClick={() => void leave()}>
          ← {t('records.back')}
        </button>
        <span className="mc-eyebrow">{labelFor(info.label, lang, locales)}</span>
        <div className="mc-row" style={{ justifyContent: 'space-between' }}>
          <h1 className="mc-page-title">{title}</h1>
          {dirty ? <span className="mc-dirty">{t('records.unsaved')}</span> : null}
          {preview ? (
            <a className="mc-btn mc-btn-small" href={preview} target="_blank" rel="noopener noreferrer" aria-label={t('records.viewOnlineOf', { title })} data-testid="mc-record-preview">
              {t('records.viewOnline')} ↗
            </a>
          ) : null}
        </div>
      </div>

      {loadError ? (
        <Notice
          tone="error"
          actions={
            <button type="button" className="mc-btn mc-btn-small" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          }
        >
          {loadError}
        </Notice>
      ) : !isNew && !entry ? (
        <Spinner label={t('records.loading')} />
      ) : (
        <form
          ref={formRef}
          className="mc-record-fields"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {!canUpdate ? (
            <Notice>
              <span className="mc-row" style={{ gap: 8, flexWrap: 'nowrap', alignItems: 'flex-start' }} data-testid="mc-record-readonly">
                <LockIcon label={t('records.readOnlyRow')} />
                <span>{t('records.cannotEdit')}</span>
              </span>
            </Notice>
          ) : null}
          {fields.map((f) =>
            f.kind === 'gallery' ? (
              <GalleryField
                key={f.path}
                info={info}
                field={f}
                recordId={isNew ? null : (entry?.id ?? null)}
                initial={entry?.values[f.path]}
                canUpdate={canUpdate && !isNew}
                onChanged={() => {
                  onChanged();
                  setHistoryNonce((n) => n + 1);
                }}
              />
            ) : (
              <RecordField key={f.path} field={f} value={inputs[f.path] ?? null} issue={issues[f.path]} disabled={!canUpdate || Boolean(f.readOnly)} onChange={(v) => set(f.path, v)} />
            ),
          )}

          {formError ? (
            <Notice
              tone={formError.tone}
              actions={
                formError.reload ? (
                  <button
                    type="button"
                    className="mc-btn mc-btn-primary mc-btn-small"
                    onClick={() => {
                      setFormError(null);
                      setDirty(false);
                      onChanged();
                      void load();
                    }}
                  >
                    {t('common.reload')}
                  </button>
                ) : undefined
              }
            >
              {formError.text}
            </Notice>
          ) : null}

          <div className="mc-form-actions">
            {canUpdate ? (
            <button type="submit" className="mc-btn mc-btn-primary" disabled={!dirty || busy !== null} data-testid="mc-record-save">
              {busy === 'save' ? (
                <>
                  <span className="mc-spinner" aria-hidden="true" /> {isNew ? t('records.creating') : t('records.saving')}
                </>
              ) : isNew ? (
                t('records.create')
              ) : (
                t('records.save')
              )}
            </button>
            ) : null}
            <button type="button" className="mc-btn" onClick={() => void leave()} disabled={busy !== null}>
              {canUpdate ? t('common.cancel') : t('records.back')}
            </button>
            {canDelete ? (
              <button type="button" className="mc-btn mc-btn-danger mc-push" onClick={() => void remove()} disabled={busy !== null} data-testid="mc-record-delete">
                {busy === 'delete' ? t('records.deleting') : t('records.delete')}
              </button>
            ) : null}
          </div>
        </form>
      )}
      {!isNew && entry && info.capabilities.history ? (
        <RecordHistory
          info={info}
          id={entry.id}
          revision={entry.revision}
          nonce={historyNonce}
          canUpdate={canUpdate}
          inputs={inputs}
          onUse={(f, value) => {
            set(f.path, toInput(f, value ?? undefined));
            store.toast(t('rh.used', { field: labelFor(f.label, lang, locales) || f.path }));
            // Move to the field, so the person sees what changed (the field stays mounted: focus now).
            const el = [...(formRef.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].find((x) => x.getAttribute('data-field') === f.path);
            el?.focus({ preventScroll: true });
            el?.scrollIntoView?.({ block: 'center' });
          }}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------- fields -------------------------------- */

function RecordField({ field, value, issue, disabled, onChange }: { field: FieldDef; value: FormInput; issue: ValueIssue | undefined; disabled: boolean; onChange(v: FormInput): void }) {
  const store = useStore();
  const { t, lang } = useUi();
  const id = useStableId('mc-rf');
  const locales = store.site.locales;
  const { locale } = splitLocale(field.path, locales);
  const label = labelFor(field.label, lang, locales) || field.path;
  const desc = field.description ? labelFor(field.description, lang, locales) : '';
  const media = field.kind === 'image' || field.kind === 'imageList' || field.kind === 'video';
  const describedBy = [desc ? `${id}-d` : '', issue ? `${id}-e` : '', field.maxLength ? `${id}-c` : '', media ? `${id}-m` : ''].filter(Boolean).join(' ') || undefined;
  const common = {
    id,
    'data-field': field.path,
    disabled,
    'aria-invalid': issue ? true : undefined,
    'aria-describedby': describedBy,
    'aria-required': field.required && !field.readOnly ? true : undefined,
  } as const;
  const text = typeof value === 'string' ? value : '';

  let control: ReactNode;
  switch (field.kind) {
    case 'multiline':
      control = <textarea className="mc-textarea" rows={Math.min(10, Math.max(3, text.split('\n').length + 1))} value={text} onChange={(e) => onChange(e.target.value)} {...common} />;
      break;
    case 'number':
      control = (
        <input
          className="mc-input mc-input-number"
          type="number"
          inputMode={field.integer ? 'numeric' : 'decimal'}
          min={field.min}
          max={field.max}
          step={field.step ?? (field.integer ? 1 : 'any')}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          {...common}
        />
      );
      break;
    case 'boolean':
      control = (
        <button type="button" role="switch" aria-checked={value === true} className="mc-switch" onClick={() => onChange(value !== true)} {...common} aria-required={undefined} aria-labelledby={`${id}-l`}>
          <span className="mc-switch-track" aria-hidden="true">
            <span className="mc-switch-thumb" />
          </span>
          <span>{value === true ? t('records.yes') : t('records.no')}</span>
        </button>
      );
      break;
    case 'select':
      control = (
        <select className="mc-select" value={text} onChange={(e) => onChange(e.target.value)} {...common}>
          {!field.required || text === '' ? <option value="">{t('records.none')}</option> : null}
          {(field.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {labelFor(o.label, lang, locales)}
            </option>
          ))}
        </select>
      );
      break;
    case 'date':
      control = <input className="mc-input mc-input-date" type={field.time ? 'datetime-local' : 'date'} value={text} onChange={(e) => onChange(e.target.value)} {...common} />;
      break;
    case 'relation':
      control = <RelationPicker field={field} value={text} disabled={disabled} onChange={(v) => onChange(v)} common={common} labelId={`${id}-l`} />;
      break;
    case 'list':
      control = disabled ? (
        <input className="mc-input" value={Array.isArray(value) ? value.join(', ') : ''} readOnly {...common} />
      ) : (
        <ListControl def={field} items={Array.isArray(value) ? value : []} onChange={(v) => onChange(v)} labelId={`${id}-l`} />
      );
      break;
    case 'image':
    case 'video':
    case 'imageList': {
      const list = Array.isArray(value) ? value : text ? [text] : [];
      control = (
        <div className="mc-media">
          {list.length > 0 && field.kind !== 'video' ? (
            <ul className="mc-gallery" aria-labelledby={`${id}-l`}>
              {list.map((src, i) => (
                <li key={`${i}-${src}`} className="mc-gallery-item">
                  <img className="mc-thumb" src={src} alt={field.kind === 'imageList' ? t('field.photo', { n: i + 1 }) : label} />
                </li>
              ))}
            </ul>
          ) : null}
          <input className="mc-input" value={list.join('\n')} readOnly aria-readonly="true" {...common} disabled={false} />
          <p className="mc-desc" id={`${id}-m`}>
            {t('records.mediaReadOnly')}
          </p>
        </div>
      );
      break;
    }
    default:
      control = <input className="mc-input" type={field.kind === 'url' ? 'url' : 'text'} inputMode={field.kind === 'url' ? 'url' : undefined} value={text} onChange={(e) => onChange(e.target.value)} {...common} />;
  }

  const count = [...text].length;
  return (
    <div className={`mc-field mc-record-field${field.readOnly ? ' mc-readonly' : ''}`} role="group" aria-labelledby={`${id}-l`}>
      <div className="mc-field-head">
        <label className="mc-label" htmlFor={field.kind === 'list' && !disabled ? undefined : id} id={`${id}-l`}>
          {locale ? (
            <>
              <span className="mc-locale" aria-hidden="true">
                {locale.toUpperCase()}
              </span>{' '}
            </>
          ) : null}
          {label}
          {locale ? <span className="mc-sr"> ({locale})</span> : null}
          {field.required && !field.readOnly ? (
            <>
              <span className="mc-required" aria-hidden="true">
                {' '}
                *
              </span>
              <span className="mc-sr"> ({t('records.required')})</span>
            </>
          ) : null}
        </label>
        {field.maxLength && (field.kind === 'text' || field.kind === 'multiline' || field.kind === 'url') ? (
          <span id={`${id}-c`} className={`mc-count${count > field.maxLength ? ' mc-count-over' : ''}`}>
            {t('records.characters', { count, max: field.maxLength })}
          </span>
        ) : null}
      </div>
      {desc ? (
        <p className="mc-desc" id={`${id}-d`}>
          {desc}
        </p>
      ) : null}
      {control}
      {issue ? (
        <p className="mc-field-error" id={`${id}-e`}>
          {issueText(issue, field, t)}
        </p>
      ) : null}
    </div>
  );
}

/** Pick one entry of the target collection: a search box over `queryEntries`, the id is stored. */
function RelationPicker({ field, value, disabled, onChange, common, labelId }: { field: FieldDef; value: string; disabled: boolean; onChange(v: string): void; common: Record<string, unknown>; labelId: string }) {
  const store = useStore();
  const { t, lang } = useUi();
  const rec = useRecords();
  const id = useStableId('mc-rel');
  const target = rec.collections.find((c) => c.key === field.target);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [items, setItems] = useState<RecordEntry[] | null>(null);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const debounced = useDebounced(q, q, 250);

  useEffect(() => {
    if (value && field.target) rec.wantTitles(field.target, [value]);
  }, [value, field.target]);

  useEffect(() => {
    if (!open || !target) return;
    let live = true;
    setFailed(false);
    store.client
      .call<{ entries: RecordEntry[] }>('queryEntries', {
        collection: target.key,
        ...(target.list.search.length > 0 && debounced.trim() ? { search: debounced.trim() } : {}),
        limit: 20,
        locale: rec.locale,
      })
      .then((r) => {
        if (!live) return;
        setItems(r.entries);
        setActive(0);
        rec.putTitles(target.key, r.entries);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open, debounced, target?.key]);

  const current = value ? (rec.titles[`${field.target}:${value}`] ?? value) : '';

  // The target collection is not visible to this editor: the id, as text.
  if (!target) {
    return <input className="mc-input" value={value} readOnly aria-readonly="true" {...common} />;
  }

  const choose = (e: RecordEntry) => {
    onChange(e.id);
    setOpen(false);
    setQ('');
    toggle.current?.focus();
  };
  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  const list = items ?? [];
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(list.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = list[active];
      if (hit) choose(hit);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  return (
    <div className="mc-picker">
      <div className="mc-picker-current">
        <span className={current ? 'mc-picker-value' : 'mc-picker-value mc-muted'}>{current || t('records.none')}</span>
        <button
          ref={toggle}
          type="button"
          className="mc-btn mc-btn-small"
          aria-expanded={open}
          aria-controls={open ? `${id}-pop` : undefined}
          disabled={disabled}
          {...(common as object)}
          aria-labelledby={`${labelId} ${id}-btn`}
          onClick={() => setOpen((o) => !o)}
        >
          <span id={`${id}-btn`}>{value ? t('records.change') : t('records.choose')}</span>
        </button>
        {value && !disabled && !field.required ? (
          <button type="button" className="mc-btn mc-btn-quiet mc-btn-small" onClick={() => onChange('')}>
            {t('records.clear')}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="mc-picker-pop" id={`${id}-pop`}>
          <input
            className="mc-input"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={list[active] ? `${id}-o-${active}` : undefined}
            aria-label={t('records.searchIn', { collection: labelFor(target.label, lang, store.site.locales) })}
            placeholder={`${t('records.search')}…`}
            value={q}
            autoFocus
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
          />
          <ul className="mc-options" role="listbox" id={`${id}-list`} aria-label={labelFor(target.label, lang, store.site.locales)}>
            {items === null && !failed ? (
              <li className="mc-progress" role="presentation">
                {t('records.loading')}
              </li>
            ) : null}
            {failed ? (
              <li className="mc-field-error" role="presentation">
                {t('error.internal')}
              </li>
            ) : null}
            {items && items.length === 0 ? (
              <li className="mc-muted" role="presentation">
                {t('records.noMatch')}
              </li>
            ) : null}
            {list.map((e, i) => (
              <li
                key={e.id}
                id={`${id}-o-${i}`}
                role="option"
                aria-selected={e.id === value}
                className={`mc-option${i === active ? ' mc-option-active' : ''}`}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => choose(e)}
              >
                {e.title ?? e.id}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
