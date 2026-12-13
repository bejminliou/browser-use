# browser-use

A localhost WebSocket bridge, stdio MCP server, and native macOS menu bar app
for driving Gecko-based browsers (Firefox / Zen).

```text
Browser Use.app ── in-process hub ── ws://127.0.0.1:19455 ── Firefox / Zen
      │                   ▲
      │ links             │ ws /peer (lazy reconnect)
      │ libbrowser_use.a  │
      ▼                   │
  browser-use  ───────────┘
  (CLI + stdio MCP server)
```

- **`Browser Use.app`** hosts the loopback HTTP/WebSocket hub in-process via
  `libbrowser_use.a`. App open = hub on; quit = hub off.
- **`browser-use`** is the bundled CLI and stdio MCP server (`Contents/MacOS/browser-use`),
  lazily reconnecting to the app across restarts.

## Install on a Mac with Zen

Double-click **Install Browser Use.command** on macOS 15 or later. The file
includes the menu bar app, MCP binary and extension for both Intel and Apple
silicon. No package manager, build tools or administrator account are needed.
Only run a copy you trust. This local build is ad-hoc signed and macOS may
require approval.

1. Save open work. If using the old combined Orange extension, update or
   disable it first. Review the selected profile and type `y` to continue.
2. Zen restarts. Approve **Browser Use** in its extension prompt. Private-window
   access is optional. If the prompt is missing, use **Install Add-on From File**
   in `about:addons` with `~/Library/Application Support/Browser Use/browser-use.xpi`.
3. Wait for **Browser Use connected**, then paste the copied message into
   your agent harness. A copy stays in
   `~/Library/Application Support/Browser Use/harness-prompt.txt`.
   Keep `~/Applications/Browser Use.app` running while using MCP.

**Profile-wide changes.** Zen will accept unsigned extensions, including
ones unrelated to Browser Use. Only install trusted XPIs. The installer sets
background timer minimums to 4 ms, disables timer budgeting and process
priority demotion, requests 60 Hz throttled rendering, and disables background
video suspension and low-memory tab unloading. This can increase battery and
memory use. macOS and Gecko may still suspend or limit background work.
The installer leaves private-window permissions to Zen.

The script keeps other settings in `user.js` and backs up original values in
`browser-use-backup` inside the profile. It uses a temporary, owner-only
Mozilla managed storage manifest for pairing, then removes it. No secret
goes into the installer, XPI or setup message. The extension stores its
connection locally. Use the same installer from Terminal for maintenance.

```bash
bash "Install Browser Use.command" --check           # inspect without installing
bash "Install Browser Use.command" --profile "/path/to/zen/profile"
bash "Install Browser Use.command" --prompt          # print harness instructions
bash "Install Browser Use.command" --restore         # restore profile settings
```

Restore leaves the app and extension installed. Zen may disable the
unsigned extension when signing requirements return.

## Developer requirements

- macOS 15+, Swift 6 (Xcode 16+)
- Rust 1.89+ (`cargo`)
- [`just`](https://github.com/casey/just)
- Firefox or Zen configured to connect over the local WebSocket protocol (`3.0.0`)

## Build & Install

```bash
just installer      # universal build/Install Browser Use.command
just install        # release build -> /Applications/Browser Use.app + ~/.local/bin/browser-use
just build          # release build only -> build/Browser Use.app
just test           # cargo test + release bundle + app sanity checks
```

To build the standalone installer, also install Node, web-ext and the
opposite Mac Rust target with rustup on stable. On Apple silicon run
`rustup target add --toolchain stable x86_64-apple-darwin`. On Intel use
`aarch64-apple-darwin`. Run `scripts/test-installer.sh` after packaging to
check the installer in a disposable home. `scripts/release.sh` packages the
single executable in BrowserUse.zip.

Dev loop:

```bash
just reload         # debug Rust + Swift build, restart Browser Use.app, wait for /health
just dev-cli        # point ~/.local/bin/browser-use at target/debug/browser-use
```

Other recipes: `just verify`, `just verify-menu`, `just snapshot`, `just icons`, `just stop`, `just clean`.

## Usage

Launch the app (`open "/Applications/Browser Use.app"` or `just reload`), then point your MCP client at the bundled binary:

```bash
"/Applications/Browser Use.app/Contents/MacOS/browser-use"
```

### CLI

```bash
browser-use status                      # hub, browser connection, and open tabs
browser-use secret                      # print/initialize the shared secret
browser-use snap [-i] [-c]              # accessibility snapshot
browser-use click <@ref|selector>       # click an element
browser-use fill <@ref|selector> <text> # fill a field
browser-use read [url]                  # read page as Markdown
browser-use --help                      # full flags & options
```

## Layout

- `rust/` — Core library (`secret`, `hub`, `peer`, `format`, `tools`, `mcp`, `cli`, `ffi`) + C-ABI header (`rust/include/browser_use.h`)
- `macos/` — SwiftPM menu bar app (`Shell/`, `Kit/`, `DevTools/`, `BrowserUse/`) linking `libbrowser_use.a`
## Firefox / Zen companion

The standalone **Browser Use** add-on lives in `extension/`. It requires no
Orange installation. When migrating, update or disable the old combined
Orange first so two bridges do not compete for the hub. The new extension ID
has separate storage, so pair it once even if Orange was already paired.

1. With Node 20+ and web-ext installed, run `just extension` to produce
   `build/browser-use.xpi`. For development, use **Load Temporary Add-on**
   in `about:debugging#/runtime/this-firefox` and select the generated XPI.
   Permanent installs on standard Firefox require signing.
2. Launch Browser Use.app and run `browser-use secret`. Paste the setup
   command into **Browser Use → Inspect → Console** in about:debugging.
   Keep the secret private. The existing ~/.orange-mcp path and ORANGE_*
   environment variables remain compatible.
3. Check `browser-use status` and reload existing pages to inject the harness.
   Run `just test-extension` for the companion tests.

## MCP workflows

- **Frames** — use `browser_snapshot` to see nested frames and act on their
  tab-wide `@eN` refs. Scope snapshots and screenshots to a ref. For JavaScript
  evaluation, use `frameId` from the iframe line. Restricted frames can remain
  placeholders. After navigation take a new snapshot.
- **Files** — `browser_upload` accepts `{"tabId":42,"target":"#picker","paths":["/tmp/report.pdf"]}`.
  This selects files and dispatches input and change events. The page may upload
  immediately. Only choose authorized files. The limit is 256 files and 32 MiB
  combined.
- **Tabs** — `browser_tabs` accepts `{"action":"close","tabIds":[12,15,19]}`.
  It reports missing tabs separately. Omit both ID fields to close the active tab.
- **[Site routines](SITE_TOOLS.md)** — use `browser_site_tool` or the
  `site-tool` CLI to discover, test and save workflows. Call
  `browser_site_tool` with `{"action":"guide"}` for an in-session example.
  See [authoring](site-tools/AUTHORING.md) to contribute shared routines
  or [userscripts](extension/SITE_HOOKS.md) for automatic page behavior.
  Put personal `.user.js` files in `~/.orange-mcp/userscripts/<hostname>/`
  and run `just install-userscripts` to open the personal build in Zen.

Run `just test-firefox` on macOS for the end-to-end check. It uses web-ext,
a temporary headless Firefox profile, an ephemeral hub, local fixture pages
and an isolated routine directory. Set `FIREFOX_BIN` to override the default
Firefox executable.
