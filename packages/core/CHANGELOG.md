# @mosto-cms/core

## 0.1.0-alpha.6

### Patch Changes

- `bulk.delete` may name the host roles allowed to delete a selection (e.g. `["manager"]`):
  others with the `delete` role still delete one entry at a time, get `bulkDelete: false` in
  their capabilities and `forbidden` (reason `role`) from `deleteEntries`.
- Record history: `ctx.audit` and `ctx.warn` on every record write, `warnings:
  ['history_failed']` (the write is never undone), bulk `batchId`; `entryHistory` with
  `cursor` / `next`, default 50, a readable-entry check and a cleaned answer; photo actions in
  the history; history helpers; the memory adapter's `history` option, `failNextHistory()`,
  `historyOf()`; `runRecordHistoryContract`. See docs/records.md section 8.
- Roles, per-row rights and bulk changes for record collections: schema `rowRights`, `bulk`,
  `preview`; `getEntry` with `withPermissions`; operations `updateEntries` / `deleteEntries`
  (1-50 items, per entry, never atomic, one result per entry, one revalidation per call);
  capabilities `bulkUpdate` / `bulkDelete`; `RecordAdapter.permissions(c, ids, ctx, entries)`;
  the memory adapter checks the updated row too; contract cases for rights and bulk.
  See docs/records.md section 7.
- Record photos: the `gallery` kind (record collections only), the `mosto-cms/2` operations
  `uploadRecordMedia`, `reorderRecordMedia`, `updateRecordMedia`, `removeRecordMedia`, checks
  before the store (type from the file's bytes, size, count, description), AI never removes
  photos, `deleteEntry` removes photo files first, the error code `partial_failure`, the
  concrete `MediaAdapter` (as `RecordAdapter.media`; the earlier interface sketch is replaced),
  the memory adapter's `media` option and `runMediaAdapterContract`. See docs/records.md §5.

## 0.1.0-alpha.5

### Patch Changes

- Record collections (schema version 2, protocol `mosto-cms/2`): `storage: "records"`, the
  kinds `number`, `boolean`, `select`, `date`, `relation`, the `list`, `status` and `roles`
  blocks; the operations `queryEntries`, `getEntry`, `createEntry`, `updateEntry`,
  `deleteEntry`, `entryHistory`; validation before the store (`validation_failed`); AI never
  deletes and names who it acts for; `RecordAdapter`, `MediaAdapter` (interface),
  `createMemoryRecordAdapter` and the contract suite in `@mosto-cms/core/testing`. Clients ask
  for `mosto-cms/2` with `X-Mosto-Protocol`; every other client gets `mosto-cms/1` unchanged.
  `CollectionDef` is now `FileCollectionDef | RecordCollectionDef`. See docs/records.md.

- A new issue code `unique` for `validation_failed`: a record adapter answers it when a store's
  unique constraint names a field (the value is already used by another entry).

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

## 0.1.0-alpha.1

### Patch Changes

- Version aligned with the other `@mosto-cms` packages (no changes).

## 0.1.0-alpha.0

### Minor Changes

- 16faf2f: First version of the core engine (schema v1, field addresses, fence, protocol operations) and of the GitHub and file-system adapters.
- 85c0265: The `/admin` interface (visual mode, forms with languages side by side, history with undo, uploads with in-browser compression, English and Italian, phone layout) and the click-to-edit overlay with origin-checked messages and `mostoField()`. The fs adapter can commit with git (`git: true`) for local history. `describe` returns upload limits and `listEditableFields` the content file. SVG uploads are now off by default.

### Patch Changes

- Every package now ships the MIT licence file.
- f8d33ad: New `@mosto-cms/auth` (editor sign-in with email and password, signed session cookie, attempt limits, scoped and revocable connector keys, `mosto-cms-auth` CLI) and `@mosto-cms/next` (protocol route handler with on-demand revalidation, live content reader with build-time fallback, media proxy, `/admin` mount). `adapter-github` gains `githubAdapterFromEnv`. Package exports now point to the built files, with a `mosto-cms-source` condition for working inside the repository.
