---
'@mosto-cms/core': patch
'@mosto-cms/admin': patch
'@mosto-cms/adapter-supabase': patch
---

Duplicate values point at their field. A new `validation_failed` issue code `unique` (core);
`@mosto-cms/adapter-supabase` answers it on the first mapped column of a unique key, so a
composite key led by a scope column (`account_id, slug`) names the field instead of a generic
`conflict`, also on Supabase, where the key columns are read from the constraint name; the
admin shows its own text under the field.
