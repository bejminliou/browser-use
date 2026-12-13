import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

// network.js is an ES module, but these two helpers are pure and self
// contained, so extract them rather than exporting internals just for tests.
const source = fs.readFileSync(
    new URL("../src/agent/background/network.js", import.meta.url),
    "utf8",
);

function extract(startAnchor, endAnchor) {
    const start = source.indexOf(startAnchor);
    const end = source.indexOf(endAnchor, start);
    assert.ok(
        start > 0 && end > start,
        `network helper moved; update extraction anchors (${startAnchor})`,
    );
    return source.slice(start, end);
}

const bodyHelpers = extract("const MAX_BODY_PREVIEW", "function recordRequest");
const { extractRequestBody } = new Function(
    `${bodyHelpers}\nreturn { extractRequestBody };`,
)();

test("a missing request body is reported as null", () => {
    assert.equal(extractRequestBody(undefined), null);
    assert.equal(extractRequestBody({}), null);
});

test("form data is passed through as a structured object", () => {
    const formData = { q: ["browser-use"], page: ["1"] };
    assert.deepEqual(extractRequestBody({ formData }), formData);
});

test("raw bytes are decoded as UTF-8 text", () => {
    const bytes = new TextEncoder().encode('{"prompt":"hello"}').buffer;

    assert.equal(extractRequestBody({ raw: [{ bytes }] }), '{"prompt":"hello"}');
});

test("a huge raw body is truncated with an ellipsis", () => {
    const text = "x".repeat(20_000);
    const bytes = new TextEncoder().encode(text).buffer;
    const preview = extractRequestBody({ raw: [{ bytes }] });

    assert.equal(preview.length, 16_385);
    assert.ok(preview.endsWith("…"));
});

const filterHelper = extract("function requestFilter", "// ── Public API");
const { requestFilter } = new Function(`${filterHelper}\nreturn { requestFilter };`)();

const urls = (...values) => values.map(url => ({ url }));

test("the global flag does not make repeated URL tests alternate", () => {
    const filter = requestFilter({ filter: "/browser-use/g" });
    const matches = urls("browser-use", "browser-use", "browser-use").filter(filter);

    assert.equal(matches.length, 3);
});

test("the sticky flag is stripped too", () => {
    const filter = requestFilter({ filter: "/browser-use/y" });

    assert.equal(filter({ url: "https://browser-use.test/" }), true);
    assert.equal(filter({ url: "https://browser-use.test/" }), true);
});

test("other regular-expression flags are preserved", () => {
    const filter = requestFilter({ filter: "/BROWSER-USE/i" });

    assert.equal(filter({ url: "https://browser-use.test/" }), true);
});

test("method and status filters still apply", () => {
    const filter = requestFilter({ filter: "browser-use", method: "post", status: 201 });

    assert.equal(filter({ url: "https://browser-use.test/", method: "POST", status: 201 }), true);
    assert.equal(filter({ url: "https://browser-use.test/", method: "GET", status: 201 }), false);
    assert.equal(filter({ url: "https://browser-use.test/", method: "POST", status: 500 }), false);
});
