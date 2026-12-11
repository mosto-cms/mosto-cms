---
'@mosto-cms/admin': patch
'@mosto-cms/next': patch
---

Record collections in the admin, and an embedded layout.

- The admin speaks `mosto-cms/2` (`X-Mosto-Protocol`) and shows record collections in All
  content under Lists. A server that only speaks `mosto-cms/1` gets the same admin as before.
- List view driven by the schema's `list` block: configured columns (image thumbnails,
  option labels, related titles, formatted numbers and dates), an online/offline switch per
  row from `status` (one `updateEntry` of that field), a debounced search, filters (chips for
  select and boolean, entry choice for relations, from/to for ranges), sorting limited to
  `sort.fields`, Load more with the server's cursor, loading, empty, no-results and error states.
- Record form: one input per kind (text, multiline, url, number with min/max/step, boolean
  switch, select, date and date-time, relation picker over `queryEntries`, list), read-only
  fields disabled, required marks, character counters, the same value checks as the server
  before sending. One form = one write: `createEntry`, or `updateEntry` with only the changed
  fields and the `baseRevision` read. `validation_failed` issues show under their fields;
  `conflict` offers Reload; `forbidden` and `not_found` are never shown as saved. Delete asks
  in a dialog first. Leaving with unsaved changes asks first. Photos of record collections are
  shown read-only until a media adapter exists.
- `<MostoAdmin layout="embedded">` fills its parent instead of covering the viewport (no fixed
  positioning, no page-wide z-index, page scroll and URL hash untouched), and `collection`
  opens a collection first. `createAdminPage(cms, { layout, collection })` passes both through.
- English and Italian. Docs: docs/admin-records.md.
