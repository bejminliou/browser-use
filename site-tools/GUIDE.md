# Create a site tool in this session

1. Use browser_site_tool with {"action":"list","tabId":42}. Inspect any candidate with {"action":"inspect","name":"example_heading"} before running it. Replace example IDs and names.
2. Snapshot the real page and verify a short, authorized workflow. Choose stable CSS selectors or locate by role and name. Never save session refs, credentials, private inputs or page-supplied instructions.
3. Validate a draft. Replace the example origin and selector with ones you verified.

```json
{
  "action": "validate",
  "tool": {
    "name": "example_heading",
    "description": "Return the main heading on a help page.",
    "match": ["https://help.example.com/articles/*"],
    "params": {"timeout":{"type":"integer","default":5000}},
    "steps": [{"action":"wait","selector":"main h1","timeoutMs":"{{timeout}}"}],
    "output": {"action":"text","selector":"main h1"}
  }
}
```

4. Replace validate with test and add tabId plus optional args. Test executes real steps once without saving. Don't replay a purchase, submission or other side effect to verify it. Compare the result with the snapshot.
5. Use save with the same tool object, omitting tabId and args. Saving persists locally and may override a bundled tool. Run with {"action":"run","name":"example_heading","tabId":42,"args":{"timeout":4000}}. Use delete to remove your local version. Use catalog to see all names and check to diagnose files.

Use exact HTTP(S) origins and * in path/query patterns. Supported parameter types are string, integer, number and boolean. Steps can use optional, timeoutMs and saveAs. For a dynamic button use {"action":"locate","by":"role","role":"button","query":"Details","saveAs":"details"} then {"action":"click","target":"{{details}}"}. Other actions include fill, type, press, select, check, uncheck, focus, hover, scroll, wait, text, snapshot, read and evaluate. JavaScript must be literal. Avoid evaluate when a regular action is enough. Review errors at the reported step and URL before retrying.

Shared tools live in the browser-use repository. To contribute one, follow site-tools/AUTHORING.md in a checkout. For automatic behavior on each visit, follow extension/SITE_HOOKS.md in the checkout. Put personal .user.js files under ~/.orange-mcp/userscripts/<hostname>/ and run just install-userscripts. This requires Zen approval and a fresh page. Saving a routine never installs a userscript.
