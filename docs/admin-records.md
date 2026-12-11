# Record collections in the admin

**Status:** draft. Shipped in `@mosto-cms/admin` and `@mosto-cms/next` since `0.1.0-alpha.5`. Uses
protocol `mosto-cms/2`; see [`records.md`](records.md) for the schema and the adapter, and
section 7 of [`protocol.md`](protocol.md) for the operations.

The admin asks for `mosto-cms/2` on every call (`X-Mosto-Protocol: mosto-cms/2`). A site
with record collections and a `records` adapter shows them in **All content**, under
**Lists**, next to the file content. A site without them, or a server that only speaks
`mosto-cms/1`, looks exactly as before.

---

## 1. What the admin shows for a record collection

Everything comes from the schema: no code in the admin knows your collections.

### The list

| Schema | What the editor sees |
|---|---|
| `label` | The page title and the entry in the menu. |
| `list.columns` | The table columns, in order. An `image` column shows a small thumbnail, a `gallery` column the thumbnail of its first photo (the cover); `select` shows the option label; `boolean` shows Yes/No; `relation` shows the title of the linked entry; dates and numbers are formatted for the editor's language. |
| `status` | The status column is an **online/offline switch** on each row (a pill). One click writes only the status field (`updateEntry` with that field and the row's `revision`). Rows the editor may not change (`can.update: false`) show a plain pill. When `status.field` is not in `columns`, the column is added at the end. |
| `list.search` | A search box (none when the list is empty). It searches after a short pause while typing, one request per pause. |
| `list.filters` | One control per declared filter: chips for `select` and `boolean` (`eq`: one choice, `in`: several), a choice of entries for a `relation`, two boxes (from, to) for `range` on numbers and dates, one box for `gte`/`lte`, a text box otherwise. |
| `list.sort` | Only the `fields` listed are sortable: their column header is a button (ascending, then descending, `aria-sort` set). The default order is shown on its column. |
| `list.pageSize` | The page size. More entries come with **Load more** (the server's cursor). The count says "10 of 12" when the store can count. |
| `capabilities.create` | The **New** button. |
| `rowRights` | Each row's own rights (`can`): a row the person may not change shows a **lock** next to its name, a plain status pill, no checkbox, and opens read-only. |
| `bulk` | A checkbox per row and the bulk bar (below). |
| `preview` | A **↗** link on each online row (and **View on the site** in its form), opening its page on the site in a new tab. |

Loading, empty ("Nothing here yet", with New) and no-results ("try other words or clear the
filters") states are shown; errors offer **Try again**. A row opens with a click anywhere on
it or with the button in its first cell (keyboard). The list keeps its search, filters and
pages while a form is open, and reloads after a save or a delete.

On a phone (up to 820 px wide) the table scrolls sideways with the first column pinned (the
first two when the first is a thumbnail, plus the checkbox column), and the filters stack.

### Selection and bulk changes

Shown when the collection has a `bulk` block and the person may use it
(`capabilities.bulkUpdate` / `bulkDelete`; actions the person cannot use are not shown).

- **Selecting.** A checkbox per row (disabled, with the lock, on rows the person may not
  change); the header checkbox selects every row shown (mixed state when only some are) or
  none. A new search, filter or order starts a new selection. There is no "select everything
  that matches": only rows on screen are selected.
- **The bar** appears with the first selected row: "3 selected", **Select none**, then the
  actions the schema declares: **Put online** / **Take offline** (`bulk.status`), one
  "Set <field>…" choice with **Apply** per `bulk.fields` entry (only its `values`; a relation
  lists the target's entries, plus "None" when optional), and **Delete** (`bulk.delete` and
  the delete role). On a desktop the bar stays at the top while scrolling; on a phone it stacks
  with touch-size buttons.
- **Confirmation** names the action and the count: "Take 3 items offline?", "Set Kind to
  “Table” on 2 items?", "Delete 3 items?" (a red button), with a note that each item is saved on
  its own and that refused items stay as they are. Escape or Cancel sends nothing.
- **Sending**: `updateEntries` / `deleteEntries` with each row's `revision`, in calls of 50
  ("Working… 50 of 120"); the list reloads after.
- **The report.** All done: a short message ("3 items changed."). Otherwise a notice that
  says "2 of 3 done. These were not changed:" and lists each failed row with its reason in
  plain words (someone else changed it meanwhile; you are not allowed to change it; it no
  longer exists; the field and its problem). The failed rows stay selected, and **Retry the
  ones that failed** sends only them again, with their fresh revisions (not the ones that no
  longer exist). A partial result is never announced as done; a lost session goes back to
  sign-in.

### The form

One input per field, in schema order:

| Kind | Input |
|---|---|
| `text`, `url` | A one-line box; with `maxLength`, a character counter. |
| `multiline` | A text area; with `maxLength`, a character counter. |
| `number` | A number box with `min`, `max` and `step` (`step: 1` when `integer`). |
| `boolean` | A switch (`role="switch"`). |
| `select` | A drop-down of the option labels ("None" when the field is optional). |
| `date` | A date picker; with `time`, a date-and-time picker (sent as RFC 3339, UTC). |
| `relation` | A picker: the current entry's title, **Choose**/**Change**, and a search box over `queryEntries` of the target collection (arrow keys and Enter work). The entry's id is stored. **Clear** for optional fields. |
| `list` | Items with add, remove and reorder. |
| `gallery` | The **photo grid** (below): photos saved one action at a time, independent of **Save**. |
| `image`, `imageList`, `video` | **Shown, not edited**: the photo(s) and the address as read-only text, with a note. For photos of a record use a `gallery` field (stored through the record adapter's `media`). |

`readOnly` fields are shown disabled and never sent. Required fields carry a `*` (and
"required" for screen readers). A localized field (`en.name`) shows its language.

**Saving** is per record, not through Publish: **Save** sends one `updateEntry` with only
the fields that changed and the `baseRevision` the editor read; **Create** sends one
`createEntry`. Before sending, the admin runs the same value checks as the server and shows
each problem under its input; nothing is sent until they are fixed. After a save the form
shows the entry as saved, a short message confirms it, and the list reloads.

What the editor sees when the server says no (never "saved"):

| Answer | Message |
|---|---|
| `validation_failed` | Each `details.issues[]` under its field ("Use 0 or more.", "This cannot be empty."…), plus "Some fields need a fix. Nothing was saved." |
| `conflict` | "Someone else changed this item after you opened it. Nothing was saved. Reload…", with **Reload**. |
| `forbidden` | "You are not allowed to change this item. Nothing was saved." (for a delete: "…to delete this item. Nothing was deleted.") |
| `not_found` | "This item no longer exists. It may have been deleted." |
| `unauthorized` | Back to the sign-in screen, as everywhere in the admin. |

**Read-only rows**: when the entry's rights (`getEntry` with `withPermissions`) say the person
may not change it, the form shows a lock and "You can see this item but not change it: it
belongs to someone else, or your role does not allow changes.", every input disabled, no
Save and no Delete (only **Back to the list**).

### The photo grid (`gallery` fields)

Photos are child rows plus files, so **each photo action is saved at once**, on its own; the
form's **Save** keeps saving the other fields. The grid says so in one line above the photos
("Photos are saved at once, one action at a time. The other fields are saved with “Save”.").
A new item shows "Create the item first, then add its photos."

- **Add photos** (a button, or drop files on the dashed zone): several files at a time, sent one
  after the other. Each file is first **made smaller in the browser**: longest side at most
  2000 px, re-encoded as WebP (or JPEG when the gallery does not accept WebP) at quality 0.82,
  then at lower quality and size until it is under 2.5 MB (and the gallery's `maxBytes`). A
  file already under 1 MB, within 2000 px and accepted (AVIF and PNG included) is sent as it is.
  Why: the file travels as base64 inside the JSON request, and serverless functions on Vercel
  refuse request bodies over 4.5 MB. Each file shows its stage ("Making it smaller…",
  "Uploading… 840 KB", "Uploaded (840 KB)" with the final size) or why it failed ("Not
  uploaded: too large even after making it smaller", "This file type is not accepted here",
  "This item already has 8 photos"…).
- **Order**: drag a photo onto another place, or use **←** / **→** ("Move photo 2 earlier"),
  which work with the keyboard and on touch screens; focus stays on the moved photo. The first
  photo carries a **Cover** badge.
- **Description** (alt text) under each photo, with a character counter (`altMaxLength`);
  **Save description** or Enter saves it, Escape puts the old one back.
- **Delete** (✕) asks first ("Delete this photo? The photo is removed from the item and from
  the storage."), then deletes it.
- Every change shows at once and is **rolled back** when the server refuses it ("You are not
  allowed to change these photos. Nothing changed."; a stale gallery is reloaded: "The photos
  changed meanwhile…"). A half-done delete (`partial_failure`) is never shown as deleted: "The
  photo file was deleted, but the photo is still listed. Reload, then delete it again", with
  **Reload photos**.
- Read-only when the caller may not change the record (no buttons). On a 390 px phone the grid
  has two columns and every button is a 40 px touch target. Actions are announced to screen
  readers (`role="status"`).

### The history (`History` / `Cronologia`)

Under the form of a saved item, when the store keeps a history (`capabilities.history`):

- **Newest first**, 50 at a time with **Load more**. Each entry says **what** ("Changed",
  "Created", "Deleted", "Photo added", "Photos reordered", "Photo description changed", "Photo
  removed"), **who** (the e-mail or name at the time) and **when** ("2 h ago", the exact date and
  time on hover). An AI change carries a badge **"AI on behalf of anna@example.com"**.
- The changed fields in a small **Field / Before / After** table, with the same formatting as
  the list (relation titles, option labels, dates). A field kept out of the history (`redact`)
  shows "not recorded"; a cut value shows "… (shortened)".
- An entry of a bulk change says **"Changed together with N other records"**.
- **Use this value** (per field, on "Changed" entries) copies the value **before** that change
  into the form as an **unsaved** change, focuses the field and says "Price: the earlier value is
  in the form. Check it, then Save." Nothing is written until the person presses **Save** (a
  new history entry then records it). It is offered only to people who may edit the row, never
  for read-only, redacted or shortened values, and shows "In the form" when the form already
  holds that value.
- A **read-only** row (rights say no) still shows its history, without the buttons.
- Empty: "No changes recorded yet."; an error shows **Retry**. The history reloads after every
  Save and every photo action.
- On a 390 px phone the table stacks (Before / After as labels), the button is a 40 px touch
  target, nothing scrolls sideways. Every text is in English and Italian.

**Delete** (when `capabilities.delete` and the row allows it) asks first in a dialog
("Delete “Blue lamp”? It is removed for good."), then sends `deleteEntry` with the revision.
The core refuses deletes from AI callers; the admin is used by people.

**Unsaved changes**: leaving the form (Back, Cancel, another collection, another mode) asks
"Leave without saving?"; closing the tab asks the browser's question.

Every text is in English and Italian. Dialogs are `role="alertdialog"` with focus kept
inside, Escape to cancel and focus returned; messages are announced (`aria-live`); every input
has a label; the interface text is at least 14 px.

---

## 2. The `layout` prop: full screen or inside your own page

```ts
layout?: 'fullscreen' | 'embedded';   // default 'fullscreen'
collection?: string;                  // open this collection first, e.g. 'products'
```

- **`fullscreen`** (default, unchanged): the admin covers the viewport (`position: fixed`,
  a very high `z-index`) and stops the page behind it from scrolling. Right for `/admin`.
- **`embedded`**: the admin fills the element you render it in: `position: relative`, its
  own stacking context (`isolation: isolate`), no page-wide `z-index`, the page's scroll and
  the URL hash left alone; toasts, dialogs and the phone bottom sheet stay inside its box.
  Give the parent a height (for example the content area of your panel, or
  `calc(100dvh - 64px)`); the admin needs at least 480 px. All its styles are scoped to
  `.mc-` classes, so nothing leaks into your page.

With Next.js, mount it in one of your own pages, under your own header and menu:

```tsx
// app/panel/products/page.tsx (your app)
import { createAdminPage } from '@mosto-cms/next/admin';
import { cms } from '@/mosto-cms.config';

const EmbeddedAdmin = createAdminPage(cms, { layout: 'embedded', collection: 'products' });

export default function ProductsPage(props: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <YourPanelShell>
      <div style={{ height: 'calc(100dvh - 64px)' }}>
        <EmbeddedAdmin {...props} />
      </div>
    </YourPanelShell>
  );
}
```

With a host-auth hook (`auth.resolvePrincipal`, see [`auth.md`](auth.md)) the person signed in
to your app is the editor: no second sign-in, no CMS sign-out. Without a framework, render
`<MostoAdmin layout="embedded" collection="products" apiPath="/api/mosto-cms" editor={…} />`
from `@mosto-cms/admin`.

The starter (`examples/starter`) has a working example at `/panel`: a fake shop panel with
the admin embedded and opened on the shop's products (run it with
`MOSTO_CMS_DEMO_RECORDS=1`, an in-memory demo store).
