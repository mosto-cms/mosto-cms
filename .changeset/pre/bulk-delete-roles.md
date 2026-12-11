---
'@mosto-cms/core': patch
'@mosto-cms/admin': patch
---

`bulk.delete` accepts a list of host roles (only they delete a selection; others with the
`delete` role delete one entry at a time). The admin hides the visual editor and the publish
history for a person whose scope holds only record collections, and opens on the lists.
Found while wiring agents into a host app (GDS) before the 0.1.0-alpha.6 release.
