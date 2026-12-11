# The `mosto-cms` protocol (`mosto-cms/1` and `mosto-cms/2`)

**Status:** draft for v0, implemented by `@mosto-cms/core`. Breaking changes before `1.0` are
possible and will be listed in the changelog.

`mosto-cms/1` is the contract between a website and anything that edits its content: the
site's own `/admin`, a platform connected with a key, a script, an AI client. It has five parts:

1. a **schema** that declares the editable fields (the fence);
2. a **field address** format;
3. the **operations** (seven, plus `history` and `revert`);
4. an **HTTP transport** with standard errors;
5. the **visual editor messages** exchanged between the admin and the site page.

`mosto-cms/2` (section 7) adds **record collections**: entries that live in the host app's own
store (a database table) instead of a JSON file, with typed fields, search, filters, sorting,
pagination, and per-entry create, update and delete. A client gets `mosto-cms/2` only when it
asks for it; every other client gets `mosto-cms/1`, unchanged.

The words MUST, SHOULD and MAY are used as in RFC 2119.

---

## 1. Schema

The schema lives at the root of the site repository as `mosto-cms.schema.json`. It can be
written in TypeScript with `defineSchema()` and emitted as JSON; the JSON file is the source
that every client reads. A JSON Schema for editors is published at
`packages/core/schema.json`.

```json
{
  "$schema": "https://raw.githubusercontent.com/mosto-cms/mosto-cms/main/packages/core/schema.json",
  "version": 1,
  "site": { "name": "Capri Boats", "url": "https://example.com" },
  "locales": ["it", "en"],
  "defaultLocale": "it",
  "media": { "dir": "public/uploads", "publicPath": "/uploads", "maxBytes": 10485760 },
  "collections": [
    {
      "key": "content",
      "file": "app/data/content.json",
      "idField": "id",
      "type": "single",
      "label": { "it": "Testi del sito", "en": "Site copy" },
      "fields": [
        {
          "path": "it.hero.title",
          "kind": "text",
          "label": { "it": "Titolo hero", "en": "Hero title" },
          "required": true,
          "maxLength": 60,
          "ai": { "instructions": "Elegant tone, at most 8 words." }
        },
        { "path": "hero.video", "kind": "video", "label": "Hero video", "accept": ["video/mp4"] }
      ]
    },
    {
      "key": "fleet",
      "file": "app/data/fleet.json",
      "idField": "slug",
      "type": "list",
      "titleField": "{locale}.name",
      "label": { "it": "Flotta", "en": "Fleet" },
      "fields": [
        { "path": "gallery", "kind": "imageList", "label": "Gallery", "maxItems": 12 },
        { "path": "price", "kind": "text", "label": "Price", "ai": { "locked": true } }
      ]
    }
  ]
}
```

### 1.1 Top level

| Property | Required | Meaning |
|---|---|---|
| `version` | yes | `1`, or `2` for a schema with record collections (section 7). A v2 schema with file collections only behaves exactly like a v1 schema. |
| `locales` | yes | Locale codes of the site, at least one, no duplicates. |
| `defaultLocale` | no | One of `locales`. Default: the first locale. |
| `site` | no | `{ name, url }`, informational. |
| `media` | no | Where uploads go. `dir`: repository directory; `publicPath`: URL prefix the site serves it from; `maxBytes` (default 10 MB); `accept` (MIME types, default common web images and mp4/webm). Default `{ "dir": "public/uploads", "publicPath": "/uploads" }`. |
| `collections` | yes | The editable collections. |

### 1.2 Collections

| Property | Required | Meaning |
|---|---|---|
| `key` | yes | Unique, `[A-Za-z0-9_-]+`. Used in field addresses. |
| `file` | yes | JSON file relative to the repository root. Safe relative path (no leading `/`, no `..`), ending in `.json`. |
| `idField` | yes | Property holding the entry id. |
| `type` | yes | `list` (a JSON array of entries: boats, tours, products) or `single` (one entry: home page, settings). A `single` file is a JSON object or an array with exactly one entry; if the entry has no `idField` value, its id is the collection `key`. |
| `label`, `description` | `label` yes | A string, or a map locale → string. |
| `titleField` | no | Path of the entry title shown in lists. `{locale}` is replaced by the requested locale. Without it, clients use `<locale>.name`, `<locale>.title`, `name`, `title`, then the id. |
| `fields` | yes | The editable fields. |

### 1.3 Fields

| Property | Required | Meaning |
|---|---|---|
| `path` | yes | Dot-path inside an entry: `it.hero.title`, `specs.length`, `gallery`. Unique in the collection. Segments `__proto__`, `prototype`, `constructor` are forbidden. |
| `kind` | yes | See below. |
| `label`, `description` | `label` yes | String or locale map. |
| `required` | no | The value cannot be empty (blank string or empty list). |
| `maxLength` | no | Max characters (Unicode code points) of a string, or of each list item. |
| `maxItems` | no | Max items of a list kind. |
| `accept` | no | MIME types accepted for uploads into this field. |
| `ai.instructions` | no | Free-text guidance for AI clients ("elegant tone, max 8 words"). |
| `ai.locked` | no | When `true`, callers acting as AI MUST NOT write the field (enforced server-side, see 3.1). |

Kinds in v1:

| Kind | Value | Notes |
|---|---|---|
| `text` | string | Single line. |
| `multiline` | string | Line breaks allowed. |
| `image` | string | URL or path of an image. Single line. |
| `video` | string | URL or path of a video. Single line. |
| `url` | string | A link. Single line. |
| `list` | string[] | A list of short texts. |
| `imageList` | string[] | A gallery. |

For every string kind except `multiline`, line breaks are invalid. Control characters are
always invalid. `image`, `video`, `url` and `imageList` values MUST NOT use the `javascript:`,
`vbscript:` or `data:` schemes. Record collections (schema version 2) add `number`,
`boolean`, `select`, `date` and `relation` (section 7.2); file collections keep the kinds
above. Planned: `richtext`, `object`.

**Locales.** A field whose first path segment is one of `locales` belongs to that locale
(`it.hero.title`). Other fields are shared (`hero.video`, `price`). Clients MAY show locales
side by side using this rule.

### 1.4 The fence

The schema is a fence, not documentation. A server implementing this protocol MUST refuse any
read or write of a path that does not resolve to a declared field, with `field_not_editable`,
whatever the client. A path resolves when:

- it equals a declared field `path`; or
- it is `<path>.<n>` where `<path>` is a declared `list` or `imageList` field and `<n>` a
  non-negative integer: it targets one item (kind `text` for `list`, `image` for `imageList`)
  and inherits the parent's `maxLength`, `accept`, `required` and `ai`. The item MUST already
  exist (`invalid_value` otherwise): item paths edit, they do not append.

Everything else in a content file (ids, structure, layout data, undeclared keys) is never
returned by `getField` on a whole entry and never written.

### 1.5 Legacy format

Schemas written before v1 (`mosto-edit.schema.json`: `{ "collections": [...] }`, no `version`,
no `locales`, no `type`) are accepted by `loadSchema()` and converted: locales are inferred from
the label keys, every collection becomes `list` unless told otherwise. The conversion is
lossless and reversible (`toLegacySchema`).

---

## 2. Field addresses

```
<collection>:<id>:<path>
```

Examples: `content:home:it.hero.title`, `fleet:libeccio:cover`, `fleet:libeccio:gallery.2`.
The collection key and the id MUST NOT contain `:`; the path is everything after the second
`:`. The same string is used in page annotations (`data-mosto-field`), in protocol inputs
(split into `collection`, `id`, `path`) and in editor messages.

---

## 3. Operations

All operations take one JSON object as input and return one JSON object. They are stateless:
nothing is kept between calls, so they run as serverless functions.

| Operation | Input | Result | Writes |
|---|---|---|---|
| `describe` | `{}` | protocol, schema version, site, locales, default locale, collections (key, type, label, number of fields), capabilities, upload limits (`media`: public path, max bytes, accepted types), the caller's access, operation names | no |
| `listEditableFields` | `{ collection? }` | `[{ key, type, label, idField, file, fields }]` with full field definitions | no |
| `listEntries` | `{ collection, locale? }` | `[{ id, title }]` | no |
| `getField` | `{ collection, id, path? }` | with `path`: `{ collection, id, path, kind, value, revision }`; without: `{ collection, id, revision, fields: { <path>: value } }` (declared fields only) | no |
| `previewChange` | `{ changes: Change[] }` | `{ changes: ChangeResult[], revisions: { <file>: <revision> } }` | no |
| `publish` | `{ changes: Change[], message?, baseRevisions? }` | `{ published, alreadyPublished?, revision, url?, files, changes: ChangeResult[] }` | yes, one commit |
| `uploadAsset` | `{ filename, contentType, dataBase64, field? }` | `{ path, file, bytes, revision }` | yes, one commit |
| `history` | `{ limit?, collection? }` | `{ entries: [{ revision, parent, message, author, date, files }] }`, newest first, `limit` 1-100 (default 20) | no |
| `revert` | `{ revision, message?, force? }` | as `publish`, plus `reverted` | yes, one commit |

```ts
type FieldValue = string | string[];
type Change = { collection: string; id: string; path: string; value: FieldValue; before?: FieldValue };
type ChangeResult = {
  collection: string; id: string; path: string; kind: string;
  before: FieldValue | null; after: FieldValue; changed: boolean;
};
```

### 3.1 Rules

- **Fence and values.** Every change is resolved against the schema (`field_not_editable`) and
  validated (`invalid_value`) before anything is written. One invalid change fails the whole
  call. The same field twice in one call is `bad_request`.
- **Atomic publish.** `publish` applies all changes in ONE revision (one git commit), even
  across several files, or none. If no value actually changes, nothing is committed and
  `published` is `false`.
- **Conflicts.** A change MAY carry `before`, the value the caller last saw; if the field holds
  something else now, `conflict`, unless it already holds the requested `value`: that
  change is then already applied (`changed: false`), not a conflict. So repeating a
  `publish` whose answer was lost is safe: nothing is committed twice and the result has
  `published: false, alreadyPublished: true`. Clients SHOULD retry a `publish` that got no
  definite answer (network error, 5xx) once before reporting a failure. `publish` MAY carry `baseRevisions` (as returned by
  `previewChange`); if any of those files changed since, `conflict` (strict mode). Without
  either, a concurrent commit to the same file is detected by the storage, the server re-reads
  and applies the changes again once, and never overwrites a field whose `before` no longer
  matches.
- **Uploads.** `contentType` MUST be in the field's `accept` (when `field` is given) or in the
  schema's media `accept`; otherwise `unsupported`. Size above `maxBytes` is `too_large`. The
  file is committed under `media.dir` with a new unique name derived from `filename`, and MUST
  NOT overwrite an existing file. The returned `path` (under `media.publicPath`) is the value
  to publish in an `image`/`video`/`imageList` field.
- **History and revert.** Available when the storage supports history (`describe` →
  `capabilities`). `revert` restores, field by field, every declared field the given revision
  changed; it never touches content outside the fence, and entries created or removed by that
  revision are out of scope in v1. If a field was changed again later, `conflict`, unless
  `force: true`.
- **Access.** A caller has an access scope: `write` (default true), `collections` (default
  all) and `actor` (`human` or `ai`). Writes with a read-only scope and collections outside
  the scope are `forbidden`. A caller with `actor: "ai"` writing an `ai.locked` field gets
  `field_not_editable` with `details.reason = "ai_locked"`. `describe` returns the scope.

### 3.2 Mapping to MCP tools

Each operation maps 1:1 to a tool of an MCP bridge built on top of this protocol (not part of
this repository): `describe` → `cms_whoami`, `listEditableFields` → `cms_list_editable_fields`,
`listEntries` → `cms_list_entries`, `getField` → `cms_get_field`, `previewChange` →
`cms_preview_change`, `publish` → `cms_publish`, `uploadAsset` → `cms_upload_asset`.

---

## 4. HTTP transport

One route on the site:

```
POST /api/mosto-cms
Content-Type: application/json
Authorization: Bearer <connector key>        (or the editor session cookie, for /admin)

{ "op": "publish", "input": { "message": "New spring prices", "changes": [ ... ] } }
```

Responses always use this envelope:

```json
{ "ok": true, "protocol": "mosto-cms/1", "result": { } }
```

```json
{ "ok": false, "protocol": "mosto-cms/1", "error": { "code": "field_not_editable", "message": "...", "details": { } } }
```

### 4.1 Errors

| Code | HTTP | When |
|---|---|---|
| `bad_request` | 400 | Malformed body, unknown `op`, missing or mistyped input. |
| `unauthorized` | 401 | No credentials, or an invalid, expired or revoked key. |
| `forbidden` | 403 | Valid credentials, but the action is outside their scope (read-only key, collection not allowed). |
| `field_not_editable` | 403 | The path is not declared in the schema, or it is `ai.locked` for an AI caller. |
| `not_found` | 404 | Unknown collection, entry, content file or revision. |
| `conflict` | 409 | The content changed since the caller read it. Re-read and retry. |
| `too_large` | 413 | Upload over `maxBytes`, or too many changes in one call (max 500). |
| `invalid_value` | 422 | The value does not fit the field. |
| `validation_failed` | 422 | v2 record writes: one or more values do not fit the schema; `details.issues` lists each one (`{ path, code, message }`). |
| `unsupported` | 422 | Unsupported media type, or an operation the storage cannot do (history on a plain file system). |
| `invalid_schema` | 500 | The site's schema file is invalid; `details.issues` lists every problem. |
| `internal` | 500 | Anything else, including the storage refusing the site's own credentials. |
| `partial_failure` | 500 | v2 photo operations only: a step stopped half-way (e.g. a photo's file was deleted but its row was not). `details` says what was `done` and what `failed`. Never a success: reload and retry. |

Clients MUST branch on `code`, never on `message`.

### 4.2 Authentication

Full design: [`docs/auth.md`](auth.md). In short:

- **Connector keys** (`Authorization: Bearer mck1.…`) let a platform or a script call the
  endpoint. A key carries a scope (`write`, `collections`, `actor`), is verified without a
  database (HMAC with a subkey of the site secret), and can be revoked by the site owner at any
  time; a revoked key gets `unauthorized` with `details.reason = "revoked"`, while the site
  and `/admin` keep working. When an `Authorization` header is present, the request is judged
  on it alone.
- **Editors** sign in to `/admin` with an email and a password configured for the site; no
  GitHub account. The session is a signed, `HttpOnly`, `SameSite=Strict` cookie (`Secure`
  over HTTPS); sign-in attempts are rate limited. Protocol calls made with the cookie MUST be
  `application/json` and, when the browser sends `Origin`, come from the site itself or an
  explicitly allowed origin (`forbidden` otherwise).
- `X-Mosto-Actor: ai` makes a caller act as AI (it can then not write `ai.locked` fields). It
  can only lower the caller's rights.
- The storage credentials (a GitHub token or the owner's GitHub App) stay on the site, in its
  environment. They are never returned by any operation.

### 4.3 Companion routes

An implementation MAY serve these next to the protocol route (the Next.js integration does):

| Route | Purpose |
|---|---|
| `GET /api/mosto-cms` | Discovery, no auth: `{ name: "mosto-cms", protocol, auth: ["connector-key", "editor-session"] }`. |
| `POST /api/mosto-cms/login` | Editor sign-in: JSON `{ email, password }` → `200` + cookie, `401` or `429`; or a form → `303` redirect. |
| `POST /api/mosto-cms/logout` | Editor sign-out. |
| `GET /api/mosto-cms/session` | `{ editor: { email, name } \| null, expiresAt? }` for the current cookie. |

They use the same envelope; a locked sign-in answers `429` with code `unauthorized` and
`details.reason = "locked"`.

### 4.4 Limits

- At most 500 changes per call (`too_large`).
- The request body is limited to the base64 size of `media.maxBytes` plus 64 KB (`too_large`).
  Hosting platforms have their own limits (about 4.5 MB on Vercel functions), so large videos
  may need to go through a platform's storage in a later version.
- After a successful `publish` or `revert`, the Next.js integration expires the cache of the
  changed files and of the rendered pages, so the next visit shows the new content.

---

## 5. Visual editor messages

The admin shows the site in an `<iframe>` with `?mostoEdit=1`. A small overlay script on the
site (`@mosto-cms/overlay`) highlights annotated elements and talks to the admin with
`window.postMessage`. Annotate elements like this (or with `mostoField()`):

```html
<h1 data-mosto-field="content:home:it.hero.title">Benvenuti</h1>
<img data-mosto-field="fleet:libeccio:gallery.2" data-mosto-kind="image" src="..." />
<video data-mosto-field="content:home:hero.video" data-mosto-kind="video" src="..."></video>
```

`data-mosto-kind` is optional for `<img>` and `<video>` (inferred) and defaults to `text`.
One item of a list field is addressed by its index (`gallery.2`). When several annotated
elements are stacked at the clicked point (the frames of a carousel), the overlay selects the
most visible one; a non-annotated element on top (a carousel arrow) keeps the click.

### 5.1 Messages

Every message is an object with `type` and `v` (protocol message version, `1`).

| Direction | `type` | Payload |
|---|---|---|
| site → admin | `mosto:overlay-loaded` | none. Sent once when the overlay starts, to `window.parent`, addressed to each allowed admin origin (the browser delivers it only if the parent has one of them). The only message sent before the handshake. |
| admin → site | `mosto:init` | `{ locale?, mode?, labels? }`: `locale` is the admin's language (for the overlay's own hints), `mode` the starting mode (`edit` when absent), `labels` the field names shown on hover, keyed by `collection:path` (a list item falls back to its list). |
| site → admin | `mosto:ready` | `{ fields: number, url?: string }` (annotated elements found; the page path without `mostoEdit`) |
| site → admin | `mosto:select` | `{ field: { collection, id, path, kind }, value, rect: { top, left, width, height }, inline? }`; `inline: true` when the text is now being edited in place on the page (the admin must not take the focus) |
| site → admin | `mosto:edit` | `{ field, value }`: a text edited in place was applied (Enter or leaving the field). The admin treats it as an edit of that field: a draft until `publish`. |
| site → admin | `mosto:deselect` | none: the editor cleared the selection on the page (Esc). |
| admin → site | `mosto:set` | `{ field: { collection, id, path, kind }, value }`: optimistic, in-place update of the page. A list value also updates the elements annotated per item (`<path>.<i>`). |
| admin → site | `mosto:highlight` | `{ field \| null }`: scroll to and outline a field, or clear the outline |
| both | `mosto:mode` | `{ mode: 'edit' \| 'browse' }`. admin → site: switch mode. site → admin: the editor pressed the mode shortcut (E) on the page; the admin decides and answers with its own `mosto:mode`. |

### 5.1.1 Edit and Browse

The visual editor has two modes. A site that predates them stays in Edit, which is the
behaviour of earlier versions.

- **Edit** (default): hovering an annotated element outlines it and shows its name; other
  content shows a "not editable" hint. A click selects the element. A `text` or `multiline`
  element that holds only text is edited in place (`contenteditable`): Enter applies
  (Shift+Enter is a new line in a `multiline` field), leaving the element applies, Esc
  restores the text. Links do not navigate and forms do not submit; other controls (a carousel
  arrow) keep working. Esc clears the selection, E asks to switch mode.
- **Browse**: the overlay changes nothing on the page, so links and controls work. A link to
  the same site keeps `?mostoEdit=1`, so the next page stays in the editor.

### 5.2 Origin checks

- The overlay activates only when `?mostoEdit=1` is present AND the page is inside a frame,
  and stays passive (no highlight, no click capture) until a valid `mosto:init` arrives.
- The site MUST only accept `mosto:init` from `window.parent` and from an allowed admin origin: by default the site's own
  origin (the `/admin` page); additional origins (for example a connected platform) are listed
  explicitly in the site configuration. Messages from any other origin are ignored.
- After the handshake the site sends every message to that exact origin, never `*`, and ignores
  messages from other origins.
- The admin MUST check that messages come from the iframe's window and the site's origin.
- `mosto:set` only changes the page shown in the editor. Nothing is saved until the admin calls
  `publish`, where the server applies the fence again.

---

## 6. Versioning

- The protocol string is `mosto-cms/<major>`. Additive changes (new optional inputs, new
  result fields, new operations, new error details) keep the major version; clients MUST
  ignore unknown result fields.
- The schema carries its own `version`. A server MUST reject a schema version it does not know
  with `invalid_schema`.
- Editor messages carry `v`; a side receiving a higher `v` than it supports SHOULD ignore the
  message.
- `mosto-cms/2` is negotiated per request (section 7.1). A server MUST answer a client that does
  not ask for it exactly as `mosto-cms/1`.

---

## 7. `mosto-cms/2`: record collections

A **record collection** holds entries that live in the host app's own store (for example a
database table with its own row-level security), reached through a `RecordAdapter` the host
configures. The schema still says WHAT is editable and how it looks; WHERE the entries live
(tables, columns, buckets) is adapter configuration in the host app and MUST NOT appear in the
schema. A worked example and the adapter contract are in [`docs/records.md`](records.md).

### 7.1 Negotiation

A client says which versions it speaks with a request header:

```
X-Mosto-Protocol: mosto-cms/2
```

(a comma-separated list is accepted: `mosto-cms/2, mosto-cms/1`; the highest known version wins).
The answer envelope carries the version used: `"protocol": "mosto-cms/2"`.

Without the header, or with an unknown value, the server MUST answer as `mosto-cms/1`, byte for
byte as before record collections existed: record collections do not exist for that client
(not in `describe`, not in `listEditableFields`, `not_found` when named), the record operations
are unknown ops (`bad_request`), and `describe` reports `schemaVersion: 1`. A client that maps
unknown field kinds to text (as v1 clients may) therefore never sees a number or a boolean it
could corrupt.

Record collections are also hidden from `mosto-cms/2` clients when the site has no record
adapter configured (`describe` → `capabilities.records: false`). The discovery route
(`GET /api/mosto-cms`) of a site with record collections lists
`"protocols": ["mosto-cms/1", "mosto-cms/2"]`.

### 7.2 Schema version 2

```json
{
  "version": 2,
  "locales": ["en"],
  "collections": [
    { "key": "pages", "file": "content/pages.json", "idField": "id", "type": "single", "label": "Pages", "fields": [] },
    {
      "key": "products",
      "storage": "records",
      "label": "Products",
      "titleField": "title",
      "fields": [
        { "path": "title", "kind": "text", "label": "Title", "required": true, "maxLength": 120 },
        { "path": "price", "kind": "number", "label": "Price", "min": 0, "step": 1 },
        { "path": "state", "kind": "select", "label": "State",
          "options": [{ "value": "available", "label": "Available" }, { "value": "sold", "label": "Sold" }] },
        { "path": "supplier", "kind": "relation", "label": "Supplier", "target": "suppliers" },
        { "path": "online", "kind": "boolean", "label": "Online" },
        { "path": "updatedAt", "kind": "date", "time": true, "label": "Updated", "readOnly": true }
      ],
      "list": {
        "columns": ["title", "state", "price", "online"],
        "search": ["title"],
        "filters": [{ "field": "state", "op": "in" }, { "field": "price", "op": "range" }],
        "sort": { "fields": ["price", "updatedAt"], "default": { "field": "updatedAt", "dir": "desc" } },
        "pageSize": 25
      },
      "status": { "field": "online", "published": true, "draft": false },
      "roles": { "read": ["editor", "contributor"], "write": ["editor", "contributor"], "delete": ["editor"] }
    },
    { "key": "suppliers", "storage": "records", "label": "Suppliers", "fields": [{ "path": "name", "kind": "text", "label": "Name" }] }
  ]
}
```

**Collections.** `storage` is `"file"` (the default: every v1 collection) or `"records"`.
Record collections need `"version": 2`, have no `file`, are always lists (`type` absent or
`"list"`), and MAY carry `idField` (informational: ids are opaque strings to the CMS), `list`,
`status` and `roles`. On file collections these blocks, and the record-only field properties
below, are ignored, as v1 always ignored unknown properties.

**Field kinds of record collections** (every v1 kind is also allowed):

| Kind | Value | Properties |
|---|---|---|
| `number` | finite number | `min`, `max` (inclusive), `step` (the value is `min` or 0 plus a whole multiple of `step`), `integer` |
| `boolean` | `true` / `false` | |
| `select` | one option `value` (string) | `options`: `[{ value, label }]`, required, unique values |
| `date` | `YYYY-MM-DD` (a real calendar date) | `time: true`: an RFC 3339 date-time with offset (`2026-12-11T10:00:00Z`) |
| `relation` | the id (string) of one entry of `target` | `target`: key of a record collection of the same schema, required |

Every field of a record collection MAY be `readOnly: true`: shown, filtered and sorted, never
written by the CMS (a store-managed `updatedAt`, a computed value). `null` clears an optional
field; for a `required` field `null`, `""` and `[]` are invalid.

**`list`** (every name is a declared field path):

| Property | Meaning |
|---|---|
| `columns` | Columns of the list view. Default: up to 4 fields of a scalar kind, in order. |
| `search` | Fields matched by the search box: `text`, `multiline`, `url`, `select`. None: no search. |
| `filters` | `[{ field, op, label? }]`, the only filters `queryEntries` accepts. `op` per kind: `eq` (text, url, select, relation, boolean, number, date), `in` (text, select, relation, number), `gte`, `lte`, `range` (number, date). |
| `sort` | `{ fields, default? }`: the fields a list may be sorted by (`text`, `url`, `number`, `boolean`, `select`, `date`, `relation`) and the default order `{ field, dir }`. |
| `pageSize` | 1-200, default 25. |

**`status`** maps the entry's public state onto one `boolean` or `select` field, so every client
shows the same online/offline toggle: `{ field, published, draft }` with two distinct values of
that field. It is business data saved with `updateEntry`, not an editor draft.

**`roles`** `{ read?, write?, delete? }`: lists of the host's role names. A missing list means no
restriction; a caller passes when one of its roles is in the list. Writing and deleting also
need `read`. These are coarse rules in front of the store: the store's own permissions
(row-level security) stay the real gate, entry by entry. A caller with no roles (a connector
key, an editor signed in with the CMS's own login) only passes absent lists. The roles of a
host-session caller are the ones the host's `resolvePrincipal` returns (for example
`["manager"]` or `["agent"]`).

**`rowRights`** `true | false` (default false): entries read with `withPermissions` come with
the caller's rights row by row (`can`), asked from the store ONCE per page (or once for a
`getEntry`). Without it, `can` is the collection's rights for every entry and the store decides
on save. Opt-in, so the extra store call is visible in the schema. A UI hint only.

**`bulk`** `{ status?, fields?, delete? }`: what may be changed on many entries at once
(`updateEntries`, `deleteEntries`). `status: true` offers online/offline on the `status` field;
`fields: [{ field, values?, label? }]` lists boolean, select or relation fields that may be set
in bulk (`values`: only these values, e.g. `["sold"]`); `delete: true` allows bulk delete (the
`delete` role still applies, AI never deletes). Nothing is bulk-editable unless declared.

**`preview`** `{ url }`: where an entry appears on the site, a site path (`/shop/{slug}`) or an
`http(s)` URL; `{id}` and `{<field path>}` are replaced with the entry's URL-encoded values (an
empty value: no link). Clients show it as a "view on the site" link.

### 7.3 Operations

| Operation | Input | Result |
|---|---|---|
| `queryEntries` | `{ collection, search?, filters?, sort?, limit?, cursor?, withTotal?, withPermissions?, locale? }` | `{ entries: RecordEntry[], total?, next? }` |
| `getEntry` | `{ collection, id, locale?, withPermissions? }` | `RecordEntry` |
| `createEntry` | `{ collection, values, locale? }` | `{ id, revision, entry: RecordEntry \| null, warnings? }` |
| `updateEntry` | `{ collection, id, values, baseRevision?, locale? }` | `{ id, revision, entry: RecordEntry \| null, warnings? }` |
| `deleteEntry` | `{ collection, id, baseRevision? }` | `{ id, deleted: true, warnings? }` |
| `entryHistory` | `{ collection, id, limit?, cursor? }` | `{ entries: RecordHistoryEntry[], next? }`, newest first, `limit` 1-100 (default 50); the entry must be readable (`not_found`); `unsupported` without store history ([records.md §8](records.md#8-record-history)) |
| `updateEntries` | `{ collection, items: [{ id, baseRevision? }], values }` (1-50 items) | `BulkResult` |
| `deleteEntries` | `{ collection, items: [{ id, baseRevision? }] }` (1-50 items) | `BulkResult` |
| `uploadRecordMedia` | `{ collection, id, field, contentType, dataBase64, alt?, baseRevision? }` | `{ id, field, item: MediaItem, items: MediaItem[] \| null }` |
| `reorderRecordMedia` | `{ collection, id, field, order: string[], baseRevision? }` | `{ id, field, items }` (`order` = every photo id, first = cover) |
| `updateRecordMedia` | `{ collection, id, field, mediaId, alt: string \| null, baseRevision? }` | `{ id, field, item, items }` |
| `removeRecordMedia` | `{ collection, id, field, mediaId, baseRevision? }` | `{ id, field, removed, items }` (never by AI) |

**`warnings`** (any record write, and each written item of a bulk result plus the result
itself): the write succeeded, then something after it failed. Today one code:
`history_failed` (the history entry of that write could not be stored; the write is not
undone). A bulk result also carries `batchId`, the id its history entries share.

```ts
type MediaItem = { id: string; url: string; alt: string | null; position: number }; // position 0 = the cover
type RecordValue = string | number | boolean | string[] | MediaItem[] | null;      // MediaItem[]: a gallery (read-only in values)
type Values = Record<string, RecordValue>;            // flat, keyed by field path: { "title": "…", "price": 10 }
type RecordEntry = {
  id: string; values: Values; revision: string;
  title?: string;                                     // from titleField ({locale} replaced), else the first text field, else the id
  can?: { update: boolean; remove: boolean };         // with withPermissions: true
};
type Filter =
  | { field: string; op: 'eq'; value: string | number | boolean | null }   // null: "is empty"
  | { field: string; op: 'in'; value: Array<string | number> }             // 1-100 values
  | { field: string; op: 'gte' | 'lte'; value: string | number }
  | { field: string; op: 'range'; value: { min?: string | number; max?: string | number } };
type Sort = { field: string; dir: 'asc' | 'desc' };    // at most 3
type BulkResult = {
  results: Array<                                     // one per item, in the order sent
    | { id: string; ok: true; revision?: string }      // revision: updateEntries
    | { id: string; ok: false; code: 'conflict' | 'forbidden' | 'not_found' | 'validation_failed' | 'unauthorized' | 'internal' | …;
        message: string; issues?: ValueIssue[]; reason?: string }
  >;
  succeeded: number; failed: number;
};
```

`describe` (v2) gives each collection its `storage` and, for record collections, the caller's
`capabilities` (`query`, `create`, `update`, `delete`, `history`, `permissions`, `bulkUpdate`,
`bulkDelete`, `media`);
`capabilities.records`; `access.roles`; the v2 operation names. `listEditableFields` (v2) gives
file collections `storage: "file"` and record collections
`{ key, storage: "records", type: "list", label, description?, idField?, titleField?, fields, list, status?, bulk?, preview?, capabilities }`
with every `list` default applied.

File operations (`listEntries`, `getField`, `previewChange`, `publish`, `revert`) on a record
collection, and record operations on a file collection, are `unsupported`.

**Photos (`gallery` fields).** A gallery's value is `MediaItem[]`, ordered, position 0 is the
cover. `getEntry` returns the whole gallery; `queryEntries` returns at most the cover, and only
for galleries listed in `list.columns`. A gallery is never written through `createEntry` /
`updateEntry` (`field_not_editable`, `details.reason: "media_field"`): each photo action is its
own operation, saved at once. Before the store is called the core checks: a writable gallery
(not `readOnly`, not `ai.locked` for AI), the record exists for the caller (`not_found`), an
optional `baseRevision` of the record (`conflict`), the declared `contentType` against the
gallery's `accept` AND against the file's first bytes (`unsupported`), the size against
`maxBytes` (`too_large`), the count against `maxItems` and the description against
`altRequired` / `altMaxLength` (`validation_failed`, paths `<field>` and `<field>.alt`).
`reorderRecordMedia` needs every photo id exactly once; a stale or foreign list is `conflict`
(`details: { reason: "media_changed", current }`). An AI caller may upload, reorder and describe
(naming who it acts for) but never remove (`forbidden`, `ai_cannot_delete`). `deleteEntry` (and
each entry of `deleteEntries`) of a record with photos deletes the photos' files first; if the record is then refused, the answer is
`partial_failure` (photos gone, record kept). The file travels as base64 inside the JSON
request: keep files well under the host's request body limit (4.5 MB on Vercel, so a file of at
most about 3.3 MB; the default `maxBytes` is 3,000,000).

### 7.4 Rules

- **Fence first.** In `values`, a path that is not a declared field, a `readOnly` field, or an
  `ai.locked` field written by an AI caller is `field_not_editable` (`details.reason`:
  `read_only`, `ai_locked`). Nothing is written.
- **Validation before the store.** Every value is checked against its field (kind, `required`,
  `maxLength`, `maxItems`, `min`, `max`, `step`, `integer`, select options, date format, single
  line, URL schemes) BEFORE the adapter is called. All problems are reported at once:
  `validation_failed` with `details.issues: [{ path, code, message }]`, `code` one of
  `required`, `type`, `min`, `max`, `step`, `integer`, `option`, `format`, `max_length`,
  `max_items`, `single_line`, `control_chars`, `scheme`. On `createEntry` every `required`
  writable field must be given. Store constraints are a second check (an adapter MAY answer
  `validation_failed` too, e.g. `unique` when a unique constraint names a field).
- **Reads are fenced too.** Only declared fields leave the server, whatever the store returns.
- **Queries** accept only the filters (field + op) and sort fields declared in `list`, with
  values that fit the field (`bad_request` otherwise). Without `sort`, the default order
  applies; ties are broken by id, so pages are stable. `limit` defaults to `pageSize` and is
  capped at 200. `next` is an opaque cursor: send it back as `cursor` for the next page; it is
  absent on the last page. `total` is returned when the store can count (ask with `withTotal`).
  Search is a case-insensitive "contains" over the `search` fields.
- **Optimistic locking.** Every entry has an opaque `revision` (for example its `updated_at`).
  `updateEntry` and `deleteEntry` MAY send the `baseRevision` they read; if the entry moved
  since, `conflict` and nothing is written. Without it the last write wins. Updates are
  partial: only the given fields change.
- **A refused write is never "saved".** When the store changes nothing (its permissions refuse
  the row, the revision moved, the entry is gone or not visible), the answer is `forbidden`,
  `conflict` or `not_found`, never a success.
- **Access.** On top of the v1 scope (`write`, `collections`, `actor`), the collection's `roles`
  apply (`forbidden`, `details.reason: "role"`). Collections the caller may not read are not
  listed by `describe`.
- **AI callers** (`actor: "ai"`): MUST NOT delete, whatever the scope (`deleteEntry` is
  `forbidden`, `details.reason: "ai_cannot_delete"`, and `capabilities.delete` is false); every
  write MUST name the person it acts for (`onBehalfOf`; otherwise `forbidden`,
  `details.reason: "ai_needs_on_behalf_of"`) and an update MUST send `baseRevision`. Over HTTP a
  connector key acting as AI names the person with `X-Mosto-On-Behalf-Of: <email>`; a session
  caller acting as AI acts for itself. The person is recorded (history, audit), not verified:
  the key stays the credential.
- **Writes are per entry.** Record writes do not go through `publish` and make no commit. After
  each successful write the server calls the host's revalidation hook with
  `{ op: "createEntry" | "updateEntry" | "deleteEntry", collection, ids }`; a failed hook is
  logged and the write stays a success.
- **Bulk changes are per entry, never atomic.** `updateEntries` accepts only the fields of the
  `bulk` block (`field_not_editable`, `details.reason: "not_bulk"`) and their listed `values`
  (`validation_failed`, code `option`); the values are checked once, like `updateEntry`, before
  any write. Each item is then written on its own, in order, with its own `baseRevision`, and
  gets its own result: `ok`, or `conflict` / `forbidden` / `not_found` / `validation_failed`
  (with `issues`) exactly as the single operation would answer. A lost session
  (`unauthorized`) stops the batch: the remaining items are reported `unauthorized` and not
  tried. At most 50 items (`too_large`), each id once. The revalidation hook is called ONCE per
  call, with `op: "updateEntries" | "deleteEntries"` and only the ids that were written (not
  at all when none was). AI callers: `deleteEntries` is `forbidden` (`ai_cannot_delete`);
  `updateEntries` needs `onBehalfOf` and a `baseRevision` on every item. A collection with no
  `bulk` block (or no `bulk.delete`) answers `unsupported`.
