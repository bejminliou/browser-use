#!/bin/bash
# Exercise the shipped payload in a throwaway home without opening a browser.
set -euo pipefail
cd "$(dirname "$0")/.."
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/home with spaces"
mkdir -p "$HOME"
export CFFIXED_USER_HOME="$HOME"
source scripts/install-zen.sh
self="$PWD/build/Install Browser Use.command"
[[ -x "$self" ]] || fail 'Run just installer first'
profile="$root/Profiles/test user"
mkdir -p "$profile"
printf '[Profile0]\nPath=Profiles/old\nDefault=1\n[InstallABC]\nDefault=Profiles/test user\n' > "$root/profiles.ini"
[[ "$(find_profile)" == "$profile" ]]
echo 'user_pref("dom.min_background_timeout_value", 500);' > "$profile/prefs.js"
echo 'user_pref("keep.me", true);' > "$profile/user.js"
cp "$profile/user.js" "$sandbox/original"
"$self" --check > "$sandbox/check"
echo n | "$self" > "$sandbox/declined"
cmp "$profile/user.js" "$sandbox/original"
[[ ! -e "$app" && ! -e "$managed" ]]

# Fake only the app launch, profile lock and response of a connected hub.
# The actual bundled CLI generates the pairing secret.
pgrep() { return 1; }
lsof() { [[ -e "$sandbox/launched" ]]; }
pbcopy() { cat > "$sandbox/clipboard"; }
open() {
    case "$1" in
        -g) return 0;;
        -na) touch "$sandbox/launched";;
        -a)
            [[ "$3" == "$state/browser-use.xpi" ]]
            unzip -tq "$3" >/dev/null
            [[ "$(stat -f %Lp "$managed")" == 600 ]]
            [[ "$(plutil -extract data.pairing.secret raw "$managed")" == "$(cat "$HOME/.browser-use/secret")" ]]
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
echo 'Installer smoke test passed'
