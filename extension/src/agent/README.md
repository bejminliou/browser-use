# `agent/` — agent-browser primitives for Browser Use

A Firefox/Zen (MV2) port of the agent-browser primitives: durable `@eN`
refs, DOM accessibility snapshots, blocker hit-testing, delta snapshots,
annotated screenshots, a markdown/`llms.txt` reader, and a per-tab
`webRequest` tracker/router.

## Layout

```
agent/
├── background/
│   ├── controller.js   per-tab command dispatcher + snapshot revisions
│   ├── bridge.js       localhost WebSocket bridge for MCP/CLI daemons
│   ├── read.js         markdown / llms.txt / outline / section filter
│   ├── screenshot.js   captureTab (background-safe) + Set-of-Mark annotations
│   ├── diff.js         ref-stripped comparison, Myers diff, delta splices
│   └── network.js      per-tab request tracking + route mocking
└── page/
    └── harness.js      classic MAIN-world script extending window.__agent
```

`harness.js` is registered in the manifest immediately after
`scripts/hooks/spoof.js` as a **classic** script (`module: false`). Never
convert it to a module: an early `<script type="module">` seals the module map
and breaks `<script type="importmap">` on sites such as GitHub.

## Messaging

The controller addresses each content script by frame ID. The isolated
content script forwards page actions to the MAIN harness and maps window
paths to browser frame IDs. `frames.js` maintains tab-wide refs.

Refs are durable per document: the same DOM node keeps the same `@eN` across
snapshots. A detached ref is recovered by a unique `(role, name)` match, or
raises a stale-ref error asking for a fresh snapshot.

## Localhost bridge (MCP / CLI)

`background/bridge.js` keeps one WebSocket open to a local daemon at
`ws://127.0.0.1:19455` and forwards its commands to `AgentController.execute()`.
Configuration lives in `browser.storage.local`:

```js
{ browser_use_bridge: { enabled: true, url: 'ws://127.0.0.1:19455', secret: '<token>' } }
```

From `about:debugging` → Inspect (background console):

```js
BrowserUseBridge.status();
await BrowserUseBridge.setSecret('<token>'); // persists + reconnects
BrowserUseBridge.reconnect();
```

The extension sends `{ type: 'hello', secret, client, version, userAgent }` on
open and processes `{ type: 'cmd', id, tabId, cmd }` only after
`{ type: 'hello_ok' }`. Responses are
`{ type: 'res', id, ok, result }` or `{ type: 'res', id, ok: false, error }`.
A close with `4001` pauses reconnection until the config changes or
`BrowserUseBridge.reconnect()` is called. A close with `4002` means another
browser instance won the hub; that instance also stays idle instead of
starting a reconnect ping-pong. Reconnect backoff is
`500ms → 1000ms → 2000ms → 2500ms` (capped).

When a command resolves a tab it becomes the sticky bound tab, so the
user's later tab switches do not redirect the agent. The first command
without a `tabId` adopts the active tab; `tab_new` / `tab_switch` /
`tab_bind` also set it. Use `tab_bind` with a numeric id to pin and with
`null` to unpin.

## Notes

- Screenshots prefer `tabs.captureTab(tabId)`, which renders a background tab
  without activating it. If it rejects, the code falls back to
  `captureVisibleTab` and activates the tab, adding a note to the result.
  Both accept `rect` in **document** CSS pixels (Firefox 82+), so region and
  full-page captures do not stitch screenshots.
- Commands run in the background by default. Pass `focus: true` to
  `AgentController.page` (or a command's params) to activate the tab first;
  `tab_switch` always brings the tab forward.
- `read` runs in the persistent background page, so it bypasses page CORS via
  `<all_urls>` host permissions.
- `network.js` attaches blocking `webRequest` listeners lazily; response bodies
  are rewritten through `filterResponseData`, with CORS headers added for
  mocked JSON.  `requests` records request bodies (bounded to a 16 KB preview)
  and reports `justStartedTracking: true` on the first call that attaches the
  listeners, since earlier traffic was never observed.
- `evaluate` runs in the page MAIN world through the harness (so `window.*`
  globals and expando props such as `__reactProps$…` are visible).  When the
  page CSP blocks the harness's `Function()`/`eval`, the background retries
  with the privileged `browser.scripting.executeScript({ world: "MAIN" })`
  API, which is compiled and injected by the browser rather than by a page
  script.  `tabs.executeScript` (isolated world) is the last resort only when
  both MAIN-world paths are unavailable.
