---
'@mosto-cms/core': patch
'@mosto-cms/auth': patch
'@mosto-cms/admin': patch
'@mosto-cms/overlay': patch
'@mosto-cms/next': patch
'@mosto-cms/adapter-fs': patch
'@mosto-cms/adapter-github': patch
---

One login with the host app: the CMS can trust the site's own sign-in.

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
