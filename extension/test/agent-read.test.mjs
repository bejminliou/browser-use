import assert from "node:assert/strict";
import { test } from "node:test";

import {
    filterLlmsIndex,
    filterMatcher,
    filterPageSections,
} from "../src/agent/background/read.js";

const PRODUCT_PAGE = [
    "Home | Deals | Cart",
    "",
    "Fluff & Tuff Duck",
    "$12.99 In stock",
    "",
    "KONG Classic",
    "$9.99 In stock",
    "",
    "Random thing",
    "no match here",
].join("\n");

test("an unwrapped alternation filter is compiled as a case-insensitive regex", () => {
    const out = filterPageSections(PRODUCT_PAGE, "Fluff & Tuff|KONG");

    assert.match(out, /Fluff & Tuff Duck/);
    assert.match(out, /KONG Classic/);
    assert.doesNotMatch(out, /Random thing/);
    assert.doesNotMatch(out, /Home \| Deals/);
});

test("the exact reported filter matches the product blocks", () => {
    const out = filterPageSections(
        PRODUCT_PAGE,
        "Fluff & Tuff|KONG|Outward Hound|GoDog|Tuffy|durable plush|large",
    );

    assert.match(out, /Fluff & Tuff Duck/);
    assert.match(out, /KONG Classic/);
});

test("plain text with regex metacharacters still behaves literally", () => {
    for (const filter of ["C++", "Node.js", "why?", "price (USD)", "array[0]", "a.b"]) {
        const matches = filterMatcher(filter);
        assert.equal(matches(filter), true, filter);
        assert.equal(matches("unrelated text"), false, filter);
    }
});

test("a leading or trailing pipe does not turn the filter into match-everything", () => {
    const out = filterPageSections(PRODUCT_PAGE, "KONG|");
    assert.match(out, /KONG Classic/);
    assert.doesNotMatch(out, /Random thing/);
});

test("a filter miss explains itself instead of returning an empty document", () => {
    const out = filterPageSections(PRODUCT_PAGE, "nonexistent-product");

    assert.ok(out.trim().length > 0);
    assert.match(out, /matched no heading, block, or line/);
    assert.match(out, /nonexistent-product/);
});

test("an empty page still reports empty", () => {
    assert.equal(filterPageSections("", "anything"), "");
    assert.equal(filterPageSections("   \n\n  ", "anything"), "");
});

test("a matching heading keeps its whole section", () => {
    const doc = "# Alpha\n\nalpha body\n\n# Beta\n\nbeta body\n";
    const out = filterPageSections(doc, "Beta");

    assert.equal(out, "# Beta\n\nbeta body");
});

test("a very large matching block is filtered by row, not returned whole", () => {
    const rows = Array.from(
        { length: 400 },
        (_, i) => `| Item ${i} with a longer description | $${i}.99 |`,
    );
    const table = "| Name | Price |\n| --- | --- |\n" + rows.join("\n");
    const out = filterPageSections(table, "Item 42 with");

    assert.ok(out.length < 1000, `expected a focused result, got ${out.length} chars`);
    assert.match(out, /Item 42 with/);
    assert.ok(out.split("\n").length <= 5, "only the matching row and immediate context are kept");
});

test("global/sticky regex flags do not make repeated tests alternate", () => {
    const matches = filterMatcher("/foo/g");
    assert.deepEqual([matches("foo"), matches("foo"), matches("foo")], [true, true, true]);
});

test("no filter leaves the document untouched", () => {
    assert.equal(filterPageSections(PRODUCT_PAGE, null), PRODUCT_PAGE);
    assert.equal(filterPageSections(PRODUCT_PAGE, ""), PRODUCT_PAGE);
});

test("llms.txt index filtering keeps headings and matching lines", () => {
    const index = [
        "# Docs",
        "- [Fluff & Tuff](https://example.test/fluff)",
        "- [Other](https://example.test/other)",
    ].join("\n");
    const out = filterLlmsIndex(index, "Fluff|KONG");

    assert.match(out, /^# Docs/);
    assert.match(out, /Fluff & Tuff/);
    assert.doesNotMatch(out, /Other/);
});
