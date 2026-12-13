# Early site scripts

Use a [site routine](../SITE_TOOLS.md) for an on-demand task. Add a hook only
when the task depends on an event that may happen before a routine runs.
Hooks ship in the extension and run automatically on matching documents.
Saving a routine never installs a hook.

## YouTube example

[The navigation hook](src/site-hooks/www.youtube.com/navigation.js) loads at
`document_start` on the top-level `https://www.youtube.com` origin. It observes
YouTube’s navigation events before the first page scripts register listeners.
It publishes two attributes on `<html>` that a routine can read even from
an isolated content script.

| Attribute | Meaning |
| --- | --- |
| `data-browser-use-youtube-navigation` | `loading` during navigation, `ready` on finish, initial DOM parsing without a navigation, or back/forward cache restore |
| `data-browser-use-youtube-revision` | Count of observed navigation starts in this document, initially zero |

For example, use this step before reading controls that can remain mounted
during a video change.

```json
{"action":"wait","selector":"html[data-browser-use-youtube-navigation='ready']","timeoutMs":3000,"optional":true}
```

Check a target-specific condition as well. A ready signal cannot guarantee
that async content has arrived. The attributes are page-visible, mutable
and untrusted. The optional wait lets the routine keep working if a browser
has an older extension, or YouTube changes its events. A workflow that
requires a specific hook should report a missing marker clearly.

## Adding a hook

1. Record which event must be captured before the first snapshot. Check the
   target origin, expected timing and lifecycle in a disposable test tab.
2. Add a classic script under `extension/src/site-hooks/<exact-host>/<name>.js`.
   Use an IIFE and guard both `window === window.top` and exact
   `location.origin`, including the scheme and any nonstandard port. Use the
   same hostname as the matching shared routine.
3. Register it in `extension/src/manifest.json` with a literal HTTPS host,
   `world: "MAIN"` and `run_at: "document_start"`. A narrow path is preferable
   unless the site can enter the target route via same-document navigation
   from other paths. Keep the top-level frame default.
4. Keep observations minimal. Do not collect credentials, persist browsing
   history, accept page commands, load remote code or perform unsolicited
   mutations. Do not assume the root element exists at startup. Avoid page
   global names and remove temporary listeners when they are no longer needed.
5. Test origin and subframe rejection, initial load, SPA transitions and
   restoration. From `extension/`, run `npm run check-hooks`, `npm test`
   and `npm run lint`. The registration check also runs before packaging.
6. Build with `just extension` at the repository root. Install the updated XPI,
   open a fresh page and verify behavior through Browser Use. Existing pages
   did not see the new hook at their original document start.

Review and distribute the hook and its consuming routine together. Shared
routines ship with the native binary. Changes to early scripts require an
extension update.
