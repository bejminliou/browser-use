# Browser Use

Control Zen or Firefox on macOS from an MCP client or the terminal.
The menu bar app runs a local hub. The browser extension connects to it,
and the bundled `browser-use` CLI serves MCP over stdio.

**Building from source?** Save your work in Zen, then run `just install`
to install or update everything. Use `just ext` for extension-only changes.
Run `just` in the checkout to see all commands grouped by task.

## Install on a Mac with Zen

Download **BrowserUse.zip** from the [latest release](https://github.com/bejminliou/browser-use/releases/latest), unzip it and open **Install Browser Use.command** on macOS 15 or later. The file
includes the menu bar app, MCP binary and extension for both Intel and Apple
silicon. No package manager, build tools or administrator account are needed.
Only run a copy you trust. This local build is ad-hoc signed and macOS may
require approval.

1. Save open work. Review the selected profile and type `y` to continue.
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

## Develop from source

Use macOS 15+, Swift 6 (Xcode 16+), Rust 1.89+ and a recent
[`just`](https://github.com/casey/just). Extension builds and checks also
use Node.js 20+, npm and `web-ext` on your PATH.

### Everyday commands

| Command | What happens |
| --- | --- |
| `just install` | Build and install the app, CLI and extension, configure Zen, restart it and verify the connection. |
| `just ext` | Rebuild only the extension with local userscripts and open it in Zen. |
| `just reload` | Build and restart the debug menu bar app, link the CLI and wait for the hub. |
| `just dev-cli` | Rebuild and link only the debug CLI. The running app stays open. |
| `just check` | Check Rust formatting, run Rust and extension tests, build and smoke-test the app, lint the extension and validate the shared catalog. |

### Install or update from this checkout

Save open work before running `just install`. It restarts Zen and applies
the [profile-wide settings](#install-on-a-mac-with-zen), including allowing
unsigned extensions. Approve the Browser Use add-on if Zen prompts you.

The command updates Browser Use in place, preferring `/Applications` if
both locations exist. It keeps an existing `~/Applications` install when
that’s the only copy. A fresh install uses `/Applications` if writable and
`~/Applications` otherwise. It saves the replaced app under
`~/Library/Application Support/Browser Use/previous.*`, starts the installed
hub, links `~/.local/bin/browser-use` and reuses your pairing secret.

Wait for **Browser Use connected**. This checks the installed XPI against
the build and verifies the hub connection. For first-time MCP setup, paste
the printed instructions into your harness. For updates, reconnect the MCP
client to load the new binary. The command leaves the clipboard alone.

| What changed? | What to run |
| --- | --- |
| Extension code or a `.user.js` script | `just ext`, approve the update and reload the page |
| Local routines in `~/.browser-use/site-tools/` | Nothing. The server reads them from disk on demand. |
| Bundled routines in `site-tools/`, Rust, or the app | `just install`, then reconnect MCP |
| CLI-only development with a client using the symlink | `just dev-cli`, then reconnect MCP |

### Manual development setup

1. Run `just reload` and put `~/.local/bin` on your PATH.
2. For Zen with unsigned add-ons enabled, run `just ext` and approve the
   installation. For temporary development in Firefox, run `just extension`
   and load `build/browser-use.xpi` through **Load Temporary Add-on** in
   `about:debugging#/runtime/this-firefox`. Permanent installs on standard
   Firefox require signing.
3. For the first manual pairing, run `browser-use secret` and paste the
   setup command into **Browser Use → Inspect → Console** in `about:debugging`.
   Keep the secret private.
4. Run `browser-use status` and reload existing tabs to inject the extension.

For a release build, `just build` produces `build/Browser Use.app`.

### Update Browser Use

Run `just ext` to build `build/browser-use.xpi` and open it in Zen.
Use `just extension` to build the same file without opening Zen.
The XPI includes [userscripts](extension/SITE_HOOKS.md) from this checkout
and your local `~/.browser-use/userscripts/` directory. For distribution,
use `just installer` or `just release`. They automatically exclude local scripts.

Browser Use keeps its pairing secret, site tools and userscripts under
`~/.browser-use/`. When upgrading from a different data directory, copy
`secret`, `site-tools/` and `userscripts/` there before the first launch.
Keep the directory owner-only and the secret at mode 0600. To override
defaults, use `BROWSER_USE_PORT`, `BROWSER_USE_SECRET`,
`BROWSER_USE_SITE_TOOLS_DIR` or `BROWSER_USE_USERSCRIPTS_DIR`.

### Test and package

Run `just test` for Rust and app checks, `just test-extension` for the Node
suite or `just check-site-tools` for shared routines and userscript checks.
For a live MCP round trip, run `just test-firefox`. It uses a disposable
headless profile and local fixtures. It prefers Zen in `/Applications` and
falls back to Firefox. Set `FIREFOX_BIN` to select a specific executable.

Universal builds need the opposite Mac Rust target on stable. On Apple
silicon run `rustup target add --toolchain stable x86_64-apple-darwin`.
On Intel use `aarch64-apple-darwin`.

| Command | Output |
| --- | --- |
| `just installer` | `build/Install Browser Use.command` plus both release ZIPs |
| `just test-installer` | A fresh installer and a smoke test in a temporary home |
| `just release` | Rust, app and extension tests followed by the installer and both release ZIPs |

Push a version tag to build and publish both ZIPs through GitHub Actions.
Put optional release notes in `.github/release-notes/<tag>.md`. GitHub
generates notes when that file is absent.

## Connect an MCP client

Keep one copy of Browser Use.app running. It owns the hub at
`ws://127.0.0.1:19455`. Configure a stdio server with argument `mcp`
and the absolute path to the CLI for your installation.

| Setup | CLI path |
| --- | --- |
| Zen installer | `~/Applications/Browser Use.app/Contents/MacOS/browser-use` |
| `just install` | `~/.local/bin/browser-use` or the installed path printed at setup |
| `just reload` or `just dev-cli` | `~/.local/bin/browser-use` |

Expand `~` to your home directory in the client configuration. Reconnect
the client after changing the CLI so it picks up new tools and schemas.

### CLI examples

```bash
browser-use status
browser-use snap -i
browser-use site-tool catalog
browser-use --help
```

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
  Put personal `.user.js` files in `~/.browser-use/userscripts/<hostname>/`
  and run `just ext` to update Browser Use in Zen.

## Repository layout

- `rust/` contains the hub, MCP server, CLI and C interface.
- `macos/` contains the Swift menu bar app and bundle scripts.
- `extension/` contains the Firefox and Zen companion and its build tools.
- `site-tools/` and `userscripts/` contain shared routines and automatic scripts.
- `scripts/` contains the installer, smoke test and release packaging.
