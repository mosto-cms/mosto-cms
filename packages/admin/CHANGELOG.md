# @mosto-cms/admin

## 0.1.0-alpha.6

### Patch Changes

- A person whose scope holds only record collections (no page copy) gets the lists alone:
  the visual editor and the publish history tabs are hidden and the admin opens on the lists.
- Record history panel under the record form: who, when, what, an AI badge, before/after
  per field, bulk grouping, Load more, "Use this value" (an unsaved change to review and
  save), read-only rows included, English and Italian, phone layout.
- Selection and bulk changes on record lists: checkbox column, select every row shown, the
  bulk bar with the schema's actions (online/offline, set a field, delete), a confirmation with
  the count, a per-row report with reasons and "retry the ones that failed"; locked read-only
  rows and forms from the row rights; a "view on the site" link (`preview`).
- A photo grid for `gallery` fields in the record form: multi-upload (button and drag and
  drop) with in-browser compression (2000 px, WebP/JPEG at 0.82), per-file progress and errors,
  reorder by drag and drop and by buttons, Cover badge, descriptions with a counter, delete
  with confirmation, optimistic changes rolled back on refusal; a `gallery` list column shows
  the cover. See docs/admin-records.md.

## 0.1.0-alpha.5

### Patch Changes

- Record collections in the admin. The admin now asks for `mosto-cms/2` on every call
  (`X-Mosto-Protocol`); a server that only speaks `mosto-cms/1` gets the same admin as before.
  Record collections appear in All content under Lists: a list driven by the schema's `list`
  block (columns with thumbnails and an online/offline switch from `status`, a debounced search,
  filter chips and ranges, sortable columns limited to `sort.fields`, Load more with the
  server's cursor) and a record form with one input per kind (text, multiline, url, number,
  boolean switch, select, date and date-time, relation picker, list; read-only fields
  disabled; photos shown read-only until a media adapter exists). One form = one write
  (`createEntry`, or `updateEntry` with only the changed fields and the `baseRevision` read);
  `validation_failed` issues under their fields, `conflict` with Reload, `forbidden` and
  `not_found` never shown as saved; delete after a confirmation dialog; unsaved-changes guard.
- New props `layout: 'fullscreen' | 'embedded'` (default `fullscreen`, unchanged) and
  `collection`. `embedded` fills its parent (no fixed positioning, no page-wide z-index, page
  scroll and URL hash untouched) so a host app can mount the admin in its own page.
- English and Italian for everything above. See docs/admin-records.md.

- The `unique` issue code has its own text ("Already used by another entry" / "Già usato da
  un’altra voce") under the field.

## 0.1.0-alpha.4

### Patch Changes

- One login with the host app: the CMS can trust the site's own sign-in.
  
  - New `auth` option on `defineMostoCms`: `resolvePrincipal(request)` returns the person signed
    in to the host app (email, name, roles, access) or `null`. A protocol call is judged on the
    connector key first, then on the host user, then on the CMS editor cookie. Host-session
    calls get the same cross-site checks as editor sessions (same origin, JSON only).
  - Commits made by a host user are authored by them; the `committer` of the GitHub adapter
    stays the team identity.
  - `createAdminPage` asks the same hook: a host user opens `/admin` with no sign-in form and no
    sign-out (the host owns the session; the menu says so).
  - `signInUrl` / `signInLabel`: the sign-in screen offers the site's own sign-in (opens in the
    top window, so it works when the admin is framed in the host's panel). `editorLogin: false`
    turns the CMS editor sign-in off entirely.
  - A hook that returns `null` (or throws, logged) leaves everything exactly as before: sites
    without the hook, connector keys and `MOSTO_CMS_EDITORS` editors are unchanged.
  - Discovery lists `host-session` among the auth methods when the hook is set; `/session`
    reports the host user with `via: "host"`.

## 0.1.0-alpha.3

### Patch Changes

- Publishing that never reports a landed commit as a failure, and no rebuilds for content commits.
  
  - `publish` is idempotent: a change whose field already holds the requested value is
    already applied, not a `conflict`. Repeating a publish whose answer was lost commits
    nothing and returns `published: false, alreadyPublished: true` (same for `revert`).
  - The admin asks once more when a publish got no definite answer (network error, 5xx), so
    a commit that landed is reported as published. After a publish it keeps the published
    values and re-reads the entries quietly in the background; a failed or lagging re-read
    no longer shows "Something went wrong on the site".
  - GitHub adapter: a timeout on every request (`requestTimeoutMs`, default 15 s), retries
    of reads, blobs, trees and commits after a transient failure (no answer, 5xx, 429;
    `retries`, `retryDelayMs`), and a branch update whose answer was lost is checked on the
    branch instead of being reported as failed or repeated blindly.
  - New optional `committer` on `createGithubAdapter` (env `MOSTO_CMS_GITHUB_COMMITTER`,
    "Name <email>"): the git committer of every commit, while the editor stays the author.
    Hosts that refuse commits from people outside the team (Vercel `BLOCKED`) accept them.
  - `/api/mosto-cms` logs server-side failures as `[mosto-cms] <op> failed: …`.
  - Docs: "No rebuilds for content commits (Vercel)": committer + an Ignored Build Step that
    skips commits touching only content and uploads.

## 0.1.0-alpha.2

### Patch Changes

- Next.js 16 Cache Components support and monorepo paths.
  
  - `createAdminPage` reads the session cookie inside its own Suspense boundary, so the
    admin page builds under `cacheComponents: true` with no `<Suspense>` wrapper and no
    `dynamic` segment config in the site.
  - The documented setup no longer uses any route segment config (`dynamic`, `revalidate`,
    `runtime`); content reads on Cache Components sites go through `'use cache'` +
    `cacheLife` + `cacheTag(fileTag(...))`, documented alongside the Next.js 15 ISR pattern.
  - New optional `rootDir` on `createGithubAdapter`, `createFsAdapter`, `githubSource` and
    `fsSource` (env: `MOSTO_CMS_GITHUB_ROOT_DIR`) for monorepos where the app is not the
    repository root: schema paths stay clean (`content/home.json`) while the repository
    stores `apps/web/content/home.json`; history and cache tags stay on schema paths.
  - `nextRevalidator({ paths })` to limit page expiry to given routes is now documented.
  - Docs: a "Next.js 16 Cache Components (and MakerKit)" section with the verified recipe
    (admin at `/cms` via `adminPath`, strict-CSP `frameAncestors: ["'self'"]`, pnpm
    `minimumReleaseAgeExclude`, monorepo paths).
- Updated dependencies
  - @mosto-cms/core@0.1.0-alpha.2
  - @mosto-cms/overlay@0.1.0-alpha.2

## 0.1.0-alpha.1

### Minor Changes

- Visual editor with two modes, Edit and Browse. Edit (the default) outlines editable elements on hover with their name, marks other content as not editable, edits texts in place on the page (Enter or leaving the field applies to the draft, Esc cancels) and keeps links from navigating. Browse leaves the site alone so links work, and the editor follows to the next page. E switches mode, Esc clears the selection. New messages `mosto:mode`, `mosto:edit`, `mosto:deselect`; `mosto:init` takes `mode` and `labels`, `mosto:select` reports `inline`.

### Patch Changes

- Updated dependencies
  - @mosto-cms/overlay@0.1.0-alpha.1

## 0.1.0-alpha.0

### Minor Changes

- 85c0265: The `/admin` interface (visual mode, forms with languages side by side, history with undo, uploads with in-browser compression, English and Italian, phone layout) and the click-to-edit overlay with origin-checked messages and `mostoField()`. The fs adapter can commit with git (`git: true`) for local history. `describe` returns upload limits and `listEditableFields` the content file. SVG uploads are now off by default.

### Patch Changes

- Every package now ships the MIT licence file.
- Updated dependencies [16faf2f]
- Updated dependencies
- Updated dependencies [f8d33ad]
- Updated dependencies [85c0265]
  - @mosto-cms/core@0.1.0-alpha.0
  - @mosto-cms/overlay@0.1.0-alpha.0
