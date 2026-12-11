/**
 * `<MostoAdmin>`: the whole `/admin` interface. Mounted by
 * `@mosto-cms/next/admin`, or by any React page that serves the site's
 * `/api/mosto-cms` route.
 *
 * Two layouts: `fullscreen` (the default) covers the viewport, so the site's
 * own layout stays hidden behind it; `embedded` fills the box it is put in
 * (no fixed positioning, no page-wide z-index, the URL hash left alone), so a
 * host app can show it inside its own panel page.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { createProtocolClient, type Editor } from './client.js';
import { UiContext, type Ui } from './context.js';
import { pickLanguage, STORAGE_KEY, translator, type UiLanguage } from './i18n.js';
import { LoginScreen } from './login.js';
import { ADMIN_CSS } from './styles.js';
import { useTouch } from './ui.js';
import type { PreviewPage } from './visual.js';
import { Workspace } from './workspace.js';

export type MostoAdminProps = {
  /** Where the protocol route is mounted. Default "/api/mosto-cms". */
  apiPath?: string;
  /** Where this admin is mounted. Default "/admin". */
  adminPath?: string;
  /** Shown on the sign-in screen and in the header until the schema is read. */
  siteName?: string;
  /** The signed-in editor, as known by the server when rendering. */
  editor?: Editor | null;
  /** Pages offered in visual mode. Default: the home page. */
  pages?: PreviewPage[];
  /** Show the "Powered by Mosto CMS" link. Default true. */
  poweredBy?: boolean;
  /** Force the interface language (otherwise: the browser's, switchable). */
  language?: UiLanguage;
  /** Error to show on the sign-in screen (from a no-JavaScript sign-in). */
  loginError?: 'invalid' | 'locked' | null;
  /** The site's own sign-in page, offered on the sign-in screen (opens in the top window). */
  hostSignIn?: { url: string; label?: string } | null;
  /** Show the CMS's own email and password form. Default true. */
  editorLogin?: boolean;
  /**
   * `fullscreen` (default): covers the whole viewport. `embedded`: fills its
   * parent element, which sets the size (give it a height, e.g. `100%` of the
   * panel's content area or `calc(100dvh - 64px)`).
   */
  layout?: 'fullscreen' | 'embedded';
  /** Open this collection first (in "All content"), e.g. a record collection's key. */
  collection?: string;
};

export function MostoAdmin(props: MostoAdminProps) {
  const apiPath = props.apiPath ?? '/api/mosto-cms';
  const adminPath = props.adminPath ?? '/admin';
  const pages = props.pages && props.pages.length > 0 ? props.pages : [{ path: '/' }];
  const client = useMemo(() => createProtocolClient(apiPath), [apiPath]);
  const [editor, setEditor] = useState<Editor | null>(props.editor ?? null);
  const [ended, setEnded] = useState(false);
  const [lang, setLangState] = useState<UiLanguage>(props.language ?? 'en');
  const touch = useTouch();
  const layout = props.layout === 'embedded' ? 'embedded' : 'fullscreen';

  useEffect(() => {
    if (props.language) return;
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(STORAGE_KEY);
    } catch {
      // private mode
    }
    setLangState(pickLanguage(navigator.languages ?? [navigator.language], stored));
  }, [props.language]);

  // Full screen, the admin covers the page: stop the site behind it from scrolling.
  useEffect(() => {
    if (layout !== 'fullscreen') return;
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = 'hidden';
    return () => {
      html.style.overflow = before;
    };
  }, [layout]);

  const setLang = useCallback((l: UiLanguage) => {
    setLangState(l);
    try {
      window.localStorage.setItem(STORAGE_KEY, l);
    } catch {
      // private mode
    }
  }, []);

  const ui = useMemo<Ui>(() => ({ t: translator(lang), lang, setLang, touch }), [lang, setLang, touch]);
  const siteOrigin = typeof window === 'undefined' ? '' : window.location.origin;
  const poweredBy = props.poweredBy !== false;

  const signedOut = useCallback((reason?: 'ended') => {
    setEditor(null);
    setEnded(reason === 'ended');
  }, []);

  return (
    <UiContext.Provider value={ui}>
      <style>{ADMIN_CSS}</style>
      <div className={`mc-root mc-${layout}`} lang={lang} data-mosto-cms-admin="" data-layout={layout}>
        {editor ? (
          <Workspace
            client={client}
            editor={editor}
            siteName={props.siteName ?? ''}
            pages={pages}
            siteOrigin={siteOrigin}
            poweredBy={poweredBy}
            layout={layout}
            collection={props.collection}
            onSignedOut={signedOut}
          />
        ) : (
          <LoginScreen
            client={client}
            apiPath={apiPath}
            adminPath={adminPath}
            siteName={props.siteName ?? ''}
            initialError={ended ? 'ended' : (props.loginError ?? null)}
            poweredBy={poweredBy}
            hostSignIn={props.hostSignIn ?? null}
            editorLogin={props.editorLogin !== false}
            onSignedIn={(e) => {
              setEnded(false);
              setEditor(e);
            }}
          />
        )}
      </div>
    </UiContext.Provider>
  );
}
