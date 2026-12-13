# Automatic userscripts

Ask an agent working in this checkout to investigate a site and create a
personal userscript. For example,

> On example.org, find the reading width control and keep the wide option
> selected on article pages. Create a personal Browser Use userscript. Verify
> a reload and in-app navigation. Leave other sites and my existing tabs alone.

Use [the investigation playbook](../site-tools/AUTHORING.md) to establish the
behavior first. Use a [site tool](../SITE_TOOLS.md) for an on-demand command.
A userscript runs automatically in every matching top-level document, even
when the MCP client and menu bar app are closed.

## Add a script

With Node 20+, web-ext and just installed, create a file such as
`~/.orange-mcp/userscripts/example.org/reading-width.user.js`. The example
below illustrates a site that exposes an article width CSS variable.

```js
// ==UserScript==
// @name Wider article columns
// @match https://example.org/articles/*
// @run-at document-end
// @grant none
// ==/UserScript==

document.documentElement.style.setProperty("--article-width", "80ch");
```

From the repository root run `just userscripts` to validate, list and build
`build/browser-use-personal.xpi`. Run `just install-userscripts` to rebuild and
open the XPI in Zen. Approve the update to Browser Use, then open a fresh page.
The add-on ID stays the same. No new pairing or second bridge is needed.
The agent should verify the behavior through Browser Use MCP in an owned
background tab, including reload, other routes and relevant SPA transitions.

- To change a script, edit it and rerun `just install-userscripts`.
- To disable it, append `.disabled` to the filename and rebuild and install.
  Re-enable by removing the suffix and repeating. Reload existing pages.
  Removing code does not undo settings it already changed.
- To restore the public version, install `build/browser-use.xpi` from
  `just extension`. Public updates replace personal builds. Rebuild the
  personal XPI against the updated checkout to restore your scripts.
- Override the private source directory with `BROWSER_USE_USERSCRIPTS_DIR`.
  Never distribute a personal XPI. Its JavaScript is readable in the archive.

## Supported format

Use one directory per exact lowercase HTTPS hostname and lowercase filenames
such as `reading-width.user.js`. Use letters, digits, hyphens and underscores.
Start the file with the header shown above. Include a name and one or more
`@match` lines for paths on that host. The compiler also accepts optional
`@version`, `@description` and `@grant none`. For local fixtures only, use
`http://127.0.0.1:<port>/*` under `127.0.0.1/`. Every file targets one origin.

| @run-at | Use |
| --- | --- |
| document-start | Install listeners before site scripts run. The root element may be absent. |
| document-end | Work with the parsed DOM. Async controls may still be loading. |
| document-idle | Default for nonurgent changes. |

The builder emits a strict, function-scoped classic script and native MAIN
world manifest entry. No runtime code download, browser storage or background
evaluation is involved. There are no GM APIs, external dependencies via
`@require`, subframe injection or privileged grants. Treat scripts as trusted
code with access to the page. Review sources and keep secrets out of them.

Path matching happens on document creation. For single-page apps, register
on the necessary entry paths, re-check the current route on each transition
and make changes idempotent. Prefer a site event or a bounded observer.
Check existing Orange rules before moving a script to avoid duplicate effects.

## Shared scripts

Place reviewed portable files under `userscripts/<hostname>/` in this repo.
The [YouTube script](../userscripts/www.youtube.com/navigation.user.js) is
a working example. It marks loading and ready states in
`data-browser-use-youtube-navigation` and counts SPA transitions in
`data-browser-use-youtube-revision`. These page-visible markers are hints.
Always verify the actual target before acting.

The builder scans shared scripts first, then personal scripts only when
requested. Duplicate paths fail. The source manifest is a template. Build
and lint use temporary copies. For unpacked development, run
`node extension/scripts/userscripts.mjs stage build/dev-addon` with a fresh
destination, optionally appending `--personal`. Load its manifest in Zen.

Run `just test-extension`, `just extension`, `(cd extension && npm run lint)`
and `FIREFOX_BIN="/Applications/Zen Browser.app/Contents/MacOS/zen" just test-firefox`.
Add tests for the actual site behavior, including wrong origins and repeated
navigation. Distribute shared scripts with the XPI and any companion routines
with the app.
