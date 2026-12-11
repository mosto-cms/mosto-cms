/**
 * The photo grid of a `gallery` field in the record form. Photos are child
 * rows plus files, so every action is saved at once on its own (upload,
 * reorder, description, delete), independent of the form's Save. Every
 * change is shown at once and rolled back when the server refuses it.
 */
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';

import { galleryOptions, type FieldDef, type MediaItem } from '@mosto-cms/core';

import { AdminError } from './client.js';
import { formatBytes, prepareGalleryUpload, readAsBase64, type ImageTools } from './compress.js';
import { useStore, useUi } from './context.js';
import { labelFor } from './model.js';
import { useRecords } from './records.js';
import type { RecordCollectionInfo, RecordEntry } from './records-model.js';
import { errorText, Notice, useStableId } from './ui.js';

type QueueItem = {
  key: number;
  name: string;
  stage: 'compressing' | 'uploading' | 'done' | 'error';
  preview?: string;
  size?: number;
  error?: string;
};

type Result = { items?: MediaItem[] | null; item?: MediaItem | null };

const TYPE_NAMES: Record<string, string> = { 'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WebP', 'image/avif': 'AVIF', 'image/gif': 'GIF' };

const renumber = (list: MediaItem[]) => list.map((it, i) => ({ ...it, position: i }));
const codeOf = (err: unknown) => (err instanceof AdminError ? err.code : 'internal');

/** Image tools used for compression (tests replace them). */
export const galleryImageTools: { current: ImageTools | undefined } = { current: undefined };

export function GalleryField({
  info,
  field,
  recordId,
  initial,
  canUpdate,
  onChanged,
}: {
  info: RecordCollectionInfo;
  field: FieldDef;
  recordId: string | null;
  initial: unknown;
  canUpdate: boolean;
  onChanged(): void;
}) {
  const store = useStore();
  const rec = useRecords();
  const { t, lang } = useUi();
  const id = useStableId('mc-gal');
  const opts = galleryOptions(field);
  const label = labelFor(field.label, lang, store.site.locales) || field.path;
  const [items, setItems] = useState<MediaItem[]>(() => (Array.isArray(initial) ? renumber(initial as MediaItem[]) : []));
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [alts, setAlts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'warn' | 'error'; text: string; reload?: boolean } | null>(null);
  const [live, setLive] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const [fileOver, setFileOver] = useState(false);
  const [pending, setPending] = useState(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const keyRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusAfter = useRef<string | null>(null);
  const editable = canUpdate && recordId !== null && info.capabilities.media && !field.readOnly;
  const target = { collection: info.key, id: recordId, field: field.path };

  useEffect(() => {
    if (Array.isArray(initial)) setItems(renumber(initial as MediaItem[]));
  }, [initial]);

  useEffect(() => {
    if (!focusAfter.current) return;
    const key = focusAfter.current.replace(/["\\]/g, '\\$&');
    const el = document.querySelector<HTMLElement>(`[data-mc-focus="${key}"]`);
    focusAfter.current = null;
    el?.focus();
  });

  useEffect(
    () => () => {
      for (const q of queue) if (q.preview) URL.revokeObjectURL?.(q.preview);
    },
    [],
  );

  /** One action at a time, in order (an upload batch, a move, a delete…). */
  const run = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    setPending((n) => n + 1);
    const p = chain.current.then(fn, fn);
    chain.current = p.catch(() => undefined).finally(() => setPending((n) => n - 1));
    return p;
  }, []);

  const reload = useCallback(async () => {
    if (recordId === null) return;
    try {
      const e = await store.client.call<RecordEntry>('getEntry', { collection: info.key, id: recordId, locale: rec.locale });
      const list = e.values[field.path];
      setItems(Array.isArray(list) ? renumber(list as MediaItem[]) : []);
      setAlts({});
    } catch (err) {
      if (codeOf(err) === 'unauthorized') store.report(err);
    }
  }, [store, info.key, recordId, rec.locale, field.path]);

  /** The message for a refused action; a stale gallery is reloaded. */
  const refused = (err: unknown, what: 'upload' | 'other' | 'remove'): string => {
    const code = codeOf(err);
    const details = err instanceof AdminError ? err.details : {};
    if (code === 'unauthorized') store.report(err);
    if (code === 'forbidden') return t('gallery.forbidden');
    if (code === 'conflict') {
      void reload();
      return t('gallery.changed');
    }
    if (code === 'partial_failure') {
      void reload();
      return what === 'remove' ? t('gallery.partial') : t('gallery.partialOther');
    }
    if (code === 'too_large') return t('gallery.tooLarge', { max: formatBytes(Number(details.maxBytes) || opts.maxBytes, lang) });
    if (code === 'unsupported') return t('gallery.badType', { types: opts.accept.map((x) => TYPE_NAMES[x] ?? x).join(', ') });
    if (code === 'validation_failed') {
      const issue = (details.issues as Array<{ code?: string }> | undefined)?.[0];
      if (issue?.code === 'max_items') return t('gallery.full', { max: opts.maxItems });
      if (issue?.code === 'required') return t('gallery.altRequired');
      if (issue?.code === 'max_length') return t('issue.max_length', { limit: opts.altMaxLength });
    }
    return errorText(err, t);
  };

  const announce = (text: string) => setLive(text);

  /* -------------------------------- upload -------------------------------- */

  const upload = (files: File[]) => {
    if (!editable || files.length === 0) return;
    const images = files.filter((f) => f.type.startsWith('image/') || f.type === '');
    const entries: QueueItem[] = images.map((f) => ({
      key: ++keyRef.current,
      name: f.name || 'photo',
      stage: 'compressing',
      ...(typeof URL.createObjectURL === 'function' ? { preview: URL.createObjectURL(f) } : {}),
    }));
    setQueue((q) => [...q.filter((x) => x.stage !== 'done'), ...entries]);
    setNotice(null);
    void run(async () => {
      let added = 0;
      for (let i = 0; i < images.length; i++) {
        const file = images[i] as File;
        const key = (entries[i] as QueueItem).key;
        const set = (patch: Partial<QueueItem>) => setQueue((q) => q.map((x) => (x.key === key ? { ...x, ...patch } : x)));
        if (itemsRef.current.length >= opts.maxItems) {
          set({ stage: 'error', error: t('gallery.full', { max: opts.maxItems }) });
          continue;
        }
        try {
          const prepared = await prepareGalleryUpload(file, { accept: opts.accept, maxBytes: opts.maxBytes }, galleryImageTools.current);
          set({ stage: 'uploading', size: prepared.size });
          announce(t('gallery.progress', { done: i + 1, total: images.length }));
          const dataBase64 = await readAsBase64(prepared.file);
          const r = await store.client.call<Result>('uploadRecordMedia', { ...target, contentType: prepared.type, dataBase64 });
          const next = r.items ? renumber(r.items) : r.item ? renumber([...itemsRef.current, r.item]) : itemsRef.current;
          itemsRef.current = next;
          setItems(next);
          set({ stage: 'done' });
          added++;
        } catch (err) {
          const text = err instanceof Error && (err.message === 'too_large' || err.message === 'unsupported') && !(err instanceof AdminError)
            ? err.message === 'too_large'
              ? t('gallery.tooLarge', { max: formatBytes(opts.maxBytes, lang) })
              : t('gallery.badType', { types: opts.accept.map((x) => TYPE_NAMES[x] ?? x).join(', ') })
            : refused(err, 'upload');
          set({ stage: 'error', error: text });
          if (codeOf(err) === 'unauthorized') break;
        }
      }
      if (added > 0) {
        const msg = added === 1 ? t('gallery.added') : t('gallery.addedMany', { count: added });
        store.toast(msg);
        announce(msg);
        onChanged();
      }
    });
  };

  const dismiss = (key: number) =>
    setQueue((q) => {
      const x = q.find((e) => e.key === key);
      if (x?.preview) URL.revokeObjectURL?.(x.preview);
      return q.filter((e) => e.key !== key);
    });

  /* ------------------------------- reorder ------------------------------- */

  const move = (mediaId: string, to: number, focus?: string) => {
    if (!editable) return;
    void run(async () => {
      const before = itemsRef.current;
      const from = before.findIndex((x) => x.id === mediaId);
      if (from < 0 || to < 0 || to >= before.length || from === to) return;
      const next = [...before];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved as MediaItem);
      const optimistic = renumber(next);
      itemsRef.current = optimistic;
      setItems(optimistic);
      // Keep focus on the moved photo; a button that just got disabled (first/last) hands it to its twin.
      if (focus) focusAfter.current = to === 0 ? `down-${mediaId}` : to === optimistic.length - 1 ? `up-${mediaId}` : focus;
      setNotice(null);
      try {
        const r = await store.client.call<Result>('reorderRecordMedia', { ...target, order: optimistic.map((x) => x.id) });
        if (r.items) {
          itemsRef.current = renumber(r.items);
          setItems(itemsRef.current);
        }
        announce(t('gallery.moved', { n: to + 1 }));
        onChanged();
      } catch (err) {
        itemsRef.current = before;
        setItems(before);
        setNotice({ tone: codeOf(err) === 'conflict' ? 'warn' : 'error', text: refused(err, 'other') });
      }
    });
  };

  /* --------------------------------- alt --------------------------------- */

  const saveAlt = (item: MediaItem) => {
    if (!editable) return;
    const draft = alts[item.id];
    if (draft === undefined) return;
    const value = draft.trim();
    if (!value && opts.altRequired) {
      setNotice({ tone: 'error', text: t('gallery.altRequired') });
      return;
    }
    if ([...value].length > opts.altMaxLength) {
      setNotice({ tone: 'error', text: t('issue.max_length', { limit: opts.altMaxLength }) });
      return;
    }
    void run(async () => {
      const before = itemsRef.current;
      const optimistic = before.map((x) => (x.id === item.id ? { ...x, alt: value || null } : x));
      itemsRef.current = optimistic;
      setItems(optimistic);
      setAlts((a) => {
        const n = { ...a };
        delete n[item.id];
        return n;
      });
      setNotice(null);
      try {
        const r = await store.client.call<Result>('updateRecordMedia', { ...target, mediaId: item.id, alt: value || null });
        if (r.items) {
          itemsRef.current = renumber(r.items);
          setItems(itemsRef.current);
        }
        store.toast(t('gallery.altSaved'));
        announce(t('gallery.altSaved'));
      } catch (err) {
        itemsRef.current = before;
        setItems(before);
        setAlts((a) => ({ ...a, [item.id]: draft }));
        setNotice({ tone: 'error', text: refused(err, 'other') });
      }
    });
  };

  /* -------------------------------- delete -------------------------------- */

  const remove = async (item: MediaItem, n: number) => {
    if (!editable) return;
    const ok = await rec.confirm({ title: t('gallery.deleteTitle'), body: t('gallery.deleteBody'), confirmLabel: t('gallery.deleteConfirm'), tone: 'danger' });
    if (!ok) return;
    void run(async () => {
      const before = itemsRef.current;
      const optimistic = renumber(before.filter((x) => x.id !== item.id));
      itemsRef.current = optimistic;
      setItems(optimistic);
      setNotice(null);
      try {
        const r = await store.client.call<Result>('removeRecordMedia', { ...target, mediaId: item.id });
        if (r.items) {
          itemsRef.current = renumber(r.items);
          setItems(itemsRef.current);
        }
        store.toast(t('gallery.removed'));
        announce(t('gallery.removed'));
        const next = itemsRef.current[Math.min(n - 1, itemsRef.current.length - 1)];
        focusAfter.current = next ? `del-${next.id}` : `${id}-add`;
        onChanged();
      } catch (err) {
        if (codeOf(err) !== 'partial_failure') {
          itemsRef.current = before;
          setItems(before);
        }
        setNotice({ tone: 'error', text: refused(err, 'remove'), reload: true });
      }
    });
  };

  /* ---------------------------- drag and drop ---------------------------- */

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onZoneOver = (e: DragEvent) => {
    if (!editable || !hasFiles(e)) return;
    e.preventDefault();
    setFileOver(true);
  };
  const onZoneDrop = (e: DragEvent) => {
    if (!editable || !hasFiles(e)) return;
    e.preventDefault();
    setFileOver(false);
    upload(Array.from(e.dataTransfer.files ?? []));
  };

  /* -------------------------------- render -------------------------------- */

  let body: ReactNode;
  if (recordId === null) {
    body = <p className="mc-desc">{t('gallery.saveFirst')}</p>;
  } else if (!info.capabilities.media) {
    body = <p className="mc-desc">{t('gallery.unavailable')}</p>;
  } else {
    body = (
      <>
        {items.length === 0 ? <p className="mc-desc">{t('gallery.empty')}</p> : null}
        {items.length > 0 ? (
          <ol className="mc-photos" aria-labelledby={`${id}-l`} data-testid="mc-gallery-grid">
            {items.map((item, i) => {
              const n = i + 1;
              const draft = alts[item.id];
              const altValue = draft ?? item.alt ?? '';
              const altChanged = draft !== undefined && draft.trim() !== (item.alt ?? '');
              const count = [...altValue].length;
              return (
                <li
                  key={item.id}
                  className={`mc-photo${dragId === item.id ? ' mc-photo-dragging' : ''}${dropAt === i && dragId && dragId !== item.id ? ' mc-photo-drop' : ''}`}
                  data-testid="mc-gallery-item"
                  data-media-id={item.id}
                  draggable={editable && pending === 0}
                  onDragStart={(e) => {
                    setDragId(item.id);
                    e.dataTransfer?.setData('text/plain', item.id);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => {
                    setDragId(null);
                    setDropAt(null);
                  }}
                  onDragOver={(e) => {
                    if (!dragId) return;
                    e.preventDefault();
                    setDropAt(i);
                  }}
                  onDrop={(e) => {
                    if (!dragId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const from = dragId;
                    setDragId(null);
                    setDropAt(null);
                    move(from, i);
                  }}
                >
                  <div className="mc-photo-frame">
                    <img className="mc-photo-img" src={item.url} alt={item.alt || t('gallery.photo', { n })} loading="lazy" draggable={false} />
                    {i === 0 ? <span className="mc-photo-badge">{t('gallery.cover')}</span> : <span className="mc-photo-num" aria-hidden="true">{n}</span>}
                  </div>
                  <span className="mc-sr">{t('gallery.photoOf', { n, count: items.length })}</span>
                  {editable ? (
                    <div className="mc-photo-tools">
                      <button type="button" className="mc-photo-btn" aria-label={t('gallery.earlierOf', { n })} title={t('gallery.earlier')} disabled={i === 0} data-mc-focus={`up-${item.id}`} data-testid="mc-gallery-earlier" onClick={() => move(item.id, i - 1, `up-${item.id}`)}>
                        <span aria-hidden="true">←</span>
                      </button>
                      <button type="button" className="mc-photo-btn" aria-label={t('gallery.laterOf', { n })} title={t('gallery.later')} disabled={i === items.length - 1} data-mc-focus={`down-${item.id}`} data-testid="mc-gallery-later" onClick={() => move(item.id, i + 1, `down-${item.id}`)}>
                        <span aria-hidden="true">→</span>
                      </button>
                      <button type="button" className="mc-photo-btn mc-photo-btn-danger mc-push" aria-label={t('gallery.deleteOf', { n })} title={t('gallery.delete')} data-mc-focus={`del-${item.id}`} data-testid="mc-gallery-delete" onClick={() => void remove(item, n)}>
                        <span aria-hidden="true">✕</span>
                      </button>
                    </div>
                  ) : null}
                  <div className="mc-photo-alt">
                    <label className="mc-sr" htmlFor={`${id}-alt-${item.id}`}>
                      {t('gallery.altOf', { n })}
                    </label>
                    <input
                      id={`${id}-alt-${item.id}`}
                      className="mc-input mc-alt-input"
                      value={altValue}
                      placeholder={t('gallery.alt')}
                      disabled={!editable}
                      maxLength={opts.altMaxLength * 2}
                      aria-invalid={count > opts.altMaxLength ? true : undefined}
                      aria-describedby={`${id}-altc-${item.id}`}
                      data-testid="mc-gallery-alt"
                      onChange={(e) => setAlts((a) => ({ ...a, [item.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          saveAlt(item);
                        } else if (e.key === 'Escape' && draft !== undefined) {
                          e.preventDefault();
                          setAlts((a) => {
                            const x = { ...a };
                            delete x[item.id];
                            return x;
                          });
                        }
                      }}
                    />
                    <div className="mc-photo-alt-row">
                      <span id={`${id}-altc-${item.id}`} className={`mc-count${count > opts.altMaxLength ? ' mc-count-over' : ''}`}>
                        {t('records.characters', { count, max: opts.altMaxLength })}
                      </span>
                      {editable && altChanged ? (
                        <button type="button" className="mc-btn mc-btn-small mc-btn-primary" data-testid="mc-gallery-alt-save" onClick={() => saveAlt(item)}>
                          {t('gallery.altSave')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : null}

        {queue.length > 0 ? (
          <ul className="mc-upload-queue" data-testid="mc-gallery-queue">
            {queue.map((q) => (
              <li key={q.key} className={`mc-upload mc-upload-${q.stage}`}>
                {q.preview ? <img className="mc-upload-thumb" src={q.preview} alt="" /> : <span className="mc-upload-thumb" aria-hidden="true" />}
                <span className="mc-upload-name">{q.name}</span>
                <span className="mc-upload-stage" role={q.stage === 'error' ? 'alert' : undefined}>
                  {q.stage === 'compressing' ? (
                    <>
                      <span className="mc-spinner" aria-hidden="true" /> {t('gallery.compressing')}
                    </>
                  ) : q.stage === 'uploading' ? (
                    <>
                      <span className="mc-spinner" aria-hidden="true" /> {t('gallery.uploading')}
                      {q.size ? ` ${formatBytes(q.size, lang)}` : ''}
                    </>
                  ) : q.stage === 'done' ? (
                    t('gallery.uploaded', { size: formatBytes(q.size ?? 0, lang) })
                  ) : (
                    <>
                      <strong>{t('gallery.failed')}</strong>: {q.error}
                    </>
                  )}
                </span>
                {q.stage === 'error' || q.stage === 'done' ? (
                  <button type="button" className="mc-btn mc-btn-quiet mc-btn-small" onClick={() => dismiss(q.key)}>
                    {t('gallery.dismiss')}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}

        {editable ? (
          <div className={`mc-dropzone${fileOver ? ' mc-dropzone-over' : ''}`} onDragOver={onZoneOver} onDragLeave={() => setFileOver(false)} onDrop={onZoneDrop} data-testid="mc-gallery-drop">
            <button type="button" className="mc-btn" data-mc-focus={`${id}-add`} disabled={items.length >= opts.maxItems} onClick={() => inputRef.current?.click()} data-testid="mc-gallery-add">
              {t('gallery.add')}
            </button>
            <span className="mc-muted mc-small">{fileOver ? t('gallery.dropActive') : t('gallery.drop')}</span>
            <input
              ref={inputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              data-testid="mc-gallery-input"
              aria-label={t('gallery.add')}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                upload(files);
              }}
            />
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div className="mc-field mc-record-field mc-gallery-field" role="group" aria-labelledby={`${id}-l`} data-field={field.path} data-testid="mc-gallery">
      <div className="mc-field-head">
        <span className="mc-label" id={`${id}-l`}>
          {label}
        </span>
        {recordId !== null && info.capabilities.media ? <span className="mc-count">{t('gallery.count', { count: items.length, max: opts.maxItems })}</span> : null}
      </div>
      {field.description ? <p className="mc-desc">{labelFor(field.description, lang, store.site.locales)}</p> : null}
      <p className="mc-desc mc-gallery-note" id={`${id}-n`}>
        {recordId === null || !info.capabilities.media ? null : editable ? (
          <>
            {t('gallery.savedAtOnce')} {items.length > 1 ? t('gallery.dragHint') : null}
            <br />
            <span className="mc-muted mc-small">{t('gallery.limits', { types: opts.accept.map((x) => TYPE_NAMES[x] ?? x).join(', '), count: opts.maxItems })}</span>
          </>
        ) : (
          t('gallery.readOnly')
        )}
      </p>
      {body}
      {notice ? (
        <Notice
          tone={notice.tone}
          actions={
            notice.reload ? (
              <button type="button" className="mc-btn mc-btn-small" onClick={() => void reload().then(() => setNotice(null))}>
                {t('gallery.reload')}
              </button>
            ) : undefined
          }
        >
          {notice.text}
        </Notice>
      ) : null}
      <div className="mc-sr" aria-live="polite" role="status">
        {live}
      </div>
    </div>
  );
}

