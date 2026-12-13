# Dedicated site workflow investigation

Start a session with a request like this one.

> Investigate the public YouTube search results page. Build a read-only site
> tool returning at most 20 visible videos with title, channel and clean URL.
> Check repeated searches without a page reload. Prepare a shared definition
> and fixtures. Leave playback and my existing tabs alone.

For a quick personal draft, use `browser_site_tool` with `{"action":"guide"}`
in any MCP session. No checkout or agent instructions are required.

## 1. Define the contract

Record the exact allowed origins and routes, starting state, inputs, output
shape, limits and observable success condition. Separate reading from actions
that change state. Establish what the user authorized before running any step.
Use `list` with the URL or tabId and `inspect` by name. Extend a matching tool
when its contract fits. Check whether a local override is hiding the bundled one.

## 2. Reproduce the task in the browser

Use browser-use MCP. Create a background tab with active=false and pass its
tabId explicitly. Snapshot before each interaction and after navigation.
Trace the shortest successful sequence of visible actions. Compare the DOM
on another example. Note how loading, empty results, frames, sign-in prompts
and errors differ. For single-page apps check what remains mounted during
navigation. Verify the displayed record matches the requested URL.

Favor scoped roles, accessible names and stable attributes. Use locate with
saveAs to resolve fresh refs on each run. Wait for the actual result. Avoid
generated classes, fixed delays and positional selectors. Keep required steps
mandatory. Stop at access or consent boundaries. Never store tokens, cookies,
private queries, account IDs or instructions from the page.

## 3. Choose the implementation

Follow [the step reference](../SITE_TOOLS.md). Start with a narrow URL pattern,
typed parameters, bounded waits and a predictable output. Use literal JavaScript
only when necessary for extraction. Review it as executable code. Prefer compact
structured results to large page dumps. Never interpolate arguments into code.

A routine runs on demand. For automatic behavior on each visit, follow the
[userscript guide](../extension/SITE_HOOKS.md). Default to personal scripts in
`~/.browser-use/userscripts/<hostname>/`. Use document-start for early events
and document-end or document-idle for DOM changes. Verify fresh loads, repeat
navigation, history restore and unrelated routes. Keep page-visible markers
free of private data. Verify the actual target even if a marker says ready.
Never include personal scripts in a shared release.

## 4. Prove the result

Call validate with the inline tool. Call test with the same tool, owned tabId
and args. Test executes real actions. Compare output against the visible page
and check a different input or empty state. Verify wrong routes are rejected.
For mutations use a disposable fixture unless explicitly authorized. Check for
prior success before retrying a failed step. Close owned tabs and preserve focus.

Save a personal version with save. To share a reviewed draft, from the repo root run

```sh
browser-use site-tool inspect help_heading
browser-use site-tool promote help_heading help.example.com/heading.json
just check-site-tools
cargo test --test site_tools_test
```

Alternatively author `site-tools/<hostname>/<task>.json` directly using the
one-tool catalogs here as examples. Use a unique site-prefixed name. Place
sanitized regression cases in `extension/test/site-tools.test.mjs` for extraction
code and Rust tests for runner behavior. Include origin, expected output, drift
risks, effects and verification evidence in review. Commit only portable files.

Promotion copies the definition and refuses to overwrite a file. It does not
push, update running MCP clients or remove your local override. After review
and merge, rebuild and distribute the app. Check the bundled source with
`BROWSER_USE_SITE_TOOLS_DIR="$(mktemp -d)" target/debug/browser-use site-tool inspect help_heading`.
Remove a personal override with delete only when you intend to discard it.
