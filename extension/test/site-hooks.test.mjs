import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { inventory, checkRegistrations } from "../scripts/check-site-hooks.mjs";

const manifest = JSON.parse(readFileSync(new URL("../src/manifest.json", import.meta.url), "utf8"));
const path = "site-hooks/www.youtube.com/navigation.js";
const script = readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
const origin = "https://www.youtube.com";

test("manifest registers every packaged hook exactly once on its own origin", () => {
    checkRegistrations(manifest, inventory());
    const entry = manifest.content_scripts.find(e => e.js.includes(path));
    const check = (...entries) => checkRegistrations({ content_scripts: entries }, new Set([path]));
    assert.throws(() => check(), /Unregistered/);
    assert.throws(() => check(entry, entry), /Duplicate/);
    for (const change of [
        { matches: ["<all_urls>"] },
        { matches: ["https://*.youtube.com/*"] },
        { matches: [origin + "/*", origin + ".example/*"] },
        { matches: ["http://www.youtube.com/*"] },
        { matches: [] },
        { js: ["./" + path] },
        { all_frames: true },
        { match_about_blank: true },
        { match_origin_as_fallback: true },
        { world: "ISOLATED" },
        { run_at: "document_end" },
    ]) {
        assert.throws(() => check({ ...entry, ...change }), /Hook|hook|top-level/);
    }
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
