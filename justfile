set export

APP_NAME := "Browser Use"
BUNDLE_ID := "com.browser-use.menubar"
VERSION := "0.1.0"
BUILD := "1"

APP := "build/" + APP_NAME + ".app"
BIN := APP + "/Contents/MacOS/" + APP_NAME
CLI := APP + "/Contents/MacOS/browser-use"

[private]
default:
    @just --list --unsorted

# Build with personal userscripts and open the XPI in Zen for approval.
[group('everyday')]
ext: userscripts
    open -a "Zen Browser" build/browser-use-personal.xpi

# Restart the debug app, link its CLI and wait for the hub.
[group('everyday')]
reload: _debug stop (_link CLI)
    #!/usr/bin/env bash
    set -euo pipefail
    open "{{ APP }}"
    for _ in {1..150}; do
        if curl -fs --max-time 1 "http://127.0.0.1:${ORANGE_PORT:-19455}/health"; then
            echo
            echo "Hub ready. Reconnect MCP clients to pick up CLI changes."
            exit 0
        fi
        sleep 0.1
    done
    echo "Hub unavailable. See ~/Library/Logs/browser-use/hub.log" >&2
    exit 1

# Rebuild and link the debug CLI without restarting the app.
[group('everyday')]
dev-cli: _debug-cli (_link "target/debug/browser-use")

# Run formatting, native tests, extension tests, lint and catalog validation.
[group('everyday')]
check: _fmt test test-extension _lint _catalog

# Build the shared XPI without personal scripts.
[group('extension')]
extension:
    cd extension && npm run build

# Build and open the shared XPI in Zen.
[group('extension')]
install-extension: extension
    open -a "Zen Browser" build/browser-use.xpi

# Build the personal XPI without opening Zen.
[group('extension')]
userscripts:
    node extension/scripts/userscripts.mjs build --personal

# Assemble the release app and CLI in build/.
[group('app')]
build:
    cargo build --release
    CONFIG=release ./macos/Scripts/build-app.sh

# Replace the app in /Applications and link its CLI.
[group('app')]
install: build stop _copy-app (_link ("/Applications/" + APP_NAME + ".app/Contents/MacOS/browser-use"))

_copy-app:
    rm -rf "/Applications/{{ APP_NAME }}.app"
    ditto "{{ APP }}" "/Applications/{{ APP_NAME }}.app"

# Quit the running menu bar app.
[group('app')]
stop:
    #!/usr/bin/env bash
    set -euo pipefail
    pgrep -x "Browser Use" >/dev/null || exit 0
    osascript -e 'tell application "Browser Use" to quit' || true
    for _ in {1..30}; do
        pgrep -x "Browser Use" >/dev/null || exit 0
        sleep 0.1
    done
    pkill -x "Browser Use" || true

# Run Rust tests and both release app smoke checks.
[group('tests')]
test: _rust-tests verify verify-menu

# Run the extension's Node test suite.
[group('tests')]
test-extension:
    cd extension && npm test

# Exercise MCP in a disposable headless Zen or Firefox profile.
[group('tests')]
test-firefox:
    #!/usr/bin/env bash
    set -euo pipefail
    zen="/Applications/Zen Browser.app/Contents/MacOS/zen"
    if [[ -z "${FIREFOX_BIN:-}" && -x "$zen" ]]; then export FIREFOX_BIN="$zen"; fi
    cargo test --test mcp_test firefox_roundtrip -- --ignored --nocapture

# Validate shared routines, userscripts and extraction fixtures.
[group('tests')]
check-site-tools: _catalog
    cd extension && npm run check-hooks && node --test test/site-tools.test.mjs

# Create the universal standalone Zen installer.
[group('packaging')]
installer: build extension
    ./scripts/release.sh --installer

# Build and smoke-test the installer in a disposable home.
[group('packaging')]
test-installer: installer
    ./scripts/test-installer.sh

# Run release checks and package BrowserUse.zip.
[group('packaging')]
release:
    ./scripts/release.sh

# Check window activation behavior.
[group('maintenance')]
verify: build
    "{{ BIN }}" --dump-windows

# Inspect the assembled menu.
[group('maintenance')]
verify-menu: build
    "{{ BIN }}" --dump-status-menu

# Render the menu header, settings and dashboard in macos/docs/.
[group('maintenance')]
snapshot: build
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p macos/docs
    for screen in status-header settings-general settings-connection settings-about dashboard; do
        "{{ BIN }}" "--render-${screen%-general}" "$PWD/macos/docs/$screen.png"
    done

# Regenerate the macOS app icon.
[group('maintenance')]
icons:
    ./macos/Scripts/render-app-icon.sh

# Remove app and extension builds while keeping the Rust cache.
[group('maintenance')]
clean:
    swift package --package-path macos clean
    rm -rf build macos/.build

_debug-cli:
    cargo build

_debug: _debug-cli
    CONFIG=debug ./macos/Scripts/build-app.sh

_link path:
    mkdir -p "$HOME/.local/bin"
    ln -sfn "{{ absolute_path(path) }}" "$HOME/.local/bin/browser-use"

_fmt:
    cargo fmt --check

_rust-tests:
    cargo test

_lint:
    cd extension && npm run lint

_catalog:
    #!/usr/bin/env bash
    set -euo pipefail
    sandbox="$(mktemp -d)"
    trap 'rmdir "$sandbox"' EXIT
    ORANGE_SITE_TOOLS_DIR="$sandbox" cargo run --quiet --locked -- site-tool check
