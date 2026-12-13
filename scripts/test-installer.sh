#!/bin/bash
# Exercise the shipped payload in a throwaway home without opening a browser.
set -euo pipefail
cd "$(dirname "$0")/.."
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/home with spaces"
mkdir -p "$HOME"
export CFFIXED_USER_HOME="$HOME"
source scripts/install-local.sh
find_zen() { printf '%s\n' "$sandbox/Zen Browser.app"; }
self="$PWD/build/Install Browser Use.command"
[[ -x "$self" ]] || fail 'Run just installer first'
profile="$root/Profiles/test user"
mkdir -p "$profile"
printf '[Profile0]\nPath=Profiles/old\nDefault=1\n[InstallABC]\nDefault=Profiles/test user\n' > "$root/profiles.ini"
[[ "$(find_profile)" == "$profile" ]]
echo 'user_pref("dom.min_background_timeout_value", 500);' > "$profile/prefs.js"
echo 'user_pref("keep.me", true);' > "$profile/user.js"
cp "$profile/user.js" "$sandbox/original"
"$self" --prompt > "$sandbox/prompt"
grep -q 'BROWSER_USE_PORT' "$sandbox/prompt"
( main --check ) > "$sandbox/check"
( main <<< n ) > "$sandbox/declined"
cmp "$profile/user.js" "$sandbox/original"
[[ ! -e "$app" && ! -e "$managed" ]]

# Fake only the app launch, profile lock and response of a connected hub.
# The actual bundled CLI generates the pairing secret.
pgrep() { return 1; }
lsof() { [[ -e "$sandbox/launched" ]]; }
pbcopy() { cat > "$sandbox/clipboard"; }
open() {
    case "$1" in
        -g) printf '%s\n' "$2" > "$sandbox/opened-app";;
        -na) touch "$sandbox/launched";;
        -a)
            [[ "$3" == "$state/browser-use.xpi" ]]
            unzip -tq "$3" >/dev/null
            [[ "$(stat -f %Lp "$managed")" == 600 ]]
            [[ "$(plutil -extract data.pairing.secret raw "$managed")" == "$(cat "$HOME/.browser-use/secret")" ]]
            if extension_ready; then fail "An outdated XPI passed verification."; fi
            mkdir -p "$profile/extensions"
            cp "$3" "$profile/extensions/browser-use@local.xpi"
            touch "$sandbox/approved";;
        *) exit 1;;
    esac
}
hub_status() { echo 'Extension: connected (browser-use 3.0.0)'; }
run_fixture() ( main "$@" <<< y )
run_fixture > "$sandbox/install"
[[ -e "$sandbox/approved" && ! -e "$managed" ]]
grep -q 'Browser Use connected' "$sandbox/install"
grep -q 'BROWSER_USE_PORT' "$sandbox/clipboard"
grep -q 'browser_site_tool' "$sandbox/clipboard"
grep -Fq "$cli" "$sandbox/clipboard"
if grep -qFf "$HOME/.browser-use/secret" "$sandbox/install" "$sandbox/clipboard"; then exit 1; fi
grep -q 'xpinstall.signatures.required", false' "$profile/user.js"
cp "$profile/user.js" "$sandbox/after"
rm "$sandbox/launched"
run_fixture > "$sandbox/repeat"
cmp "$profile/user.js" "$sandbox/after"
preferences > "$profile/prefs.js"
echo 'user_pref("later", 5);' >> "$profile/prefs.js"
rm "$sandbox/launched"
run_fixture --restore > "$sandbox/restore"
cmp "$profile/user.js" "$sandbox/original"
grep -q '"later", 5' "$profile/prefs.js"
grep -q 'timeout_value", 500' "$profile/prefs.js"
[[ "$(wc -l < "$profile/prefs.js")" -eq 2 ]]
rm "$sandbox/launched"
echo "$begin" >> "$profile/user.js"
cp "$profile/user.js" "$sandbox/malformed"
if run_fixture > "$sandbox/error" 2>&1; then fail "Accepted a malformed block."; fi
cmp "$profile/user.js" "$sandbox/malformed"
[[ ! -e "$managed" ]]
# Exercise the source checkout path with real signed artifacts and fake app locations.
cp "$sandbox/original" "$profile/user.js"
system="$sandbox/Applications"
mkdir -p "$system" "$sandbox/build"
ditto "build/Browser Use.app" "$sandbox/build/Browser Use.app"
if [[ -f build/browser-use.xpi ]]; then
    cp build/browser-use.xpi "$sandbox/build/"
else
    cp "$state/browser-use.xpi" "$sandbox/build/"
fi
cp "$sandbox/build/browser-use.xpi" "$profile/extensions/browser-use@local.xpi"
cp "$HOME/.browser-use/secret" "$sandbox/secret"
run_local() ( cd "$sandbox"; install_local "$system" </dev/null )
rm "$sandbox/approved"
run_local > "$sandbox/user-update"
[[ "$(cat "$sandbox/opened-app")" == "$app" && ! -e "$sandbox/approved" ]]
[[ "$(readlink "$HOME/.local/bin/browser-use")" == "$cli" ]]
cmp "$sandbox/secret" "$HOME/.browser-use/secret"
cmp "$sandbox/after" "$profile/user.js"

# Replace an old system install while a development app owns the hub.
mv "$app" "$system/"
touch "$system/Browser Use.app/old-version" "$sandbox/running"
echo stale > "$profile/extensions/browser-use@local.xpi"
rm "$sandbox/launched"
pgrep() { [[ "$*" == *"Browser Use" && -e "$sandbox/running" ]]; }
osascript() { [[ "$2" == *"com.browser-use.menubar"* ]]; rm "$sandbox/running"; }
run_local > "$sandbox/system-update"
[[ ! -e "$sandbox/running" && -e "$sandbox/approved" && ! -e "$managed" ]]
[[ "$(cat "$sandbox/opened-app")" == "$system/Browser Use.app" ]]
[[ "$(readlink "$HOME/.local/bin/browser-use")" == "$system/Browser Use.app/Contents/MacOS/browser-use" ]]
[[ ! -e "$system/Browser Use.app/old-version" ]]
find "$state" -name old-version | grep -q .
cmp "$sandbox/secret" "$HOME/.browser-use/secret"
cmp "$sandbox/after" "$profile/user.js"
cmp "$sandbox/build/browser-use.xpi" "$profile/extensions/browser-use@local.xpi"
grep -q 'Browser Use connected' "$sandbox/system-update"
echo 'Installer smoke test passed'
