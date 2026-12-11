/**
 * A confirmation dialog (delete, leave without saving): modal, focus kept
 * inside, Escape cancels, focus returns where it was. `useConfirm` gives a
 * promise-based `confirm()` and the element to render once.
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import { useUi } from './context.js';
import { useStableId } from './ui.js';

export type ConfirmOptions = {
  title: string;
  body?: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** `danger`: the confirm button is red (deleting). */
  tone?: 'danger' | 'default';
};

export type Confirm = (opts: ConfirmOptions) => Promise<boolean>;

export function ConfirmDialog({ opts, onClose }: { opts: ConfirmOptions; onClose(ok: boolean): void }) {
  const { t } = useUi();
  const id = useStableId('mc-dlg');
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // The safe choice has the focus: Enter never deletes by accident.
    cancel.current?.focus();
    return () => before?.focus?.();
  }, []);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose(false);
      return;
    }
    if (e.key !== 'Tab' || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>('button')];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="mc-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose(false)}>
      <div ref={box} className="mc-dialog" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={opts.body ? `${id}-b` : undefined} onKeyDown={onKey}>
        <h2 className="mc-dialog-title" id={`${id}-t`}>
          {opts.title}
        </h2>
        {opts.body ? (
          <p className="mc-dialog-body" id={`${id}-b`}>
            {opts.body}
          </p>
        ) : null}
        <div className="mc-dialog-actions">
          <button ref={cancel} type="button" className="mc-btn" onClick={() => onClose(false)}>
            {opts.cancelLabel ?? t('common.cancel')}
          </button>
          <button type="button" className={`mc-btn ${opts.tone === 'danger' ? 'mc-btn-solid-danger' : 'mc-btn-primary'}`} onClick={() => onClose(true)} data-testid="mc-dialog-confirm">
            {opts.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function useConfirm(): [Confirm, ReactElement | null] {
  const [state, setState] = useState<{ opts: ConfirmOptions; resolve(ok: boolean): void } | null>(null);
  const confirm = useCallback<Confirm>((opts) => new Promise<boolean>((resolve) => setState({ opts, resolve })), []);
  const element = state ? (
    <ConfirmDialog
      opts={state.opts}
      onClose={(ok) => {
        state.resolve(ok);
        setState(null);
      }}
    />
  ) : null;
  return [confirm, element];
}
