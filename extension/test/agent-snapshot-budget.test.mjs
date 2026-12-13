import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

// harness.js is a classic (non-module) MAIN-world script, so it cannot be
// imported.  Its snapshot-budget helpers are pure and self-contained, so pull
// them out of the source and exercise the real code rather than a copy.
const source = fs.readFileSync(
    new URL("../src/agent/page/harness.js", import.meta.url),
    "utf8",
);
const start = source.indexOf("const COLLAPSIBLE_LANDMARKS");
const end = source.indexOf("function takeSnapshot");

assert.ok(
    start > 0 && end > start,
    "snapshot-budget helpers moved in harness.js; update this test's extraction anchors",
);

const { collapseLandmarks, treeCost } = new Function(
    "truncate",
    `${source.slice(start, end)}\nreturn { collapseLandmarks, treeCost };`,
)((value, max) => String(value).slice(0, max));

function page() {
    const entries = [
        { depth: 0, landmark: "banner", role: "link", text: '- banner "Store"' },
    ];

    // The banner's product-independent top bar, written before main content.
    for (let i = 0; i < 30; i += 1) {
        entries.push({ depth: 1, landmark: "banner", role: "link", text: `- link "Top ${i}"` });
    }

    entries.push({ depth: 0, landmark: null, role: "main", text: "- main" });
    for (let i = 0; i < 20; i += 1) {
        entries.push({ depth: 1, landmark: null, role: "heading", text: `- heading "Product ${i}"` });
    }

    entries.push({ depth: 0, landmark: "navigation", role: "navigation", text: '- navigation "Departments"' });
    for (let i = 0; i < 60; i += 1) {
        entries.push({ depth: 1, landmark: "navigation", role: "link", text: `- link "Department ${i}"` });
    }

    entries.push({ depth: 0, landmark: "contentinfo", role: "contentinfo", text: "- contentinfo" });
    for (let i = 0; i < 30; i += 1) {
        entries.push({ depth: 1, landmark: "contentinfo", role: "link", text: `- link "Footer ${i}"` });
    }

    return entries;
}

test("a snapshot under budget is left untouched", () => {
    const entries = page();
    const result = collapseLandmarks(entries, 1_000_000);

    assert.equal(result.collapsed, 0);
    assert.equal(result.entries, entries);
});

test("over budget, landmark runs shrink but main content survives", () => {
    const entries = page();
    const result = collapseLandmarks(entries, 1_700);

    assert.ok(result.collapsed > 0);
    assert.ok(treeCost(result.entries) <= 1_700);
    // Each landmark keeps its own header line plus the first 11 children.
    assert.equal(result.entries.filter(entry => entry.text.includes("Top ")).length, 11);
    assert.equal(result.entries.filter(entry => entry.text.includes("Department ")).length, 11);
    assert.equal(result.entries.filter(entry => entry.text.includes("Footer ")).length, 11);
    assert.equal(result.entries.filter(entry => entry.text.includes("Product ")).length, 20);
    assert.ok(result.entries.some(entry => entry.text === '- banner "Store"'));
    assert.ok(result.entries.some(entry => entry.text === '- navigation "Departments"'));
    assert.ok(result.entries.some(entry => entry.text === "- main"));

    const notes = result.entries.filter(entry => entry.role === "note").map(entry => entry.text);
    assert.ok(notes.some(note => note.includes('selector="nav"')));
    assert.ok(notes.some(note => note.includes('selector="header"')));
    assert.ok(notes.some(note => note.includes('selector="footer"')));
});

test("without landmarks there is nothing to collapse", () => {
    const entries = [
        { depth: 0, landmark: null, role: "heading", text: '- heading "Only content"' },
        { depth: 1, landmark: null, role: "paragraph", text: "- paragraph \"body text\"" },
    ];

    const result = collapseLandmarks(entries, 10);
    assert.equal(result.collapsed, 0);
    assert.deepEqual(result.entries, entries);
});
