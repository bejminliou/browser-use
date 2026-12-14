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

const redditOrigin = "https://www.reddit.com";
const redditScript = collect([shared]).get("userscripts/www.reddit.com/video-download.user.js").code;

function fakeNode(tag, attrs = {}) {
    const listeners = new Map();
    const children = [];
    const node = {
        tagName: tag.toUpperCase(),
        localName: tag.toLowerCase(),
        children,
        isConnected: true,
        style: {},
        dataset: {},
        disabled: false,
        className: "",
        title: "",
        _attrs: new Map(Object.entries(attrs)),
        parentNode: null,
        getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; },
        setAttribute(name, val) { this._attrs.set(name, String(val)); },
        hasAttribute(name) { return this._attrs.has(name); },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        dispatchEvent(event) {
            for (const fn of listeners.get(event.type) ?? []) fn(event);
        },
        appendChild(child) {
            child.parentNode = this;
            children.push(child);
            return child;
        },
        insertBefore(child, ref) {
            child.parentNode = this;
            const idx = children.indexOf(ref);
            if (idx >= 0) children.splice(idx, 0, child);
            else children.push(child);
            return child;
        },
        replaceChildren(...nodes) {
            children.length = 0;
            for (const n of nodes) this.appendChild(n);
        },
        remove() {
            if (!this.parentNode) return;
            const i = this.parentNode.children.indexOf(this);
            if (i >= 0) this.parentNode.children.splice(i, 1);
            this.parentNode = null;
        },
        click() {
            this.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
        },
        closest() { return null; },
        querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
        querySelectorAll(sel) {
            const parts = sel.split(",").map(s => s.trim());
            const matches = [];
            const walk = el => {
                for (const c of el.children) {
                    const hit = parts.some(p => {
                        if (p.startsWith("[") && p.endsWith("]")) {
                            const [k, v] = p.slice(1, -1).split("=");
                            return v ? c.getAttribute(k) === v.replace(/^"|"$/g, "") : c.hasAttribute(k);
                        }
                        if (p.startsWith(".")) return (c.className || "").split(/\s+/).includes(p.slice(1));
                        return c.localName === p;
                    });
                    if (hit) matches.push(c);
                    walk(c);
                }
            };
            walk(this);
            return matches;
        },
    };
    return node;
}

function redditEnv(testOrigin = redditOrigin, subframe = false) {
    const window = new EventTarget();
    window.top = subframe ? {} : window;
    const observers = [];
    class FakeObserver {
        constructor(cb) { this.cb = cb; observers.push(this); }
        observe() {}
    }
    const createdLinks = [];
    const fetched = [];
    const documentElement = fakeNode("html");
    const body = fakeNode("body");
    documentElement.appendChild(body);
    const document = Object.assign(new EventTarget(), {
        title: "Test Post - Reddit",
        documentElement,
        body,
        createElement: tag => {
            const el = fakeNode(tag);
            if (tag === "a") createdLinks.push(el);
            return el;
        },
        createElementNS: (_ns, tag) => fakeNode(tag),
        querySelectorAll: sel => documentElement.querySelectorAll(sel),
    });
    const fetch = async url => {
        fetched.push(url);
        return {
            ok: true,
            headers: new Map([["content-type", "video/mp4"]]),
            blob: async () => new Blob(["mp4data"], { type: "video/mp4" }),
        };
    };
    const URLShim = Object.assign(function (u, b) { return new URL(u, b); }, {
        createObjectURL: () => "blob:https://www.reddit.com/test-blob",
        revokeObjectURL: () => {},
    });
    runInNewContext(redditScript, {
        window,
        document,
        location: { origin: testOrigin },
        MutationObserver: FakeObserver,
        customElements: { whenDefined: () => Promise.resolve() },
        requestAnimationFrame: fn => fn(),
        URL: URLShim,
        Blob,
        fetch,
        setTimeout,
        console,
    });
    return { window, document, body, observers, createdLinks, fetched };
}

test("Reddit ignores subframes, lookalike domains, HTTP and alternate ports", () => {
    for (const [o, sub] of [[redditOrigin, true], [redditOrigin + ".example", false], [redditOrigin + ":8443", false], ["http://www.reddit.com", false]]) {
        const env = redditEnv(o, sub);
        assert.equal(env.observers.length, 0);
    }
});

test("Reddit injects a single download button before fullscreen, supports GIFs, and picks best H264 MP4", async () => {
    const env = redditEnv();
    const pkg = {
        playbackMp4s: {
            permutations: [
                { source: { url: "https://packaged-media.redd.it/abc/390p.mp4", dimensions: { width: 220, height: 390 }, bitrateBps: 100, videoCodec: "H264" } },
                { source: { url: "https://packaged-media.redd.it/abc/1080p-vp9.mp4", dimensions: { width: 1080, height: 1920 }, bitrateBps: 200, videoCodec: "VP9" } },
                { source: { url: "https://packaged-media.redd.it/abc/1080p-h264.mp4", dimensions: { width: 1080, height: 1920 }, bitrateBps: 300, videoCodec: "H264" } },
            ],
        },
    };
    const player = fakeNode("shreddit-player", {
        "post-title": "Cool: Clip?",
        "post-id": "t3_1abcde",
        "packaged-media-json": JSON.stringify(pkg),
    });
    const ui = fakeNode("shreddit-media-ui");
    const controls = fakeNode("div");
    controls.className = "disappearing-controls";
    const fullscreen = fakeNode("button");
    fullscreen.className = "fullscreen-button";
    controls.appendChild(fullscreen);
    ui.shadowRoot = fakeNode("shadow-root");
    ui.shadowRoot.appendChild(controls);
    player.shadowRoot = fakeNode("shadow-root");
    player.shadowRoot.appendChild(ui);
    env.body.appendChild(player);

    const gifPlayer = fakeNode("shreddit-player", {
        src: "https://preview.redd.it/sample.gif?width=540&format=mp4&s=123",
    });
    const gifUi = fakeNode("shreddit-media-ui", { gif: "" });
    gifUi.shadowRoot = fakeNode("shadow-root");
    gifPlayer.shadowRoot = fakeNode("shadow-root");
    gifPlayer.shadowRoot.appendChild(gifUi);
    env.body.appendChild(gifPlayer);

    env.window.dispatchEvent(new Event("popstate"));
    env.window.dispatchEvent(new Event("popstate"));

    const dlButtons = controls.querySelectorAll('[data-browser-use-reddit-download="1"]');
    assert.equal(dlButtons.length, 1);
    assert.equal(controls.children[0], dlButtons[0]);
    assert.equal(controls.children[1], fullscreen);
    assert.equal(gifUi.shadowRoot.querySelectorAll('[data-browser-use-reddit-download="1"]').length, 1);

    let stopped = false;
    dlButtons[0].dispatchEvent({
        type: "click",
        preventDefault() {},
        stopPropagation() { stopped = true; },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(stopped, true);
    assert.deepEqual(env.fetched, ["https://packaged-media.redd.it/abc/1080p-h264.mp4"]);
    assert.equal(env.createdLinks.length, 1);
    assert.equal(env.createdLinks[0].download, "Cool Clip (1abcde).mp4");
});
