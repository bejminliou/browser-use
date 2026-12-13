# Site routines

Use `browser_site_tool` to replay a verified workflow on a matching page. The tools appear below the snapshot or navigation result, even when the snapshot tree was clipped. An optional parameter has a `?` after its name.

## Choose a workflow

- **In any harness** call `browser_site_tool` with `{"action":"guide"}`.
  Use `validate` on an inline tool, then `test` with a tabId and args.
  Test runs real actions once and leaves no saved definition. Save only if useful.
- **From a file** use the CLI below. A draft can be a single definition,
  an inspect result or a catalog containing one tool.
- **For a shared contribution** follow the [investigation playbook](site-tools/AUTHORING.md).
  The Rust build embeds `site-tools/<hostname>/*.json`. Rebuilding and distributing
  the app delivers these routines to every user. Reconnect existing MCP sessions.
- **Before page scripts run** use [reviewed document-start hooks](extension/SITE_HOOKS.md).
  These ship in the XPI. Saving a routine cannot install a background script.

The shared catalog includes `youtube_search_results`, `youtube_watch_summary`
and `github_repo_readme`. Use `catalog` for the inventory and diagnostics,
`check` for strict validation and `inspect` with a name for the source and full
definition. Personal files live on disk outside browser storage. A personal
definition overrides a bundled name until you delete the personal copy.
Bundled entries are immutable at runtime.

## Save a routine

Pass this object as the arguments to `browser_site_tool`. The example uses a fictional help center. Replace the origin and selectors with ones you have checked in a snapshot.

```json
{
  "action": "save",
  "file": "help.json",
  "tool": {
    "name": "search_help",
    "match": ["https://help.example.com/*"],
    "description": "Search the help center and return the results.",
    "params": {
      "query": {"type": "string", "required": true, "description": "Words to search for"},
      "timeout": {"type": "integer", "default": 10000}
    },
    "steps": [
      {"action": "locate", "by": "role", "role": "searchbox", "query": "Search", "saveAs": "box"},
      {"action": "fill", "target": "{{box}}", "value": "{{query}}", "pressEnter": true},
      {"action": "wait", "selector": "#results", "timeoutMs": "{{timeout}}"}
    ],
    "output": {"action": "read", "selector": "#results"}
  }
}
```

Only save routines from trusted sources. A routine can change a website or execute JavaScript. Pages cannot install definitions through discovery. Review the full routine before using an unfamiliar local file.

## List, run and delete

Each line below is one call to `browser_site_tool`.

```jsonl
{"action":"list","url":"https://help.example.com/"}
{"action":"list","tabId":42}
{"action":"run","name":"search_help","tabId":42,"args":{"query":"update email address"}}
{"action":"delete","name":"search_help"}
```

Omit `tabId` to use the extension's bound or active tab. The runner pins that tab ID and checks its current URL before every step. It requires an exact HTTP(S) origin including the effective port. A `*` matches zero or more characters in the path, query or fragment. Include all expected routes in `match` when a workflow navigates. Listing with an explicit URL works offline and never opens the URL.

If a step fails, the error includes its index, action, target and URL. Check the current page before retrying because earlier actions may have taken effect. To repair a stale selector, verify it against a fresh snapshot and save the complete definition under the same name.

## Step reference

- Use a stable CSS selector in `target` or `selector`. Literal element refs expire and are rejected on save. Use `locate` with `by`, `query` and optionally `role` and `exact` to capture a fresh ref. The supported strategies are `role`, `text`, `label`, `placeholder`, `alt`, `title` and `testid`.
- Interaction steps include `click`, `fill`, `type`, `press`, `select`, `check`, `uncheck`, `hover`, `focus` and `scroll`. Use `value` for fill, type and select, `key` for press and `scrollY` for vertical scrolling. Fill and type accept `pressEnter`. Type accepts `delayMs`.
- Use `wait` with a selector or text and an optional `state` of `visible`, `hidden`, `attached` or `detached`. Steps accept `timeoutMs` up to 120000. Mark an expendable step `optional: true` to continue after an action error.
- An `output` step runs last. Without one, the runner returns the last successful result. Use `read` for page Markdown, `read` with a selector for visible text, `text` for plain text, or `snapshot` for the accessibility tree. An `evaluate` step takes one literal `expression` or `code` field. JavaScript interpolation is disabled.
- Parameter types are `string`, `boolean`, `number` and `integer`. A field containing only `{{name}}` keeps its JSON type. Embedded placeholders produce text. Use `saveAs` to reuse a result in subsequent steps. A locator saves its ref. Interpolation runs once, so braces in supplied text stay literal.

## Files and CLI

The server reads `~/.browser-use/site-tools/*.json` on demand. Set `BROWSER_USE_SITE_TOOLS_DIR` to change the directory. Each file contains `{"tools":[... ]}` with one or more definitions. Names must be unique within each catalog layer. A new tool defaults to `<name>.json`. Updates replace its entry atomically in the original file. Deleting the final entry removes the file.

The CLI accepts a single definition as JSON, such as the value of `tool` in the example.

```sh
browser-use site-tool validate @search-help-definition.json
browser-use site-tool test @search-help-definition.json '{"query":"update email address"}' --tab 42
browser-use site-tool save @search-help-definition.json help.json
browser-use site-tool list https://help.example.com/
browser-use site-tool run search_help '{"query":"update email address"}' --tab 42
browser-use site-tool delete search_help
```
