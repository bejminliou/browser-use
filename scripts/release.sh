#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-}" != --installer ]]; then
    just test
    just test-extension
fi

# Combine the native app from just build with the other Mac architecture.
case "$(uname -m)" in
    arm64) other=x86_64 ;;
    x86_64) other=arm64 ;;
    *) echo "Unsupported Mac build host" >&2; exit 1 ;;
esac
target="$other-apple-darwin"
stage=$(mktemp -d build/installer.XXXXXX)
trap 'rm -rf "$stage"' EXIT
BROWSER_USE_SITE_TOOLS_DIR="$stage/empty" target/release/browser-use site-tool check
mkdir "$stage/files"
app="$stage/files/Browser Use.app"
ditto "build/Browser Use.app" "$app"
node extension/scripts/userscripts.mjs release "$stage/files"
cargo +stable build --locked --release --target "$target"
export BROWSER_USE_CARGO_PROFILE="$target/release"
swift build --package-path macos --arch "$other" -c release
swift_bin=$(swift build --package-path macos --arch "$other" -c release --show-bin-path)
for binary in "Browser Use" browser-use; do
    foreign="$swift_bin/App"
    if [[ "$binary" == browser-use ]]; then foreign="target/$target/release/browser-use"; fi
    lipo -create "build/Browser Use.app/Contents/MacOS/$binary" "$foreign" -output "$app/Contents/MacOS/$binary"
    lipo "$app/Contents/MacOS/$binary" -verify_arch arm64
    lipo "$app/Contents/MacOS/$binary" -verify_arch x86_64
done
codesign --force --sign - --timestamp=none "$app/Contents/MacOS/browser-use"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --norsrc "$stage/files" "$stage/bundle.zip"
out='Install Browser Use.command'
{
    cat scripts/install-zen.sh
    printf '# PAYLOAD %s\n' "$(shasum -a 256 "$stage/bundle.zip" | awk '{print $1}')"
    base64 -b 76 -i "$stage/bundle.zip"
} > "$stage/$out"
chmod +x "$stage/$out"
# Both release entry points produce the downloadable assets.
(cd "$stage" && zip -q BrowserUse.zip "$out")
ditto -c -k --norsrc --keepParent "$app" "$stage/BrowserUse-app.zip"
mv "$stage/BrowserUse.zip" "$stage/BrowserUse-app.zip" .
mv "$stage/$out" "build/$out"
echo "Built build/$out, BrowserUse.zip and BrowserUse-app.zip"
