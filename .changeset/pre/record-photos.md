---
'@mosto-cms/core': patch
'@mosto-cms/adapter-supabase': patch
'@mosto-cms/admin': patch
'@mosto-cms/next': patch
---

Record photos: the `gallery` field kind for record collections.

- Core: a `gallery` field (record collections only) holds an ordered list of
  `{ id, url, alt, position }` (position 0 = the cover), with `accept`, `maxBytes` (default
  3,000,000, under Vercel's 4.5 MB request limit in base64), `maxItems`, `altRequired`,
  `altMaxLength`. New `mosto-cms/2` operations `uploadRecordMedia`, `reorderRecordMedia`,
  `updateRecordMedia`, `removeRecordMedia` (`mosto-cms/1` clients and file collections are
  unchanged). The core checks before the store: a writable gallery, the record visible, an
  optional record `baseRevision`, the declared type against `accept` and the file's first bytes,
  size, count and description. AI callers never remove photos. `deleteEntry` removes a record's
  photo files first. New error code `partial_failure` (a multi-step photo action stopped
  half-way; never a success). `revalidate` is called after every photo action.
- `MediaAdapter` is now the concrete photo contract (`list`, `covers`, `upload`, `reorder`,
  `update`, `remove`, `clear`), exposed as `RecordAdapter.media`; the earlier sketch
  (`createUpload`, `publicUrl`) and its `MediaTarget` / `MediaUpload` / `MediaFileMeta` types are
  gone. `createMemoryRecordAdapter({ media })` implements it; `runMediaAdapterContract` in
  `@mosto-cms/core/testing` checks any implementation.
- `@mosto-cms/adapter-supabase`: a `gallery` mapping per collection (child table, foreign key,
  file, order, alt columns, bucket, folder, URL, max items) through the signed-in user's own
  client for both the table and Storage. Upload stores the file then inserts the row (and deletes
  the file again if the row is refused); remove deletes the file first, then the row; reorder
  rewrites positions (not atomic: put back on failure); object names are random uuids with the
  extension of the checked type. The testing fake gains Storage buckets with storage policies.
- Admin: a photo grid for `gallery` fields in the record form (multi-upload with drag and drop,
  in-browser compression to 2000 px WebP/JPEG at 0.82, per-file progress and errors, reorder by
  drag and drop and by buttons, a Cover badge, descriptions with a counter, delete with
  confirmation, optimistic changes rolled back on refusal, Italian and English, 390 px phones);
  a `gallery` list column shows the cover.
- `@mosto-cms/next`: the request body limit also fits a gallery's `maxBytes`.
