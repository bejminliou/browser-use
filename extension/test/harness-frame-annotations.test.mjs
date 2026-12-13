import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

// harness.js is a classic MAIN-world script, so its helpers are pulled out of
// the source and exercised with DOM stubs instead of a real browser.
const source = fs.readFileSync(
    new URL("../src/agent/page/harness.js", import.meta.url),
    "utf8",
);

function extract(startAnchor, endAnchor) {
    const start = source.indexOf(startAnchor);
    const end = source.indexOf(endAnchor, start);
    assert.ok(
        start > 0 && end > start,
        `harness helper moved; update extraction anchors (${startAnchor})`,
    );
    return source.slice(start, end);
}

// ── frameIsPending ──────────────────────────────────────────────────────

const visibilityHelper = extract("function isFrameVisible", "function collectFrameDocs");
const pendingHelper = extract("function frameIsPending", "function pendingFrameCount");

const { isFrameVisible } = new Function(
    "windowFor",
    `${visibilityHelper}\nreturn { isFrameVisible };`,
)(frame => ({
    getComputedStyle: () => frame.computedStyle || { display: "block", visibility: "visible" },
}));

const { frameIsPending } = new Function(
    "isFrameVisible",
    "frameBodyHasContent",
    "frameHasVisibleBusy",
    `${pendingHelper}\nreturn { frameIsPending };`,
)(
    isFrameVisible,
    doc => doc.bodyHasContent === true,
    doc => doc.busy === true,
);

function makeFrame({
    src = "",
    width = 300,
    height = 200,
    hidden = false,
    ariaHidden = null,
    connected = true,
    computedStyle = null,
} = {}) {
    return {
        isConnected: connected,
        computedStyle,
        hasAttribute: name => name === "hidden" && hidden,
        getAttribute: name => {
            if (name === "src") return src;
            if (name === "srcdoc") return null;
            if (name === "aria-hidden") return ariaHidden;
            return null;
        },
        getBoundingClientRect: () => ({ width, height }),
    };
}

const makeDoc = ({ bodyHasContent = false, busy = false } = {}) => ({
    readyState: "complete",
    body: {},
    bodyHasContent,
    busy,
});

test("Google's 0x0 /_/bscframe is never pending", () => {
    const frame = makeFrame({ src: "https://gemini.google.com/_/bscframe", width: 0, height: 0 });

    assert.equal(isFrameVisible(frame), false);
    assert.equal(frameIsPending(frame, makeDoc()), false);
});

test("a visible iframe with an empty body is still pending", () => {
    const frame = makeFrame({ src: "https://example.test/embed" });

    assert.equal(frameIsPending(frame, makeDoc()), true);
});

test("a visible iframe with content and no busy indicator is settled", () => {
    const frame = makeFrame({ src: "https://example.test/embed" });

    assert.equal(frameIsPending(frame, makeDoc({ bodyHasContent: true })), false);
});

test("display:none, aria-hidden, and 1x1 iframes are skipped", () => {
    const hidden = makeFrame({ computedStyle: { display: "none", visibility: "visible" } });
    const aria = makeFrame({ ariaHidden: "true" });
    const tracking = makeFrame({ width: 1, height: 1 });

    assert.equal(isFrameVisible(hidden), false);
    assert.equal(isFrameVisible(aria), false);
    assert.equal(isFrameVisible(tracking), false);
});

test("a disconnected frame is skipped", () => {
    assert.equal(isFrameVisible(makeFrame({ connected: false })), false);
});

// ── clippedRect ─────────────────────────────────────────────────────────

const clipHelpers = extract("function clippedRect", "// A generic (clickable-container) ref");

const documentStub = {
    body: { kind: "body" },
    documentElement: { kind: "html" },
};

const { clippedRect } = new Function(
    "window",
    "document",
    "paddingBoxRect",
    `${clipHelpers}\nreturn { clippedRect };`,
)(
    { getComputedStyle: node => node.computedStyle || { position: "static" } },
    documentStub,
    ancestor => ancestor.box,
);

const clipStyle = {
    position: "static",
    display: "block",
    overflowX: "hidden",
    overflowY: "hidden",
    visibility: "visible",
};

function makeClippedElement(rect, { box, frameCrossing = false } = {}) {
    const clip = {
        kind: "clip",
        computedStyle: clipStyle,
        box,
        parentElement: documentStub.body,
    };

    return {
        ownerDocument: frameCrossing ? { foreign: true } : documentStub,
        computedStyle: { position: "static" },
        parentElement: clip,
        getBoundingClientRect: () => rect,
    };
}

const box = { left: 0, top: 0, right: 100, bottom: 100 };

test("an element half-scrolled out of its container keeps the visible part", () => {
    const rect = { left: 0, top: -60, right: 100, bottom: 40, width: 100, height: 100 };
    const visible = clippedRect(makeClippedElement(rect, { box }), rect, new Map());

    assert.deepEqual(visible, { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 });
});

test("a 4px sliver at the container edge is dropped", () => {
    const rect = { left: 0, top: -96, right: 100, bottom: 4, width: 100, height: 100 };

    assert.equal(clippedRect(makeClippedElement(rect, { box }), rect, new Map()), null);
});

test("a 10% sliver is dropped even when it is more than 8px", () => {
    const rect = { left: 0, top: -90, right: 100, bottom: 10, width: 100, height: 100 };

    assert.equal(clippedRect(makeClippedElement(rect, { box }), rect, new Map()), null);
});

test("a genuinely tiny element is not subject to the 25% rule", () => {
    const rect = { left: 10, top: 10, right: 90, bottom: 14, width: 80, height: 4 };
    const visible = clippedRect(makeClippedElement(rect, { box }), rect, new Map());

    assert.equal(visible.height, 4);
});

test("frame-crossing rects use the same sliver threshold", () => {
    const tall = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    const sliver = { left: 0, top: 0, right: 100, bottom: 4, width: 100, height: 100 };
    const cache = new Map();

    assert.equal(
        clippedRect(makeClippedElement(tall, { frameCrossing: true }), tall, cache).height,
        100,
    );
    assert.equal(
        clippedRect(makeClippedElement(sliver, { frameCrossing: true }), sliver, new Map()),
        null,
    );
});

// ── querySelectorAllDeep, querySelectorDeep, waitFor ────────────────────

const tinyUtilHelpers = extract("const sleep =", "function makeCtx(");
const deepQueryHelpers = extract("function forEachElement(", "function collectByRoleName(");
const waitHelpers = extract("function nextTick(", "// ── Semantic locators");

function splitSelectorList(selector) {
    return String(selector).split(",").map(s => s.trim()).filter(Boolean);
}

function matchesSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    if (part === "*") return true;

    // Handle :not([attr]) suffixes used by FRAME_BUSY_SELECTOR.
    const notMatches = [...part.matchAll(/:not\(\[([^\]]+)\]\)/g)];
    let base = part.replace(/:not\(\[[^\]]+\]\)/g, "").trim();

    for (const m of notMatches) {
        if (el.hasAttribute(m[1])) return false;
    }

    if (!base) return true;

    const attrMatch = /^\[([a-z0-9_-]+)(?:(\*)?=["']([^"']*)["'](\s*i)?)?\]$/i.exec(base);
    if (attrMatch) {
        const [, attr, wildcard, expected, ci] = attrMatch;
        const actual = el.getAttribute(attr);
        if (actual == null) return false;
        if (expected == null) return true;
        if (wildcard === "*") {
            return ci
                ? actual.toLowerCase().includes(expected.toLowerCase())
                : actual.includes(expected);
        }
        return ci ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
    }

    const tagAttrMatch = /^([a-z0-9_-]+)\[([a-z0-9_-]+)(?:=["']([^"']*)["'])?\]$/i.exec(base);
    if (tagAttrMatch) {
        const [, tag, attr, expected] = tagAttrMatch;
        if (el.localName !== tag.toLowerCase()) return false;
        const actual = el.getAttribute(attr);
        if (actual == null) return false;
        return expected == null ? true : actual === expected;
    }

    return el.localName === base.toLowerCase();
}

function elMatches(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    if (selector === "[invalid") throw new SyntaxError("Invalid selector");
    return splitSelectorList(selector).some(part => matchesSimple(el, part));
}

function makeDomNode(tag, {
    attrs = {},
    textContent = "",
    style = { display: "block", visibility: "visible", opacity: "1" },
    rect = { width: 100, height: 30 },
    connected = true,
    children = [],
    shadowChildren = null,
    contentDocument = null,
} = {}) {
    const node = {
        nodeType: 1,
        localName: tag.toLowerCase(),
        isConnected: connected,
        attributes: Object.entries(attrs).map(([name, value]) => ({ name, value: String(value) })),
        style,
        value: attrs.value ?? "",
        textContent,
        childNodes: [],
        children: [],
        parentNode: null,
        parentElement: null,
        ownerDocument: null,
        shadowRoot: null,
        contentDocument,
        hasAttribute: name => Object.prototype.hasOwnProperty.call(attrs, name),
        getAttribute: name => (Object.prototype.hasOwnProperty.call(attrs, name) ? String(attrs[name]) : null),
        getBoundingClientRect: () => rect,
        matches: selector => elMatches(node, selector),
        closest: selector => {
            let cur = node;
            while (cur && cur.nodeType === 1) {
                if (elMatches(cur, selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        },
        querySelectorAll: selector => {
            if (selector === "[invalid") throw new SyntaxError("Invalid selector");
            const out = [];
            const walk = parent => {
                for (const child of parent.children) {
                    if (elMatches(child, selector)) out.push(child);
                    walk(child);
                }
            };
            walk(node);
            return out;
        },
        querySelector: selector => node.querySelectorAll(selector)[0] || null,
    };

    const appendTo = (parent, list, ownerDoc) => {
        for (const child of list) {
            child.parentNode = parent;
            child.parentElement = parent.nodeType === 1 ? parent : null;
            child.ownerDocument = ownerDoc;
            parent.children.push(child);
            parent.childNodes.push(child);
        }
    };

    appendTo(node, children, null);

    if (shadowChildren) {
        const shadowRoot = {
            nodeType: 11,
            host: node,
            parentNode: null,
            children: [],
            childNodes: [],
            querySelectorAll: selector => {
                const out = [];
                const walk = parent => {
                    for (const child of parent.children) {
                        if (elMatches(child, selector)) out.push(child);
                        walk(child);
                    }
                };
                walk(shadowRoot);
                return out;
            },
            querySelector: selector => shadowRoot.querySelectorAll(selector)[0] || null,
        };
        appendTo(shadowRoot, shadowChildren, null);
        node.shadowRoot = shadowRoot;
    }

    return node;
}

function makeDomDoc({ title = "", readyState = "complete", children = [] } = {}) {
    const body = makeDomNode("body", { children });
    const doc = {
        nodeType: 9,
        title,
        readyState,
        body,
        documentElement: body,
        defaultView: { getComputedStyle: el => el.style },
        querySelectorAll: selector => body.querySelectorAll(selector),
        querySelector: selector => body.querySelector(selector),
    };
    const setOwner = parent => {
        for (const child of parent.children) {
            child.ownerDocument = doc;
            if (child.shadowRoot) {
                for (const s of child.shadowRoot.children) {
                    s.ownerDocument = doc;
                    setOwner(s);
                }
            }
            setOwner(child);
        }
    };
    body.ownerDocument = doc;
    setOwner(body);
    return doc;
}

function buildHarnessWaitEnv(doc) {
    return new Function(
        "document",
        "window",
        "makeCtx",
        "parseRef",
        "resolveElement",
        "visibleText",
        "WAIT_TEXT_MAX_LENGTH",
        "WAIT_TEXT_MAX_NODES",
        `${tinyUtilHelpers}\n${deepQueryHelpers}\n${waitHelpers}\nreturn { querySelectorAllDeep, querySelectorDeep, isVisibleNow, waitFor };`,
    )(
        doc,
        { getComputedStyle: el => el.style },
        () => ({ styles: new Map() }),
        () => null,
        () => null,
        el => el.textContent || "",
        200_000,
        20_000,
    );
}

test("querySelectorDeep prefers the first visible match over an earlier hidden match", () => {
    const hiddenH1 = makeDomNode("h1", {
        textContent: "Hidden",
        style: { display: "none", visibility: "visible", opacity: "1" },
    });
    const visibleH1 = makeDomNode("h1", { textContent: "Visible" });
    const doc = makeDomDoc({ children: [hiddenH1, visibleH1] });

    const { querySelectorDeep, querySelectorAllDeep } = buildHarnessWaitEnv(doc);

    assert.equal(querySelectorAllDeep("h1").length, 2);
    assert.equal(querySelectorDeep("h1"), visibleH1);
});

test("isVisibleNow rejects hidden attr, display:none, visibility:hidden, opacity:0, unrendered, and 0x0", () => {
    const doc = makeDomDoc();
    const { isVisibleNow } = buildHarnessWaitEnv(doc);

    assert.equal(isVisibleNow(makeDomNode("div", { attrs: { hidden: "" } })), false);
    assert.equal(isVisibleNow(makeDomNode("div", { style: { display: "" } })), false);
    assert.equal(isVisibleNow(makeDomNode("div", { style: { display: "none" } })), false);
    assert.equal(isVisibleNow(makeDomNode("div", { style: { display: "block", visibility: "hidden" } })), false);
    assert.equal(isVisibleNow(makeDomNode("div", { style: { display: "block", visibility: "visible", opacity: "0" } })), false);
    assert.equal(isVisibleNow(makeDomNode("div", { rect: { width: 0, height: 0 } })), false);
    assert.equal(isVisibleNow(makeDomNode("div")), true);
});

test("waitFor resolves immediately when a later matching element is visible", async () => {
    const hiddenH1 = makeDomNode("h1", {
        textContent: "Hidden",
        style: { display: "none", visibility: "visible", opacity: "1" },
    });
    const visibleH1 = makeDomNode("h1", { textContent: "Visible" });
    const doc = makeDomDoc({ children: [hiddenH1, visibleH1] });

    const { waitFor } = buildHarnessWaitEnv(doc);
    const res = await waitFor({ selector: "h1", state: "visible", timeoutMs: 200 });
    assert.equal(res.ok, true);
});

test("waitFor without selector, text, or fn elapses instead of returning in 0ms", async () => {
    const doc = makeDomDoc();
    const { waitFor } = buildHarnessWaitEnv(doc);

    const started = Date.now();
    const result = await waitFor({ timeoutMs: 20 });

    assert.equal(result.ok, true);
    assert.equal(result.state, "elapsed");
    assert.ok(result.waited >= 10, `expected a real wait, got ${result.waited}ms`);
    assert.ok(Date.now() - started >= 10);
});

test("waitFor timeout error includes visible page context (title, headings, buttons)", async () => {
    const h2 = makeDomNode("h2", { textContent: "Sign Your FAFSA Form" });
    const hiddenH2 = makeDomNode("h2", {
        textContent: "Hidden Step",
        style: { display: "none", visibility: "visible", opacity: "1" },
    });
    const btn = makeDomNode("button", { textContent: "Provide Signature" });
    const doc = makeDomDoc({
        title: "FAFSA Confirmation",
        children: [hiddenH2, h2, btn],
    });

    const { waitFor } = buildHarnessWaitEnv(doc);
    await assert.rejects(
        () => waitFor({ selector: "h1", state: "visible", timeoutMs: 20 }),
        err => {
            assert.match(err.message, /wait\(\) timed out after 20ms/);
            assert.match(err.message, /title="FAFSA Confirmation"/);
            assert.match(err.message, /visibleHeadings=\["Sign Your FAFSA Form"\]/);
            assert.match(err.message, /visibleButtons=\["Provide Signature"\]/);
            assert.match(err.message, /browser_snapshot/);
            return true;
        },
    );
});

// ── settleFrames, frameStatus ───────────────────────────────────────────

const frameSettleHelpers = extract("// ── Frame settling", "// ── Live DOM serialization");

function buildSettleEnv(doc) {
    return new Function(
        "document",
        "window",
        "location",
        "makeCtx",
        "forEachElement",
        `${tinyUtilHelpers}\n${frameSettleHelpers}\nreturn { FRAME_SETTLE_TIMEOUT_MS, FRAME_BUSY_SELECTOR, frameHasVisibleBusy, frameStatus, settleFrames, hasVisibleLoadingStatus };`,
    )(
        doc,
        { getComputedStyle: el => el.style },
        { href: "https://studentaid.gov/fafsa/review" },
        () => ({ styles: new Map() }),
        (root, visitor, depth = 0, options = {}) => {
            if (!root || depth > 6) return;
            const walk = node => {
                for (const child of node.children || []) {
                    if (visitor(child) === false) return false;
                    if (child.shadowRoot && walk(child.shadowRoot) === false) return false;
                    if (options.includeFrames !== false && child.contentDocument && walk(child.contentDocument.body) === false) return false;
                    if (walk(child) === false) return false;
                }
                return true;
            };
            walk(root.body || root);
        },
    );
}

test("static determinate progressbar with aria-valuenow or value is not treated as busy", () => {
    const stepBar = makeDomNode("div", {
        attrs: { role: "progressbar", "aria-valuenow": "40" },
    });
    const nativeProgress = makeDomNode("progress", {
        attrs: { role: "progressbar", value: "0.5" },
    });
    const doc = makeDomDoc({ children: [stepBar, nativeProgress] });

    const env = buildSettleEnv(doc);
    assert.equal(env.frameHasVisibleBusy(doc), false);

    // An indeterminate progressbar without aria-valuenow/value IS busy.
    const spinnerBar = makeDomNode("div", { attrs: { role: "progressbar" } });
    doc.body.children.push(spinnerBar);
    assert.equal(env.frameHasVisibleBusy(doc), true);
});

test("settleFrames never stalls on a top-level-only document", async () => {
    const spinner = makeDomNode("div", { attrs: { class: "loading-spinner" } });
    const doc = makeDomDoc({ children: [spinner] });

    const env = buildSettleEnv(doc);
    const started = Date.now();
    const settled = await env.settleFrames(800);

    assert.equal(settled, true);
    assert.ok(Date.now() - started < 500, "a document without iframes must settle immediately");
    assert.equal(env.frameStatus().pendingFrames, 0);
});
