#!/bin/bash
# just install builds native artifacts, including the user's local scripts.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/install-zen.sh

install_local() {
    local system_app="$1/Browser Use.app"
    local_build="$PWD/build"
    # Preserve an existing installation path so configured MCP clients keep working.
    if [[ -e "$system_app" || -L "$system_app" || ( ! -e "$app" && -w "$1" ) ]]; then
        app="$system_app"
    fi
    cli="$app/Contents/MacOS/browser-use"
    main
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    install_local /Applications
fi
