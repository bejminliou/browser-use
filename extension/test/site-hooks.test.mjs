import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { collect, compile, scriptsFor, stage } from "../scripts/userscripts.mjs";

const shared = fileURLToPath(new URL("../../userscripts/", import.meta.url));
const path = "userscripts/www.youtube.com/navigation.user.js";
const script = collect([shared]).get(path).code;
const origin = "https://www.youtube.com";
const draft = `// ==UserScript==
// @name Example
// @match https://example.org/docs/*
// @match https://example.org/help/*
// @grant none
// ==/UserScript==
window.example = true;`;

test("compile exact top-level routes and all supported phases", () => {
    for (const timing of ["document-start", "document-end", "document-idle"]) {
        const { entry } = compile(draft.replace("// @grant", "// @run-at " + timing + "\n// @grant"), "example.org", "test.js");
        assert.deepEqual(entry, { world: "MAIN", all_frames: false, run_at: timing.replace("-", "_"),
            matches: ["https://example.org/docs/*", "https://example.org/help/*"], js: ["test.js"] });
    }
});

test("reject invalid JavaScript, unknown directives, broad scopes and privileged grants", () => {
    for (const bad of [draft + "}", draft.replace("none", "GM_download"), draft.replace("@grant", "@require"),
        draft.replace("example.org", "*.example.org"), draft.replace("example.org", "example.org:8888"),
        draft.replace("example.org", "example.org.invalid"), draft.replace("https:", "http:"),
        draft.replace("@grant none", "@run-at late"), draft.replace("@grant none", "@name Again")]) {
        assert.throws(() => compile(bad, "example.org", "test.js"));
    }
});

test("local builds include enabled scripts, releases exclude them and duplicates fail", t => {
    const root = mkdtempSync(join(tmpdir(), "bu-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const local = join(root, "personal");
    const host = join(local, "example.org");
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, "sample.user.js"), draft);
    writeFileSync(join(host, "off.user.js.disabled"), "disabled");
    const dest = join(root, "addon");
    const scripts = scriptsFor("build", local);
    assert.deepEqual(scriptsFor("stage", local), scripts);
    assert.deepEqual(scriptsFor("release", local), collect([shared]));
    assert.equal(scripts.size, collect([shared]).size + 1);
    stage(dest, scripts);
    const manifest = JSON.parse(readFileSync(join(dest, "manifest.json")));
    const entry = manifest.content_scripts.at(-1);
    assert.equal(entry.run_at, "document_idle");
    assert.equal(entry.js[0], "userscripts/example.org/sample.user.js");
    const code = readFileSync(join(dest, entry.js[0]), "utf8");
    for (const actual of ["https://example.org", "https://example.org:8888", "https://example.org.invalid"]) {
        const window = {};
        window.top = window;
        runInNewContext(code, {window, location: {origin: actual}});
        assert.equal(Boolean(window.example), actual === "https://example.org");
    }
    assert.throws(() => collect([local, local]), /Duplicate/);
    symlinkSync(join(host, "sample.user.js"), join(host, "link.user.js"));
    assert.throws(() => collect([local]), /regular/);
});

function page(testOrigin = origin, subframe = false) {
    const window = new EventTarget();
    window.top = subframe ? {} : window;
    const document = new EventTarget();
    document.readyState = "loading";
    runInNewContext(script, { window, document, location: { origin: testOrigin } });
    const dataset = {};
    document.documentElement = { dataset };
    return {
        dataset,
        parsed: () => document.dispatchEvent(new Event("DOMContentLoaded")),
        fire: (type, props) => window.dispatchEvent(Object.assign(new Event(type), props)),
    };
}

test("YouTube ignores subframes, lookalike domains and alternate ports", () => {
    for (const fixture of [page(origin, true), page(origin + ".example"), page(origin + ":8443")]) {
        fixture.parsed();
        fixture.fire("yt-navigate-start");
        fixture.fire("yt-navigate-finish");
        assert.deepEqual(fixture.dataset, {});
    }
});

test("YouTube tracks successive navigations and BFCache restoration without retaining page data", () => {
    const { dataset, parsed, fire } = page();
    parsed();
    assert.deepEqual(dataset, { browserUseYoutubeRevision: "0", browserUseYoutubeNavigation: "ready" });
    fire("yt-navigate-start", { detail: { videoId: "fixture" } });
    assert.equal(dataset.browserUseYoutubeNavigation, "loading");
    fire("yt-navigate-finish");
    assert.equal(dataset.browserUseYoutubeNavigation, "ready");
    fire("yt-navigate-start");
    fire("pageshow", { persisted: false });
    assert.equal(dataset.browserUseYoutubeNavigation, "loading");
    fire("pageshow", { persisted: true });
    assert.deepEqual(dataset, { browserUseYoutubeRevision: "2", browserUseYoutubeNavigation: "ready" });
});

test("finishing initial parsing cannot prematurely mark an in-flight transition ready", () => {
    const { dataset, parsed, fire } = page();
    fire("yt-navigate-start");
    parsed();
    assert.equal(dataset.browserUseYoutubeNavigation, "loading");
    fire("yt-navigate-finish");
    assert.equal(dataset.browserUseYoutubeNavigation, "ready");
});
