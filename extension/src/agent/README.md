# `agent/` — agent-browser primitives for Gecko Orange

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

`harness.js` is injected by `utils/inject.js` immediately after
`scripts/hooks/spoof.js` as a **classic** script (`module: false`). Never
convert it to a module: an early `<script type="module">` seals the module map
and breaks `<script type="importmap">` on sites such as GitHub.

## Messaging

```
Client.agent(action, params)        page scripts / console
        │  window.postMessage({origin:'client'})
        ▼
utils/background.js Process          { type: 'agent', data: { cmd } }
        ▼
AgentController.execute(tabId, cmd)
        │  browser.tabs.sendMessage({ target: 'agent-page' })
        ▼
utils/inject.js                      window.postMessage({origin:'orange-agent-req'})
        ▼
agent/page/harness.js  →  window.__agent.*
        ▲
        └── {origin:'orange-agent-res', id, ok, data} resolves the sendMessage
```

External callers (palette, sidebar, automations, MCP) can skip `Process`:

```js
browser.runtime.sendMessage({ type: 'agent-command', tabId, cmd: { action: 'snapshot' } });
```

## Usage

```js
// full snapshot (content + refs)
const snap = await Client.agent('snapshot', { interactive: false, urls: true });

// compact interactive snapshot, then act by durable ref
const compact = await Client.snap({ interactive: true, compact: true });
await Client.agent('click', { selector: '@e4' });

// delta snapshots
await Client.agent('snapshot', { interactive: true });
const delta = await Client.agent('snapshot', { interactive: true, delta: true });

// reader
await Client.read({ url: 'https://docs.example.com/guide', outline: true });
await Client.read({ llms: 'index' });

// filter: plain text, a /wrapped/ regex, or an unwrapped alternative such as
// "Fluff & Tuff|KONG" (matched case-insensitively). Heading sections are kept
// when a heading matches; otherwise matching blocks/rows are kept.
await Client.read({ filter: 'Fluff & Tuff|KONG' });

// snapshot budget: page chrome (nav/header/footer/aside) is trimmed first,
// so the budget reaches the main content. Main is never collapsed.
await Client.agent('snapshot', { interactive: true, maxChars: 12000 });

// annotated screenshot (red boxes + numbered badges, cleaned up afterwards)
const shot = await Client.agent('screenshot', { annotate: true });

// network
await Client.agent('requests', { clear: true });
await Client.agent('route', {
    urlPattern: '/api/items',
    body: { mocked: true },
    contentType: 'application/json',
});
```

## Command reference

| Group | Actions |
| --- | --- |
| Navigation / tabs | `navigate`, `back`, `forward`, `reload`, `tab_list`, `tab_new`, `tab_switch`, `tab_close`, `tab_bind`, `url`, `title` |
| Perception | `snapshot`, `diff_snapshot`, `screenshot`, `read` |
| Interaction | `click`, `dblclick`, `contextmenu`, `hover`, `drag`, `fill`, `type`, `press`, `check`, `uncheck`, `select`, `scroll`, `focus`, `blur`, `wait`, `locate` |
| State / network | `evaluate`, `cookies_get`, `cookies_set`, `storage_get`, `storage_set`, `requests`, `route`, `unroute` |

`locate` strategies: `role`, `text`, `label`, `placeholder`, `alt`, `title`, `testid`.
`press` accepts key chords such as `Control+a`, `Meta+Shift+p`, `Alt+Enter`.

Refs are durable per document: the same DOM node keeps the same `@eN` across
snapshots. A detached ref is recovered by a unique `(role, name)` match, or
raises a stale-ref error asking for a fresh snapshot.

## Localhost bridge (MCP / CLI)

`background/bridge.js` keeps one WebSocket open to a local daemon at
`ws://127.0.0.1:19455` and forwards its commands to `AgentController.execute()`.
Configuration lives in `browser.storage.local`:

```js
{ orange_bridge: { enabled: true, url: 'ws://127.0.0.1:19455', secret: '<token>' } }
```

From `about:debugging` → Inspect (background console):

```js
OrangeBridge.status();
await OrangeBridge.setSecret('<token>'); // persists + reconnects
OrangeBridge.reconnect();
```

The extension sends `{ type: 'hello', secret, client, version, userAgent }` on
open and processes `{ type: 'cmd', id, tabId, cmd }` only after
`{ type: 'hello_ok' }`. Responses are
`{ type: 'res', id, ok, result }` or `{ type: 'res', id, ok: false, error }`.
A close with `4001` pauses reconnection until the config changes or
`OrangeBridge.reconnect()` is called. A close with `4002` means another
browser instance won the hub; that instance also stays idle instead of
starting a reconnect ping-pong. Reconnect backoff is
`500ms → 1000ms → 2000ms → 2500ms` (capped).

When a command resolves a tab it becomes the sticky bound tab, so the
user's later tab switches do not redirect the agent. The first command
without a `tabId` adopts the active tab; `tab_new` / `tab_switch` /
`tab_bind` also set it. Use `tab_bind` with a numeric id to pin and with
`null` to unpin. Palette submissions are forwarded to the daemon as
`{ type: 'event', event: 'palette_message', text, tabId }`.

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
