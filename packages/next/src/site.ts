/**
 * One object describing how a site runs Mosto CMS, shared by the route
 * handler, the admin page and the reader. Everything secret is read lazily
 * (at request time), so building the site needs no credentials.
 *
 * Environment variables (all optional except the secret for anything that
 * needs a login or a key):
 *   MOSTO_CMS_SECRET           site secret, at least 32 characters
 *   MOSTO_CMS_EDITORS          JSON list of editors { email, name, passwordHash }
 *   MOSTO_CMS_REVOKED_KEYS     revoked connector key ids, comma separated
 *   MOSTO_CMS_KEY_EPOCH        bump to revoke every connector key at once
 *   MOSTO_CMS_ALLOWED_ORIGINS  extra origins allowed to call with a session cookie
 */
import {
  CmsError,
  loadSchema,
  type Access,
  type ContentAdapter,
  type MostoCmsSchema,
  type RecordAdapter,
  type RecordWriteEvent,
} from '@mosto-cms/core';
import {
  createEditorAuth,
  editorsFromEnv,
  parseRevokedKeys,
  type Editor,
  type EditorAuth,
  type RateLimitOptions,
} from '@mosto-cms/auth';

import { nextRevalidator, type Revalidator } from './revalidate.js';

export const DEFAULT_REVOCATION_FILE = 'mosto-cms.revoked.json';

export type Env = Record<string, string | undefined>;

/**
 * A person signed in to the HOST app (the site's own login: a SaaS panel,
 * Supabase, NextAuth…), as the host's `resolvePrincipal` hook reports them.
 * The host decides who may edit and how much; the CMS only applies it.
 */
export type HostPrincipal = {
  /** The host's own user id, for logs. Optional. */
  id?: string;
  /** Commit author email. */
  email: string;
  /** Commit author name. Default: the email. */
  name?: string;
  /**
   * The host's roles for this person, e.g. `['manager']` or `['agent']`. Matched
   * against each record collection's `roles` block (read, write, delete): the
   * core refuses what they do not allow before any adapter call.
   */
  roles?: string[];
  /** What this person may do. Default: write everything, as a human. */
  access?: { write?: boolean; collections?: string[]; actor?: 'human' | 'ai' };
};

export type HostAuthOptions = {
  /**
   * Who is signed in to the host app for this request, or `null` for nobody.
   * Read the host's own session (cookies) here, with the user's own
   * credentials. Return `null` for a visitor the host does not let edit:
   * the CMS then behaves exactly as without this hook (editor sign-in).
   * A hook that throws counts as `null` (logged), so a host outage never
   * opens the door.
   */
  resolvePrincipal(request: Request): HostPrincipal | null | Promise<HostPrincipal | null>;
  /** The host's sign-in page. The admin offers it next to (or instead of) the editor sign-in. */
  signInUrl?: string;
  /** Label of the link to `signInUrl`. Default: "Sign in with your site account" (translated). */
  signInLabel?: string;
  /**
   * Keep the CMS's own editor sign-in (MOSTO_CMS_EDITORS) as well. Default true.
   * False: the admin only offers `signInUrl`, and `/login` refuses every attempt.
   */
  editorLogin?: boolean;
};
export type MostoCmsOptions = {
  /** The schema: a `mosto-cms.schema.json` import (v1 or legacy). */
  schema: unknown;
  /** Where content is written (and read for the protocol). A function is called on first use, at request time. */
  adapter: ContentAdapter | ((env: Env) => ContentAdapter);
  /** Defaults to MOSTO_CMS_SECRET. */
  secret?: string;
  /** Defaults to MOSTO_CMS_EDITORS. */
  editors?: Editor[] | ((env: Env) => Editor[]);
  keys?: {
    /** Defaults to MOSTO_CMS_KEY_EPOCH or 0. */
    epoch?: number | string;
    /** Revoked key ids, added to MOSTO_CMS_REVOKED_KEYS. */
    revoked?: string[];
    /**
     * A JSON file in the repo, read through the adapter, listing revoked key ids:
     * `{ "revoked": ["<kid>"] }`. Revoking with a commit needs no redeploy.
     * Default "mosto-cms.revoked.json"; false to disable.
     */
    revocationFile?: string | false;
    /** Seconds the revocation file is cached per server instance. Default 30. */
    revocationCacheSeconds?: number;
  };
  /**
   * Trust the host app's own login: a person signed in to the host opens the
   * admin and calls the protocol with no second password. See docs/auth.md.
   */
  auth?: HostAuthOptions;
  /** Other origins (e.g. a connected platform's admin) allowed to call with an editor session. */
  allowedOrigins?: string[];
  /** Runs after every successful write. Default: `nextRevalidator()`. False to disable. */
  revalidate?: Revalidator | false;
  /**
   * Record collections (schema v2, `storage: "records"`): where they live.
   * Without it, record collections are hidden. See docs/records.md.
   */
  records?: RecordsOptions;
  sessionTtlSeconds?: number;
  rateLimit?: RateLimitOptions;
  /** Where the admin page is mounted. Default "/admin". */
  adminPath?: string;
  /** The `/admin` interface. */
  admin?: AdminOptions;
  /** Where the route handler is mounted. Default "/api/mosto-cms". */
  apiPath?: string;
  /** Commit author email for writes made with a connector key. */
  connectorEmail?: string;
  /** Environment, default `process.env` (tests pass their own). */
  env?: Env;
  now?: () => number;
};

export type RecordsOptions = {
  /**
   * The store of record collections. It MUST act with the calling person's own
   * identity (e.g. their database session, so row-level security applies),
   * never with a key that bypasses the store's permissions.
   * A function is called on first use, at request time.
   */
  adapter: RecordAdapter | ((env: Env) => RecordAdapter);
  /**
   * Runs after every successful record write (create, update, delete), e.g.
   * to expire the cache tags of the pages that show the collection. Use
   * `revalidateTag`, not `updateTag`: this runs in a route handler.
   */
  revalidate?: (event: RecordWriteEvent) => void | Promise<void>;
};

export type AdminOptions = {
  /** Pages offered in visual mode, e.g. `[{ path: '/', label: 'Home' }, { path: '/menu' }]`. Default: the home page. */
  pages?: Array<{ path: string; label?: string }>;
  /** The "Powered by Mosto CMS" link in the admin. Default true. */
  poweredBy?: boolean;
  /** Force the admin language ("en" or "it"); default: the editor's browser, switchable. */
  language?: 'en' | 'it';
  /**
   * `fullscreen` (default) covers the viewport. `embedded` fills the element it
   * is rendered in, to mount the admin inside a page of the host app (e.g. a
   * panel page under the host's own header and menu); the host sets its height.
   */
  layout?: 'fullscreen' | 'embedded';
  /** Open this collection first, e.g. a record collection's key. */
  collection?: string;
};

export type MostoCmsSite = ReturnType<typeof defineMostoCms>;

/** A host principal after normalization: what the handler and the admin page use. */
export type HostCaller = { id?: string; email: string; name: string; roles: string[]; access: Access };

export function defineMostoCms(options: MostoCmsOptions) {
  const env = (): Env => options.env ?? (process.env as Env);
  const adminPath = options.adminPath ?? '/admin';
  const apiPath = (options.apiPath ?? '/api/mosto-cms').replace(/\/+$/, '');
  const now = options.now ?? Date.now;

  let schema: MostoCmsSchema | null = null;
  /** The validated schema. Throws `invalid_schema` with every issue. */
  function getSchema(): MostoCmsSchema {
    schema ??= loadSchema(options.schema);
    return schema;
  }

  let recordAdapter: RecordAdapter | null = null;
  /** The record adapter, or null when the site has no record collections configured. */
  function getRecordAdapter(): RecordAdapter | null {
    const r = options.records?.adapter;
    if (!r) return null;
    recordAdapter ??= typeof r === 'function' ? r(env()) : r;
    return recordAdapter;
  }

  let adapter: ContentAdapter | null = null;
  /** The content adapter. A factory runs once per server instance (it may cache GitHub App tokens). */
  function getAdapter(): ContentAdapter {
    adapter ??= typeof options.adapter === 'function' ? options.adapter(env()) : options.adapter;
    return adapter;
  }

  function getSecret(): string {
    return options.secret ?? env().MOSTO_CMS_SECRET ?? '';
  }

  function getEditors(): Editor[] {
    if (typeof options.editors === 'function') return options.editors(env());
    return options.editors ?? editorsFromEnv(env());
  }

  function allowedOrigins(): string[] {
    const fromEnv = (env().MOSTO_CMS_ALLOWED_ORIGINS ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return [...(options.allowedOrigins ?? []), ...fromEnv];
  }

  function keyEpoch(): string {
    return String(options.keys?.epoch ?? env().MOSTO_CMS_KEY_EPOCH ?? 0);
  }

  let revocationCache: { at: number; ids: Set<string> } | null = null;
  /** Every revoked key id: config + env + the revocation file (cached). */
  async function revokedKeys(): Promise<Set<string>> {
    const ids = parseRevokedKeys([...(options.keys?.revoked ?? []), ...parseRevokedKeys(env().MOSTO_CMS_REVOKED_KEYS ?? '')]);
    const file = options.keys?.revocationFile === undefined ? DEFAULT_REVOCATION_FILE : options.keys.revocationFile;
    if (file) {
      const ttl = (options.keys?.revocationCacheSeconds ?? 30) * 1000;
      if (!revocationCache || now() - revocationCache.at >= ttl) {
        const stored = await getAdapter().readFile(file);
        let fromFile = new Set<string>();
        if (stored) {
          try {
            fromFile = parseRevokedKeys(JSON.parse(stored.text));
          } catch {
            // A broken revocation file must not open the door: refuse every key.
            throw new CmsError('internal', `${file} is not valid JSON; connector keys are disabled until it is fixed`);
          }
        }
        revocationCache = { at: now(), ids: fromFile };
      }
      for (const id of revocationCache.ids) ids.add(id);
    }
    return ids;
  }

  let auth: EditorAuth | null = null;
  function editorAuth(): EditorAuth {
    auth ??= createEditorAuth({
      get secret() {
        return getSecret();
      },
      editors: getEditors,
      ...(options.sessionTtlSeconds !== undefined ? { sessionTtlSeconds: options.sessionTtlSeconds } : {}),
      ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
      get allowedOrigins() {
        return allowedOrigins();
      },
      adminPath,
      now,
    });
    return auth;
  }

  /** The signed-in host user, normalized, or null (no hook, nobody, or the hook failed). */
  async function resolveHostPrincipal(request: Request): Promise<HostCaller | null> {
    const hook = options.auth?.resolvePrincipal;
    if (!hook) return null;
    let p: HostPrincipal | null;
    try {
      p = await hook(request);
    } catch (err) {
      console.warn('[mosto-cms] resolvePrincipal failed, treated as signed out:', err instanceof Error ? err.message : err);
      return null;
    }
    if (!p || typeof p !== 'object') return null;
    const email = typeof p.email === 'string' ? p.email.trim() : '';
    if (!email) return null;
    const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : email;
    const a = p.access ?? {};
    const access: Access = {
      write: a.write !== false,
      actor: a.actor === 'ai' ? 'ai' : 'human',
      ...(Array.isArray(a.collections) ? { collections: a.collections.filter((c): c is string => typeof c === 'string') } : {}),
    };
    return { email, name, access, roles: Array.isArray(p.roles) ? p.roles.filter((r): r is string => typeof r === 'string') : [], ...(p.id ? { id: String(p.id) } : {}) };
  }

  const editorLoginEnabled = options.auth?.editorLogin !== false;

  const revalidate: Revalidator | null =
    options.revalidate === false ? null : (options.revalidate ?? nextRevalidator());

  return {
    adminPath,
    apiPath,
    admin: options.admin ?? {},
    now,
    getSchema,
    getAdapter,
    getRecordAdapter,
    /** True when record collections are configured (`records` option). */
    hasRecords: Boolean(options.records?.adapter),
    recordRevalidate: options.records?.revalidate ?? null,
    getSecret,
    getEditors,
    allowedOrigins,
    keyEpoch,
    revokedKeys,
    editorAuth,
    revalidate,
    connectorEmail: options.connectorEmail,
    /** True when a host-auth hook is configured. */
    hasHostAuth: Boolean(options.auth?.resolvePrincipal),
    resolveHostPrincipal,
    editorLoginEnabled,
    hostSignIn: options.auth?.signInUrl ? { url: options.auth.signInUrl, ...(options.auth.signInLabel ? { label: options.auth.signInLabel } : {}) } : null,
    /** Forget cached revocations (after revoking from the admin). */
    clearRevocationCache(): void {
      revocationCache = null;
    },
  };
}
