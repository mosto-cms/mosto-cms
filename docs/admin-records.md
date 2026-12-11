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
| `list.columns` | The table columns, in order. An `image` column shows a small thumbnail; `select` shows the option label; `boolean` shows Yes/No; `relation` shows the title of the linked entry; dates and numbers are formatted for the editor's language. |
| `status` | The status column is an **online/offline switch** on each row (a pill). One click writes only the status field (`updateEntry` with that field and the row's `revision`). Rows the editor may not change (`can.update: false`) show a plain pill. When `status.field` is not in `columns`, the column is added at the end. |
| `list.search` | A search box (none when the list is empty). It searches after a short pause while typing, one request per pause. |
| `list.filters` | One control per declared filter: chips for `select` and `boolean` (`eq`: one choice, `in`: several), a choice of entries for a `relation`, two boxes (from, to) for `range` on numbers and dates, one box for `gte`/`lte`, a text box otherwise. |
| `list.sort` | Only the `fields` listed are sortable: their column header is a button (ascending, then descending, `aria-sort` set). The default order is shown on its column. |
| `list.pageSize` | The page size. More entries come with **Load more** (the server's cursor). The count says "10 of 12" when the store can count. |
| `capabilities.create` | The **New** button. |

Loading, empty ("Nothing here yet", with New) and no-results ("try other words or clear the
filters") states are shown; errors offer **Try again**. A row opens with a click anywhere on
it or with the button in its first cell (keyboard). The list keeps its search, filters and
pages while a form is open, and reloads after a save or a delete.

On a phone (up to 820 px wide) the table scrolls sideways with the first column pinned (the
first two when the first is a thumbnail), and the filters stack.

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
| `image`, `imageList`, `video` | **Shown, not edited yet**: the photo(s) and the address as read-only text, with a note. Uploads for record collections need a `MediaAdapter`, which has no implementation yet ([`records.md`](records.md), section 5); the admin does not store record media anywhere else in the meantime. |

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
