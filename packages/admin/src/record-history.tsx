/**
 * The history of one record, under its form: who changed what and when,
 * newest first, with the values before and after. "Use this value" copies an
 * earlier value back into the form as an UNSAVED change: the person reviews
 * it and saves (never a silent revert). Read-only rows still show their
 * history; only people who may edit the row get the button.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FieldDef, RecordHistoryChange, RecordHistoryEntry, RecordValue } from '@mosto-cms/core';

import { AdminError } from './client.js';
import { useStore, useUi } from './context.js';
import { relativeTime, type MessageKey } from './i18n.js';
import { labelFor } from './model.js';
import { cellText, toInput, type FormInputs, type RecordCollectionInfo } from './records-model.js';
import { useRecords } from './records.js';
import { errorText, Notice, Spinner, useStableId } from './ui.js';

type Page = { entries: RecordHistoryEntry[]; next?: string };

export type RecordHistoryProps = {
  info: RecordCollectionInfo;
  id: string;
  /** The entry's revision: a new one (after Save) reloads the first page. */
  revision: string;
  /** Bumped by the form after a change that keeps the revision (photos). */
  nonce: number;
  /** The person may edit this row (else no "Use this value"). */
  canUpdate: boolean;
  /** The form's current inputs, to tell when an earlier value is already there. */
  inputs: FormInputs;
  /** Copy an earlier value into the form (unsaved). */
  onUse(field: FieldDef, value: RecordValue | null): void;
};

const OP_KEY: Record<RecordHistoryEntry['op'], MessageKey> = {
  create: 'rh.op.create',
  update: 'rh.op.update',
  delete: 'rh.op.delete',
  media_upload: 'rh.op.media_upload',
  media_reorder: 'rh.op.media_reorder',
  media_alt: 'rh.op.media_alt',
  media_remove: 'rh.op.media_remove',
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function RecordHistory({ info, id, revision, nonce, canUpdate, inputs, onUse }: RecordHistoryProps) {
  const store = useStore();
  const { t, lang } = useUi();
  const rec = useRecords();
  const locales = store.site.locales;
  const headingId = useStableId('mc-rh');
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setError(null);
      if (cursor) setMore(true);
      try {
        const r = await store.client.call<Page>('entryHistory', { collection: info.key, id, ...(cursor ? { cursor } : {}) });
        setPage((p) => (cursor && p ? { entries: [...p.entries, ...r.entries], ...(r.next ? { next: r.next } : {}) } : r));
      } catch (err) {
        if (err instanceof AdminError && err.code === 'unauthorized') store.report(err);
        else setError(errorText(err, t));
      } finally {
        setMore(false);
      }
    },
    [store, info.key, id, t],
  );

  useEffect(() => {
    void load();
  }, [revision, nonce]);

  const fieldOf = useMemo(() => new Map(info.fields.map((f) => [f.path, f])), [info.fields]);

  // Titles of relation values shown in the history (one lookup per id, cached).
  const { wantTitles } = rec;
  useEffect(() => {
    if (!page) return;
    const want = new Map<string, string[]>();
    for (const e of page.entries) {
      for (const c of e.changes ?? []) {
        const f = fieldOf.get(c.path);
        if (f?.kind !== 'relation' || !f.target) continue;
        for (const v of [c.before, c.after]) if (typeof v === 'string' && v) want.set(f.target, [...(want.get(f.target) ?? []), v]);
      }
    }
    for (const [target, ids] of want) wantTitles(target, ids);
  }, [page, fieldOf, wantTitles]);

  const valueText = (f: FieldDef, v: RecordValue | null, c: RecordHistoryChange) => {
    if (c.redacted) return <span className="mc-muted">{t('rh.hidden')}</span>;
    const text = cellText(f, v ?? null, { lang, locales, t, relationTitle: (x) => (f.target ? rec.titles[`${f.target}:${x}`] : undefined) });
    if (!text) return <span className="mc-muted">{t('rh.emptyValue')}</span>;
    return c.truncated ? t('rh.shortened', { value: text }) : text;
  };

  const who = (e: RecordHistoryEntry) => e.actor.label || e.actor.email || e.actor.name || e.actor.id || t('rh.someone');
  const tag = lang === 'it' ? 'it-IT' : 'en-GB';

  return (
    <section className="mc-rh" aria-labelledby={headingId} data-testid="mc-record-history">
      <h2 className="mc-rh-title" id={headingId}>
        {t('rh.title')}
      </h2>
      {error ? (
        <Notice
          tone="error"
          actions={
            <button type="button" className="mc-btn mc-btn-small" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          }
        >
          {error}
        </Notice>
      ) : null}
      {!page && !error ? <Spinner label={t('rh.loading')} /> : null}
      {page && page.entries.length === 0 ? <p className="mc-muted">{t('rh.empty')}</p> : null}
      {page && page.entries.length > 0 ? (
        <ol className="mc-rh-list">
          {page.entries.map((e, i) => {
            const at = Date.parse(e.date);
            const exact = Number.isFinite(at) ? new Date(at).toLocaleString(tag, { dateStyle: 'medium', timeStyle: 'short' }) : e.date;
            const changes = (e.changes ?? []).filter((c) => fieldOf.has(c.path));
            const others = e.batchSize !== undefined ? e.batchSize - 1 : null;
            return (
              <li key={e.id ?? `${e.date}-${i}`} className="mc-rh-item" data-testid="mc-history-entry" data-op={e.op}>
                <div className="mc-rh-head">
                  <span className="mc-rh-op">{t(OP_KEY[e.op])}</span>
                  <span className="mc-rh-who">{who(e)}</span>
                  {e.actor.ai ? (
                    <span className="mc-badge mc-badge-ai" data-testid="mc-history-ai">
                      {e.actor.onBehalfOf ? t('rh.aiFor', { person: e.actor.onBehalfOf }) : t('rh.ai')}
                    </span>
                  ) : null}
                  <time className="mc-rh-when mc-muted" dateTime={e.date} title={exact}>
                    {relativeTime(e.date, lang)}
                  </time>
                </div>
                {e.batchId ? (
                  <p className="mc-rh-batch mc-muted" data-testid="mc-history-batch">
                    {others === null ? t('rh.batchUnknown') : others === 1 ? t('rh.batchOne') : others > 1 ? t('rh.batch', { n: others }) : t('rh.batchAlone')}
                  </p>
                ) : null}
                {e.media ? (
                  <p className="mc-rh-media">
                    {e.op === 'media_reorder'
                      ? t('rh.photoOrder', { n: e.media.order?.after.length ?? e.media.ids.length })
                      : e.op === 'media_alt'
                        ? t('rh.photoAlt', { before: e.media.alt?.before || t('rh.emptyValue'), after: e.media.alt?.after || t('rh.emptyValue') })
                        : e.media.alt?.after || e.media.alt?.before
                          ? t('rh.photoDescribed', { alt: (e.media.alt?.after || e.media.alt?.before) as string })
                          : null}
                  </p>
                ) : null}
                {!e.media && e.op === 'update' && changes.length === 0 ? <p className="mc-muted mc-rh-media">{t('rh.noFieldChanged')}</p> : null}
                {changes.length > 0 ? (
                  <table className="mc-rh-table">
                    <thead>
                      <tr>
                        <th scope="col">{t('rh.field')}</th>
                        <th scope="col">{t('rh.before')}</th>
                        <th scope="col">{t('rh.after')}</th>
                        {canUpdate && e.op === 'update' ? (
                          <th scope="col">
                            <span className="mc-sr">{t('rh.use')}</span>
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody>
                      {changes.map((c) => {
                        const f = fieldOf.get(c.path) as FieldDef;
                        const label = labelFor(f.label, lang, locales) || c.path;
                        const usable = canUpdate && e.op === 'update' && !c.redacted && !c.truncated && !f.readOnly && f.kind !== 'gallery';
                        const already = usable && same(inputs[c.path] ?? null, toInput(f, c.before));
                        return (
                          <tr key={c.path} data-field-path={c.path}>
                            <th scope="row" className="mc-rh-field">
                              {label}
                            </th>
                            <td className="mc-rh-before" data-label={t('rh.before')}>
                              {e.op === 'create' ? <span className="mc-muted">{t('rh.emptyValue')}</span> : valueText(f, c.before, c)}
                            </td>
                            <td className="mc-rh-after" data-label={t('rh.after')}>
                              {e.op === 'delete' ? <span className="mc-muted">{t('rh.emptyValue')}</span> : valueText(f, c.after, c)}
                            </td>
                            {canUpdate && e.op === 'update' ? (
                              <td className="mc-rh-use">
                                {usable ? (
                                  already ? (
                                    <span className="mc-muted">{t('rh.inForm')}</span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="mc-btn mc-btn-small"
                                      aria-label={t('rh.useOf', { field: label })}
                                      data-testid="mc-history-use"
                                      onClick={() => onUse(f, c.before)}
                                    >
                                      {t('rh.use')}
                                    </button>
                                  )
                                ) : null}
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {page?.next ? (
        <button type="button" className="mc-btn mc-btn-small mc-rh-more" onClick={() => void load(page.next)} disabled={more} data-testid="mc-history-more">
          {more ? t('rh.loading') : t('rh.loadMore')}
        </button>
      ) : null}
    </section>
  );
}
