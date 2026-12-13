// agent/page/harness.js — MAIN-world agent primitives for Browser Use.
//
// This file is intentionally a CLASSIC script: no import/export statements and
// no `type="module"`.  It is injected at document_start directly after
// scripts/hooks/spoof.js.  Creating a module script that early seals the
// browser's module map and breaks <script type="importmap"> on sites such as
// GitHub.
//
// It extends the frozen window.__agent installed by spoof.js with the
// agent-browser port: durable @eN refs, a DOM accessibility snapshot, blocker
// hit-testing, semantic locators, key chords, human mouse movement, waiters,
// screenshot annotation overlays, and React introspection.

(() => {
    "use strict";

    const HARNESS_VERSION = "4.0.0";

    // Re-injecting the current build into an already-upgraded tab must still
    // announce readiness: utils/inject.js watches for `browser-use-agent-ready`,
    // and silently returning here made a reloaded extension look dead until
    // the page itself navigated.  The installed dispatcher already is this
    // exact build, so announce it and keep the single listener.
    if (window.__agent && window.__agent.__harnessVersion === HARNESS_VERSION) {
        try {
            window.postMessage({ origin: "browser-use-agent-ready", version: HARNESS_VERSION }, "*");
        } catch {
            // Ignore.
        }
        return;
    }

    // A different build is being injected over the previous harness.  Keep
    // the raw spoof.js primitives as the action base: the previous __agent is
    // an extended harness whose click/fill/type wrappers would otherwise be
    // nested under this build's wrappers.
    const previousAgent = window.__agent || null;
    const previousWasHarness = !!(previousAgent && previousAgent.__harnessVersion);
    const BASE = previousWasHarness
        ? (window.__browserUseBaseAgent || previousAgent)
        : previousAgent;

    if (BASE && !previousWasHarness) {
        try {
            Object.defineProperty(window, "__browserUseBaseAgent", {
                value: BASE,
                configurable: true,
            });
        } catch {
            // Ignore a page that made window non-extensible.
        }
    }

    // Each injected build owns a session token.  Older dispatchers stay
    // registered (their listener cannot be removed without a reference) but
    // become inert once a newer build claims the session.
    const HARNESS_SESSION = {};

    try {
        window.__browserUseHarnessSession = HARNESS_SESSION;
    } catch {
        // Ignore a page that made window non-extensible.
    }

    if (!BASE) {
        console.warn("[Browser Use] harness loaded without hooks/spoof.js; trusted input actions are unavailable");
    }

    // ── Constants ────────────────────────────────────────────────────────
    const SKIP_TAGS = new Set([
        "script", "style", "noscript", "template", "head", "meta", "link",
        "title", "base", "param", "source", "track", "wbr",
    ]);

    const VALID_ROLES = new Set([
        "alert", "alertdialog", "application", "article", "banner", "blockquote",
        "button", "caption", "cell", "checkbox", "code", "columnheader",
        "combobox", "complementary", "contentinfo", "definition", "deletion",
        "dialog", "directory", "document", "emphasis", "feed", "figure", "form",
        "generic", "grid", "gridcell", "group", "heading", "img", "insertion",
        "link", "list", "listbox", "listitem", "log", "main", "marquee", "math",
        "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio",
        "meter", "navigation", "none", "note", "option", "paragraph",
        "presentation", "progressbar", "radio", "radiogroup", "region", "row",
        "rowgroup", "rowheader", "scrollbar", "search", "searchbox", "separator",
        "slider", "spinbutton", "status", "strong", "subscript", "superscript",
        "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox",
        "time", "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem",
    ]);

    const INTERACTIVE_ROLES = new Set([
        "button", "checkbox", "combobox", "link", "listbox", "menuitem",
        "menuitemcheckbox", "menuitemradio", "option", "radio", "scrollbar",
        "searchbox", "slider", "spinbutton", "switch", "tab", "textbox",
        "treeitem", "Iframe",
    ]);

    const TABLE_CELL_ROLES = new Set(["cell", "columnheader", "rowheader", "gridcell"]);

    // Named content roles that receive a durable ref.
    const CONTENT_ROLES = new Set([
        "heading", "listitem", "article", "region", "main", "navigation",
    ]);

    // Content that is printed with a name but never assigned a ref.
    const TEXT_CONTENT_ROLES = new Set([...CONTENT_ROLES, "img", "paragraph", "blockquote", "figure"]);

    // Status-bearing roles that must survive interactive pruning: agents need
    // headings and alerts to understand the page even in interactive mode.
    const ALWAYS_INCLUDE_ROLES = new Set(["alert", "alertdialog", "status", "heading"]);

    const STRUCTURAL_ROLES = new Set([
        "list", "table", "row", "rowgroup", "dialog", "form", "region", "main",
        "navigation", "article", "heading", "tablist", "tabpanel", "menu",
        "menubar", "toolbar", "grid", "tree", "treegrid", "group", "alert",
        "status", "progressbar", "separator", "figure",
    ]);

    const NAMED_TEXT_ROLES = new Set([
        "button", "link", "option", "tab", "menuitem", "menuitemcheckbox",
        "menuitemradio", "heading", "checkbox", "radio", "switch", "treeitem",
        "cell", "columnheader", "rowheader", "listitem", "gridcell",
    ]);

    const GLOBAL_ARIA_ATTRIBUTES = [
        "aria-atomic", "aria-busy", "aria-controls", "aria-current",
        "aria-describedby", "aria-details", "aria-disabled", "aria-dropeffect",
        "aria-errormessage", "aria-flowto", "aria-grabbed", "aria-haspopup",
        "aria-hidden", "aria-invalid", "aria-keyshortcuts", "aria-label",
        "aria-labelledby", "aria-live", "aria-owns", "aria-relevant",
        "aria-roledescription",
    ];

    const FORM_CONTROL_TAGS = new Set(["input", "textarea", "select", "button", "output"]);

    const MAX_NAME_LENGTH = 200;
    const MAX_TEXT_LENGTH = 2000;

    // `wait({text})` is a page-wide search, not an accessible name, so it
    // needs far more text and nodes than MAX_TEXT_LENGTH/4000 allow while
    // still staying bounded on pathological pages.
    const WAIT_TEXT_MAX_LENGTH = 200_000;
    const WAIT_TEXT_MAX_NODES = 20_000;

    // ── Durable ref state (per document) ─────────────────────────────────
    const elementToRef = new WeakMap();
    const refToEntry = new Map();
    let nextRef = 1;
    let snapshotSeq = 0;
    let previousSnapshotRefs = new Set();
    let currentMouse = null;

    // React fiber lookup populated by reactTree().
    const fiberIds = new Map();

    // ── Tiny utilities ───────────────────────────────────────────────────
    const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms || 0)));

    function documentFor(value) {
        if (!value) return document;
        if (value.nodeType === 9) return value;
        if (value.ownerDocument) return value.ownerDocument;
        if (value.document) return value.document;
        return document;
    }

    function windowFor(value) {
        const doc = documentFor(value);
        return (doc && doc.defaultView) || window;
    }

    function normalizeText(value) {
        return String(value == null ? "" : value)
            .replace(/\u00A0/g, " ")
            .replace(/[\uFEFF\u200B\u200C\u200D\u2060]/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function truncate(value, max) {
        const text = String(value == null ? "" : value);
        return text.length > max ? `${text.slice(0, max)}…` : text;
    }

    function styleOf(el, ctx) {
        if (!ctx || !ctx.styles) return null;
        if (ctx.styles.has(el)) return ctx.styles.get(el);
        let style = null;
        try {
            const view = windowFor(el);
            style = view.getComputedStyle(el);
        } catch {
            style = null;
        }
        ctx.styles.set(el, style);
        return style;
    }

    // Unslotted light-DOM children of a shadow host (e.g. the palette's hidden
    // file inputs) are not rendered and Firefox returns an empty style
    // declaration for them, so `display` reads as "" instead of "none".
    function isUnrendered(style) {
        return !!style && style.display === "";
    }

    function makeCtx(options = {}) {
        return {
            roles: new Map(),
            names: new Map(),
            styles: new Map(),
            seen: new Set(),
            // Hidden checkbox/radio inputs that a wrapper already represents.
            // Walking the input as well produced five nested radio refs for
            // one control.
            promotedInputs: new Set(),
            order: [],
            entries: [],
            // Innermost navigation/header/footer/aside context, so the
            // snapshot budget can trim repetitive page chrome.
            landmark: null,
            tracker: new RoleNameTracker(),
            options: {
                interactive: false,
                compact: false,
                urls: false,
                maxDepth: Infinity,
                ...options,
            },
        };
    }

    function containsDeep(ancestor, node) {
        let current = node;
        let guard = 0;
        while (current && guard++ < 256) {
            if (current === ancestor) return true;

            // A Document has no parentNode; cross into the embedding <iframe>
            // through its view so frame contents count as descendants.
            const frameElement = current.nodeType === 9 && current.defaultView
                ? current.defaultView.frameElement
                : null;

            current = current.parentNode || current.host || frameElement || null;
        }
        return false;
    }

    function isFocusable(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.disabled === true || el.hasAttribute("disabled")) return false;
        if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
        if (el.localName === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
        if (el.isContentEditable) return true;
        if (el.hasAttribute("tabindex")) return Number(el.getAttribute("tabindex")) >= 0;
        return !!el.matches &&
            el.matches('a[href], area[href], button, input, select, textarea, summary, [contenteditable="true"]');
    }

    function isTextInput(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.localName === "textarea") return true;
        if (el.localName !== "input") return false;
        const type = (el.getAttribute("type") || "text").toLowerCase();
        return !["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "image", "color", "range"].includes(type);
    }

    function isEditableElement(el) {
        return !!el && el.nodeType === 1 && (isTextInput(el) || el.isContentEditable === true);
    }

    function isFormControl(el) {
        return !!el && el.nodeType === 1 && FORM_CONTROL_TAGS.has(el.localName);
    }

    function nearestLabel(el) {
        return el && el.closest ? el.closest("label") : null;
    }

    function describeElement(el) {
        if (!el || el.nodeType !== 1) return "unknown";

        let text = el.localName || "node";
        if (el.id) text += `#${el.id}`;
        if (el.classList) {
            for (const token of Array.from(el.classList).slice(0, 2)) {
                if (token) text += `.${token}`;
            }
        }

        const ancestor = el.parentElement && el.parentElement.closest("[id]");
        if (ancestor) text += ` (inside ${ancestor.localName}#${ancestor.id})`;

        return text;
    }

    function labelFor(target, el) {
        if (typeof target === "string") return target;
        if (el && el.nodeType === 1) return describeElement(el);
        return "target";
    }

    // ── Semantic role resolution ─────────────────────────────────────────
    function hasGlobalAria(el) {
        for (const name of GLOBAL_ARIA_ATTRIBUTES) {
            if (el.hasAttribute(name)) return true;
        }
        return false;
    }

    function hasAccessibleNameSource(el) {
        return !!(el.getAttribute("aria-label") ||
            el.getAttribute("aria-labelledby") ||
            el.getAttribute("title"));
    }

    function explicitRole(el) {
        const raw = el.getAttribute && el.getAttribute("role");
        if (!raw) return null;

        const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const role = tokens.find(token => VALID_ROLES.has(token));
        if (!role) return null;

        // Presentational roles are ignored on focusable elements and on
        // elements that carry global ARIA attributes.
        if ((role === "none" || role === "presentation") &&
            (isFocusable(el) || hasGlobalAria(el))) {
            return null;
        }

        return role;
    }

    // Href-less <a> elements are widely used as JS-driven buttons ("Edit",
    // "Remove", wizard steps).  Treat them as interactive when the page makes
    // them focusable, attaches a click handler, or paints a pointer cursor.
    function isClickableAnchor(el) {
        if (!el || el.localName !== "a") return false;
        if (el.hasAttribute("tabindex")) return true;
        if (el.onclick || (el.getAttribute && el.getAttribute("onclick"))) return true;

        try {
            return windowFor(el).getComputedStyle(el).cursor === "pointer";
        } catch {
            return false;
        }
    }

    function implicitRole(el) {
        const tag = el.localName;

        switch (tag) {
            case "a":
                if (el.hasAttribute("href")) return "link";
                if (el.onclick || (el.getAttribute && el.getAttribute("onclick"))) return "button";
                return isClickableAnchor(el) ? "link" : null;
            case "area":
                return el.hasAttribute("href") ? "link" : null;
            case "button":
            case "summary":
                return "button";
            case "input": {
                const type = (el.getAttribute("type") || "text").toLowerCase();
                switch (type) {
                    case "button":
                    case "submit":
                    case "reset":
                    case "image":
                        return "button";
                    case "checkbox":
                        return "checkbox";
                    case "radio":
                        return "radio";
                    case "search":
                        return "searchbox";
                    case "number":
                        return "spinbutton";
                    case "range":
                        return "slider";
                    case "hidden":
                        return null;
                    case "text":
                    case "email":
                    case "password":
                    case "tel":
                    case "url":
                    case "date":
                    case "datetime-local":
                    case "month":
                    case "week":
                    case "time":
                    case "color":
                    case "file":
                        return "textbox";
                    default:
                        return "textbox";
                }
            }
            case "textarea":
                return "textbox";
            case "select":
                return el.multiple || Number(el.size) > 1 ? "listbox" : "combobox";
            case "option":
                return "option";
            case "optgroup":
                return "group";
            case "h1":
            case "h2":
            case "h3":
            case "h4":
            case "h5":
            case "h6":
                return "heading";
            case "nav":
                return "navigation";
            case "main":
                return "main";
            case "article":
                return "article";
            case "section":
                return hasAccessibleNameSource(el) ? "region" : null;
            case "form":
                return hasAccessibleNameSource(el) ? "form" : null;
            case "ul":
            case "ol":
            case "menu":
                return "list";
            case "li":
                return "listitem";
            case "table":
                return "table";
            case "thead":
            case "tbody":
            case "tfoot":
                return "rowgroup";
            case "tr":
                return "row";
            case "th":
                return (el.getAttribute("scope") || "").toLowerCase() === "row" ? "rowheader" : "columnheader";
            case "td":
                return "cell";
            case "img":
                return "img";
            case "dialog":
                return "dialog";
            case "iframe":
            case "frame":
                return "Iframe";
            case "progress":
                return "progressbar";
            case "meter":
                return "meter";
            case "fieldset":
                return "group";
            case "details":
                return "group";
            case "figure":
                return "figure";
            case "hr":
                return "separator";
            case "output":
                return "status";
            case "p":
                return "paragraph";
            case "blockquote":
                return "blockquote";
            default:
                return null;
        }
    }

    function getRole(el, ctx) {
        if (ctx.roles.has(el)) return ctx.roles.get(el);

        let role = explicitRole(el) || implicitRole(el);
        if (!role && el.isContentEditable) role = "textbox";
        if (!role) role = "generic";

        ctx.roles.set(el, role);
        return role;
    }

    function headingLevel(el) {
        const aria = Number(el.getAttribute("aria-level"));
        if (Number.isFinite(aria) && aria > 0) return aria;
        const match = /^h([1-6])$/.exec(el.localName);
        return match ? Number(match[1]) : 2;
    }

    function checkedState(el, role) {
        if (!el) return null;
        if (el.localName === "input" && (el.type === "checkbox" || el.type === "radio")) return !!el.checked;

        const aria = el.getAttribute && el.getAttribute("aria-checked");
        if (aria === "true") return true;
        if (aria === "false") return false;
        if (aria === "mixed") return "mixed";

        if (el.localName === "option") return !!el.selected;

        return null;
    }

    // ── Accessible name computation ──────────────────────────────────────
    function visibleText(el, ctx, limits = {}) {
        const maxLength = limits.maxLength == null ? MAX_TEXT_LENGTH : limits.maxLength;
        const maxNodes = limits.maxNodes == null ? 4000 : limits.maxNodes;
        const maxDepth = limits.maxDepth == null ? 10 : limits.maxDepth;
        let text = "";
        let visited = 0;

        const walk = (node, depth = 0) => {
            if (!node || visited++ > maxNodes) return;

            if (node.nodeType === 3) {
                text += node.nodeValue;
                if (text.length > maxLength) return;
                return;
            }

            // Open shadow roots are rendered but do not appear in childNodes.
            if (node.nodeType === 11) {
                const children = node.childNodes;
                for (let i = 0; i < children.length; i++) walk(children[i], depth);
                return;
            }

            if (node.nodeType !== 1) return;

            const tag = node.localName;
            if (SKIP_TAGS.has(tag)) return;
            if (node.getAttribute && node.getAttribute("aria-hidden") === "true") return;
            if (node !== el && node.hasAttribute("hidden")) return;

            if (node !== el) {
                const style = ctx ? styleOf(node, ctx) : null;
                if (style) {
                    if (isUnrendered(style) || style.display === "none" ||
                        style.visibility === "hidden" || style.visibility === "collapse") return;
                } else if (node.style && (node.style.display === "none" || node.style.visibility === "hidden")) {
                    return;
                }
            }

            // An open shadow root replaces the host's light DOM in the
            // rendered tree, and <slot> renders its assigned nodes instead of
            // its fallback children.
            if (node.shadowRoot) {
                if (depth < maxDepth) walk(node.shadowRoot, depth + 1);
            } else {
                let children = node.childNodes;
                if (tag === "slot" && typeof node.assignedNodes === "function") {
                    const assigned = node.assignedNodes({ flatten: true });
                    if (assigned.length) children = assigned;
                }
                for (let i = 0; i < children.length; i++) walk(children[i], depth);
            }

            // Same-origin frame documents are invisible to childNodes, which
            // made page-wide text searches miss frame content.
            if (depth < maxDepth && (tag === "iframe" || tag === "frame")) {
                let frameBody = null;
                try {
                    frameBody = node.contentDocument ? node.contentDocument.body : null;
                } catch {
                    // Cross-origin frame.
                    frameBody = null;
                }
                if (frameBody) walk(frameBody, depth + 1);
            }

            if (tag === "br" ||
                tag === "p" || tag === "div" || tag === "li" || tag === "tr" ||
                tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" ||
                tag === "h5" || tag === "h6" || tag === "section" || tag === "article") {
                text += " ";
            }
        };

        walk(el);
        return normalizeText(truncate(text, maxLength));
    }

    function computeAccessibleName(el, role, ctx) {
        if (ctx.names.has(el)) return ctx.names.get(el);

        let name = "";

        const labelledby = el.getAttribute && el.getAttribute("aria-labelledby");
        if (labelledby) {
            const parts = [];
            // Resolve in the element's own tree: a same-origin iframe or an
            // open shadow root has its own id scope.
            const root = el.getRootNode ? el.getRootNode() : el.ownerDocument;
            for (const id of labelledby.trim().split(/\s+/)) {
                const referenced = root && typeof root.getElementById === "function"
                    ? root.getElementById(id)
                    : null;
                if (referenced) parts.push(visibleText(referenced, ctx));
            }
            name = parts.join(" ");
        }

        if (!name) name = (el.getAttribute && el.getAttribute("aria-label")) || "";

        if (!name && isFormControl(el)) {
            if (el.labels && el.labels.length) {
                name = Array.from(el.labels).map(label => visibleText(label, ctx)).join(" ");
            } else {
                const wrapping = nearestLabel(el);
                if (wrapping) name = visibleText(wrapping, ctx);
            }
        }

        if (!name) {
            const tag = el.localName;

            if (tag === "img" || tag === "area") {
                name = el.getAttribute("alt") || "";
            } else if (tag === "input") {
                const type = (el.getAttribute("type") || "text").toLowerCase();
                if (type === "submit" || type === "button" || type === "reset") {
                    name = el.getAttribute("value") ||
                        el.getAttribute("title") ||
                        (type.charAt(0).toUpperCase() + type.slice(1));
                } else if (type !== "hidden") {
                    name = el.getAttribute("placeholder") || el.getAttribute("title") || "";
                }
            } else if (tag === "fieldset") {
                const legend = el.querySelector("legend");
                if (legend) name = visibleText(legend, ctx);
            } else if (tag === "table") {
                const caption = el.querySelector("caption");
                if (caption) name = visibleText(caption, ctx);
            } else if (tag === "iframe" || tag === "frame") {
                name = el.getAttribute("title") || "";
            }
        }

        if (!name && NAMED_TEXT_ROLES.has(role)) name = visibleText(el, ctx);
        if (!name && el.getAttribute) name = el.getAttribute("title") || "";

        name = truncate(normalizeText(name), MAX_NAME_LENGTH);
        ctx.names.set(el, name);
        return name;
    }

    // ── Ref assignment & recovery ────────────────────────────────────────
    function parseRef(input) {
        if (typeof input !== "string") return null;
        const match = /^(?:@|ref=)?(e\d+)$/i.exec(input.trim());
        return match ? match[1].toLowerCase() : null;
    }

    function ensureRef(el, meta, ctx) {
        let ref = elementToRef.get(el);
        if (!ref) {
            ref = `e${nextRef++}`;
            elementToRef.set(el, ref);
        }

        let entry = refToEntry.get(ref);
        if (!entry) {
            entry = {
                weakEl: new WeakRef(el),
                role: meta.role,
                name: meta.name,
                nth: meta.nth == null ? null : meta.nth,
                seenAt: snapshotSeq,
            };
            refToEntry.set(ref, entry);
        } else {
            entry.weakEl = new WeakRef(el);
            entry.role = meta.role;
            entry.name = meta.name;
            entry.nth = meta.nth == null ? null : meta.nth;
            entry.seenAt = snapshotSeq;
        }

        if (ctx && ctx.seen) {
            ctx.seen.add(ref);
            if (ctx.order && !ctx.order.includes(ref)) ctx.order.push(ref);
        }

        return ref;
    }

    function forEachElement(root, visitor, depth = 0, options = {}) {
        if (!root || depth > 6) return;

        const includeFrames = options.includeFrames !== false;
        const doc = root.nodeType === 9 ? root : root.ownerDocument;
        let walker = null;

        // TreeWalker avoids materializing querySelectorAll("*"), which matters
        // because settleFrames() and the deep locators run this over the whole
        // document (including shadow roots and same-origin frames).
        try {
            walker = doc && typeof doc.createTreeWalker === "function"
                ? doc.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */)
                : null;
        } catch {
            walker = null;
        }

        if (!walker) {
            if (!root.querySelectorAll) return;
            for (const el of root.querySelectorAll("*")) {
                if (visitor(el) === false) return;
                if (el.shadowRoot) forEachElement(el.shadowRoot, visitor, depth + 1, options);
                if (includeFrames && (el.localName === "iframe" || el.localName === "frame")) {
                    try {
                        const childDoc = el.contentDocument;
                        if (childDoc) forEachElement(childDoc, visitor, depth + 1, options);
                    } catch {
                        // Cross-origin frame.
                    }
                }
            }
            return;
        }

        let el = walker.nextNode();

        while (el) {
            if (visitor(el) === false) return;

            if (el.shadowRoot) forEachElement(el.shadowRoot, visitor, depth + 1, options);

            if (includeFrames && (el.localName === "iframe" || el.localName === "frame")) {
                try {
                    const childDoc = el.contentDocument;
                    if (childDoc) forEachElement(childDoc, visitor, depth + 1, options);
                } catch {
                    // Cross-origin frame.
                }
            }

            el = walker.nextNode();
        }
    }

    function querySelectorAllDeep(selector) {
        const matches = [];
        try {
            matches.push(...document.querySelectorAll(selector));
        } catch {
            throw new Error(`Invalid selector: ${selector}`);
        }

        const visit = (root, depth) => {
            if (!root || depth > 6 || !root.querySelectorAll) return;

            for (const el of root.querySelectorAll("*")) {
                if (el.shadowRoot) {
                    try {
                        matches.push(...el.shadowRoot.querySelectorAll(selector));
                    } catch {
                        // Ignore invalid shadow query.
                    }
                    visit(el.shadowRoot, depth + 1);
                }

                if (el.localName === "iframe" || el.localName === "frame") {
                    try {
                        const doc = el.contentDocument;
                        if (doc) {
                            matches.push(...doc.querySelectorAll(selector));
                            visit(doc, depth + 1);
                        }
                    } catch {
                        // Cross-origin frame.
                    }
                }
            }
        };

        visit(document, 0);
        return matches;
    }

    function querySelectorDeep(selector) {
        let directMatches;
        try {
            directMatches = document.querySelectorAll(selector);
        } catch {
            throw new Error(`Invalid selector: ${selector}`);
        }

        for (const el of directMatches) {
            if (isVisibleNow(el)) return el;
        }

        const allMatches = querySelectorAllDeep(selector);
        if (!allMatches.length) return null;
        return allMatches.find(el => isVisibleNow(el)) || allMatches[0];
    }

    function collectByRoleName(role, name) {
        const matches = [];
        const ctx = makeCtx();

        forEachElement(document, el => {
            if (typeof el.checkVisibility === "function") {
                try {
                    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
                } catch {
                    // Older signature.
                }
            }

            // A hidden input represented by a promoted label/wrapper is not a
            // second match for stale-ref recovery.
            if (el.localName === "input" && isHiddenInput(el, ctx) &&
                isPromotedByAncestor(el, ctx)) {
                return;
            }

            let effectiveRole = getRole(el, ctx);
            let promotion = null;

            if (effectiveRole === "generic") {
                promotion = promotionalInput(el, ctx);
                if (promotion) effectiveRole = promotion.role;
            }

            if (effectiveRole !== role) return;

            const candidateName = computeAccessibleName(el, effectiveRole, ctx) ||
                (role === "checkbox" || role === "radio" ? visibleText(el, ctx) : "");

            if (candidateName === name) matches.push(el);
        });

        return matches;
    }

    function resolveElement(input, options = {}) {
        if (!input) return null;
        if (input.nodeType === 1) return input;
        if (typeof input !== "string") return null;

        const ref = parseRef(input);
        if (ref) {
            let entry = refToEntry.get(ref);

            // A fresh document (typically right after a navigation) starts
            // with an empty ref table.  Snapshots may rebuild it once so a
            // scoped snapshot does not fail on refs from the previous page.
            // Actions deliberately do not: resolving a recycled @eN to a
            // different element would silently target the wrong node.
            if (!entry && options.recoverFreshRefs === true && refToEntry.size === 0) {
                try {
                    takeSnapshot({ interactive: true });
                } catch {
                    // The page may not be walkable yet; fall through to the
                    // actionable error below.
                }
                entry = refToEntry.get(ref);
            }

            if (!entry) {
                throw new Error(
                    `Unknown ref @${ref}. Refs reset after navigation; run snapshot again ` +
                    "or pass a CSS selector (for example selector=\"iframe\")."
                );
            }

            const el = entry.weakEl && typeof entry.weakEl.deref === "function"
                ? entry.weakEl.deref()
                : null;

            if (el && el.isConnected) return el;

            if (entry.nth == null) {
                const matches = collectByRoleName(entry.role, entry.name);
                if (matches.length === 1) {
                    entry.weakEl = new WeakRef(matches[0]);
                    return matches[0];
                }

                throw new Error(
                    `Stale ref @${ref} (role=${entry.role}, name=${entry.name}) cannot be uniquely recovered` +
                    ` (${matches.length} matches). Run snapshot again.`
                );
            }

            throw new Error(
                `Stale ref @${ref} (role=${entry.role}, name=${entry.name}, nth=${entry.nth}) cannot be recovered.` +
                " Run snapshot again."
            );
        }

        const value = input.trim();

        if (value.startsWith("xpath=")) {
            const expression = value.slice("xpath=".length);
            try {
                const result = document.evaluate(
                    expression,
                    document,
                    null,
                    XPathResult.FIRST_ORDERED_NODE_TYPE,
                    null
                );
                return result.singleNodeValue || null;
            } catch (error) {
                throw new Error(`Invalid XPath "${expression}": ${error.message}`);
            }
        }

        return querySelectorDeep(value);
    }

    function requireElement(input) {
        const el = resolveElement(input);
        if (!el) throw new Error(`Element not found: ${typeof input === "string" ? input : "(no selector)"}`);
        return el;
    }

    // ── Cursor-interactive & hidden-input promotion ──────────────────────
    function isHiddenInput(input, ctx) {
        if (!input || input.localName !== "input") return false;

        const type = (input.getAttribute("type") || "").toLowerCase();
        if (type !== "checkbox" && type !== "radio") return false;

        if (input.getAttribute("aria-hidden") === "true" || input.hasAttribute("hidden")) return true;

        const style = styleOf(input, ctx);
        if (!style) return false;
        if (isUnrendered(style) || style.display === "none") return true;
        if (style.visibility === "hidden" || style.visibility === "collapse") return true;
        if (style.opacity === "0") return true;

        const rect = input.getBoundingClientRect();
        return rect.width === 0 && rect.height === 0 &&
            (style.position === "absolute" || style.position === "fixed");
    }

    function isPromotedByAncestor(input, ctx) {
        let node = input.parentElement;
        let depth = 0;

        while (node && depth++ < 4) {
            if (node.localName === "label" || node.localName === "div" ||
                node.localName === "span" || node.localName === "li" || node.localName === "a") {
                if (findPromotableInput(node, ctx) === input) return true;
            }
            node = node.parentElement;
        }

        return false;
    }

    function findPromotableInput(el, ctx) {
        const tag = el.localName;
        if (tag !== "label" && tag !== "div" && tag !== "span" && tag !== "li" && tag !== "a") return null;

        const promoted = ctx && ctx.promotedInputs;

        // A <label> is the canonical promoter for its associated control.
        if (tag === "label") {
            const control = el.control;
            if (!control || !isHiddenInput(control, ctx)) return null;
            if (promoted && promoted.has(control)) return null;
            return control;
        }

        // For a generic wrapper, promote only when it wraps exactly one
        // hidden checkbox/radio.  A container holding both "AutoShip" and
        // "Buy Once" must not become the first option.  Walk only <input>
        // descendants (not every descendant) and stop at the second one.
        let input = null;
        for (const candidate of el.getElementsByTagName("input")) {
            const type = (candidate.getAttribute("type") || "").toLowerCase();
            if (type !== "checkbox" && type !== "radio") continue;
            if (input) return null;
            input = candidate;
        }

        if (!input || !isHiddenInput(input, ctx)) return null;
        if (promoted && promoted.has(input)) return null;

        // Let a descendant <label> own the promotion; otherwise every outer
        // div/span ancestor adds another identical ref around the same input.
        const label = input.closest ? input.closest("label") : null;
        if (label && label !== el && el.contains(label)) return null;

        return input;
    }

    function promotionalInput(el, ctx) {
        const input = findPromotableInput(el, ctx);
        if (!input) return null;

        return {
            input,
            role: (input.getAttribute("type") || "").toLowerCase() === "radio" ? "radio" : "checkbox",
            checked: !!input.checked,
        };
    }

    function cursorInteractive(el, role, ctx) {
        if (INTERACTIVE_ROLES.has(role) || TABLE_CELL_ROLES.has(role)) return null;

        const tag = el.localName;
        if (!["div", "span", "label", "li", "td", "th", "a", "p", "section", "article", "img"].includes(tag)) {
            return null;
        }

        const style = styleOf(el, ctx);
        if (!style || isUnrendered(style) || style.display === "none" || style.visibility === "hidden") return null;

        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return null;

        // A cursor:pointer wrapper around a real control is decoration, not a
        // second target.  Emitting it produced nameless generic refs around
        // every Amazon "Add to cart" button.
        if (role === "generic" && !computeAccessibleName(el, role, ctx) && el.querySelector &&
            el.querySelector("button, a[href], input, select, textarea, [role='button'], [role='link']")) {
            return null;
        }

        const hints = [];
        const inlineCursor = !!(el.style && el.style.cursor);
        const computedCursor = style.cursor === "pointer";
        const parentCursor = el.parentElement ? styleOf(el.parentElement, ctx) : null;
        const inheritedCursor = computedCursor && !inlineCursor && parentCursor && parentCursor.cursor === "pointer";

        // A pointer cursor inherited from a clickable row is usually noise on
        // every descendant.  Short leaf controls ("Edit" spans, icon > text
        // wrappers, the "…" in a menu row) are the exception: they are the
        // thing the user actually clicks, so keep them unless the parent was
        // already annotated in this snapshot.
        const shortLeaf = isShortClickableLeaf(el);
        const parentRef = el.parentElement ? elementToRef.get(el.parentElement) : null;
        const parentAnnotated = !!(ctx && ctx.seen && parentRef && ctx.seen.has(parentRef));

        if (computedCursor && (!inheritedCursor || (shortLeaf && !parentAnnotated))) hints.push("cursor:pointer");
        if (el.onclick || el.getAttribute("onclick")) hints.push("onclick");
        if (el.isContentEditable) hints.push("contenteditable");
        if (el.hasAttribute("tabindex") && Number(el.getAttribute("tabindex")) >= 0) hints.push("tabindex");

        if (hints.length === 0) return null;
        return { hints };
    }

    function isShortClickableLeaf(el) {
        if (!el || !["a", "span", "div", "button"].includes(el.localName)) return false;
        if (el.children && el.children.length > 2) return false;
        const length = normalizeText(el.textContent || "").length;
        // An empty wrapper is not a leaf control.  The old `<= 40` test made
        // every empty div/span inside a pointer-cursor parent a ref.
        return length > 0 && length <= 40;
    }

    // "Alert" badges mark access/validation warnings on Kaiser pages.  The
    // wrapper is a plain region/div/section, so the badge is the only reliable
    // signal.  Bound the descendant count so <body>/<main> cannot match just
    // because an alert image appears somewhere below them.
    const ALERT_CONTAINER_MAX_ELEMENTS = 40;

    function hasAlertImage(el) {
        if (!el || !el.querySelector) return false;
        // Cheap pre-filter: most generic wrappers contain no image at all.
        if (!el.querySelector("img[alt]")) return false;

        const doc = el.ownerDocument;
        let count = 0;

        // Stop after a bounded number of descendants.  querySelectorAll("*")
        // would allocate the entire subtree for every wrapper on the page.
        if (doc && typeof doc.createTreeWalker === "function") {
            const walker = doc.createTreeWalker(el, 1 /* NodeFilter.SHOW_ELEMENT */);
            let node = walker.nextNode();

            while (node) {
                if (++count > ALERT_CONTAINER_MAX_ELEMENTS) return false;
                if (node.localName === "img") {
                    const alt = normalizeText(node.getAttribute("alt") || "");
                    if (/^alert\b/i.test(alt)) return true;
                }
                node = walker.nextNode();
            }

            return false;
        }

        for (const node of el.querySelectorAll("*")) {
            if (++count > ALERT_CONTAINER_MAX_ELEMENTS) return false;
            if (node.localName !== "img") continue;

            const alt = normalizeText(node.getAttribute("alt") || "");
            if (/^alert\b/i.test(alt)) return true;
        }

        return false;
    }

    // ── Snapshot engine ──────────────────────────────────────────────────
    class RoleNameTracker {
        constructor() {
            this.counts = new Map();
        }

        track(role, name) {
            const key = `${role}\u0000${name}`;
            const count = (this.counts.get(key) || 0) + 1;
            this.counts.set(key, count);
            return count;
        }
    }

    function formatLine(role, name, ref, cursor, attrs, value) {
        let line = `- ${role}`;
        if (name) line += ` ${JSON.stringify(name)}`;

        if (attrs.length) line += ` [${attrs.join(", ")}]`;
        if (cursor && cursor.hints.length) line += ` clickable [${cursor.hints.join(", ")}]`;
        if (value) line += `: ${value}`;

        return line;
    }

    function buildAttrs(el, role, ref, promotion, ctx) {
        const attrs = [];

        if (role === "heading") attrs.push(`level=${headingLevel(el)}`);

        if (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) {
            const checked = promotion ? promotion.checked : checkedState(el, role);
            if (checked !== null) attrs.push(`checked=${checked}`);
        }

        if (el.hasAttribute && el.hasAttribute("aria-expanded")) {
            attrs.push(`expanded=${el.getAttribute("aria-expanded")}`);
        }

        if (el.getAttribute && el.getAttribute("aria-selected") === "true") attrs.push("selected");
        if (el.disabled === true || (el.getAttribute && el.getAttribute("aria-disabled") === "true")) attrs.push("disabled");
        if (el.required === true || (el.getAttribute && el.getAttribute("aria-required") === "true")) attrs.push("required");

        if (ref) attrs.push(`ref=${ref}`);

        if (ctx.options.urls && role === "link" && el.getAttribute) {
            const href = el.getAttribute("href");
            if (href) attrs.push(`url=${href}`);
        }

        // Frame state: MyChart renders the shell first and fills the iframe
        // asynchronously.  Call that out so the agent waits instead of
        // navigating away from an apparently empty frame.
        if (el.localName === "iframe" || el.localName === "frame") {
            let state = "";
            try {
                const doc = el.contentDocument;
                if (!doc) state = "cross-origin";
                else if (frameIsPending(el, doc)) state = "loading";
            } catch {
                state = "cross-origin";
            }
            if (state) attrs.push(state);
        }

        return attrs;
    }

    // Text of a <select>'s selected option, used as the value when the
    // dropdown's option rows are not walked.
    function selectedOptionText(el) {
        if (!el || el.localName !== "select") return "";

        const selected = el.selectedOptions && el.selectedOptions.length
            ? el.selectedOptions[0]
            : (el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null);

        if (selected) {
            return normalizeText(selected.textContent || selected.text || selected.value || "");
        }

        return normalizeText(el.value || "");
    }

    function valueFor(el, role, name) {
        if (el.localName === "select") {
            const text = truncate(selectedOptionText(el), 120);
            return text && text !== name ? text : "";
        }

        if (!["textbox", "searchbox", "spinbutton", "slider", "combobox", "listbox"].includes(role)) return "";

        if (typeof el.value !== "string" || el.value === "" || el.value === name) return "";
        return truncate(normalizeText(el.value), 120);
    }

    const INLINE_CONTAINER_TAGS = new Set([
        "span", "strong", "b", "em", "i", "code", "small", "sub", "sup",
        "mark", "abbr", "cite", "q", "time", "u", "s", "del", "ins", "kbd",
        "samp", "var", "bdi", "bdo", "font",
    ]);

    function isSemanticNode(el, ctx) {
        let role = getRole(el, ctx);

        if (role === "generic") {
            const promotion = promotionalInput(el, ctx);
            if (promotion) role = promotion.role;
        }

        if (INTERACTIVE_ROLES.has(role) || TABLE_CELL_ROLES.has(role) ||
            CONTENT_ROLES.has(role) || STRUCTURAL_ROLES.has(role) || TEXT_CONTENT_ROLES.has(role)) {
            return true;
        }

        return !!cursorInteractive(el, role, ctx);
    }

    function hasSemanticDescendant(el, ctx) {
        let count = 0;

        for (const node of el.querySelectorAll("*")) {
            if (++count > 60) return true;

            const role = getRole(node, ctx);
            if (INTERACTIVE_ROLES.has(role) || TABLE_CELL_ROLES.has(role) ||
                CONTENT_ROLES.has(role) || STRUCTURAL_ROLES.has(role) || TEXT_CONTENT_ROLES.has(role)) {
                return true;
            }

            if (node.getAttribute("onclick") || node.onclick) return true;
        }

        return false;
    }

    // Page chrome that is safe to trim when a snapshot is over budget.  The
    // implicit HTML landmarks are included here even when the role mapping
    // does not emit a banner/contentinfo entry, so a plain <header> or
    // <footer> still counts as chrome.
    function landmarkRoleFor(el, role) {
        if (role === "navigation" || role === "banner" ||
            role === "contentinfo" || role === "complementary") {
            return role;
        }

        const tag = el.localName;

        if (tag === "nav") return "navigation";
        if (tag === "aside") return "complementary";

        // A <header>/<footer> nested in sectioning content is part of an
        // article, not the page banner/footer.
        if (tag === "header" || tag === "footer") {
            let nested = false;
            try {
                nested = !!el.closest("article, aside, main, nav, section");
            } catch {
                nested = false;
            }
            if (!nested) return tag === "header" ? "banner" : "contentinfo";
        }

        return null;
    }

    function walkChildren(parent, domDepth, outDepth, parentName, ctx) {
        if (!parent) return;

        const children = parent.childNodes || [];
        // Interactive snapshots drop static text for compactness, but alert
        // containers are status information and must keep their prose even
        // when it is not wrapped in a <p>.
        const preserveText = !ctx.options.interactive ||
            (ctx.alertDepth != null && domDepth > ctx.alertDepth);
        let pendingText = "";

        const flushText = () => {
            const text = normalizeText(pendingText);
            pendingText = "";
            if (!text || text === parentName) return;

            const line = `- StaticText ${JSON.stringify(truncate(text, 200))}`;
            const last = ctx.entries[ctx.entries.length - 1];

            if (last && last.text === line && last.depth === outDepth) return;

            ctx.entries.push({
                depth: outDepth,
                text: line,
                role: null,
                landmark: ctx.landmark ? ctx.landmark.role : null,
            });
        };

        for (let i = 0; i < children.length; i++) {
            const child = children[i];

            if (child.nodeType === 3) {
                if (preserveText) pendingText += child.nodeValue;
                continue;
            }

            if (child.nodeType !== 1) continue;

            const tag = child.localName;

            if (tag === "br") {
                pendingText += " ";
                continue;
            }

            const childStyle = styleOf(child, ctx);
            const childDisplayNone = child.hasAttribute("hidden") ||
                (childStyle && (isUnrendered(childStyle) || childStyle.display === "none"));
            const childVisibilityHidden = !!(childStyle &&
                (childStyle.visibility === "hidden" || childStyle.visibility === "collapse"));

            // A display:none subtree cannot be revealed by descendants.
            if (childDisplayNone) continue;

            // Inline formatting is folded into the surrounding text instead of
            // producing one StaticText node per text run.  visibility:hidden is
            // walked because descendants may override it.
            if (!childVisibilityHidden && INLINE_CONTAINER_TAGS.has(tag) && !child.shadowRoot &&
                !isSemanticNode(child, ctx) && !hasSemanticDescendant(child, ctx)) {
                if (preserveText) pendingText += visibleText(child, ctx);
                continue;
            }

            flushText();
            walkElement(child, domDepth, outDepth, parentName, ctx);
        }

        flushText();
    }

    function walkElement(el, domDepth, outDepth, parentName, ctx) {
        if (!el || el.nodeType !== 1) return;
        if (el.localName && SKIP_TAGS.has(el.localName)) return;
        if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return;
        if (el.hasAttribute && el.hasAttribute("hidden")) return;

        // The wrapper already carries this hidden input's role and state.
        if (ctx.promotedInputs.has(el)) return;

        const style = styleOf(el, ctx);
        if (isUnrendered(style) || (style && style.display === "none")) return;

        // opacity: 0 elements are invisible but still have a layout box, so
        // hover-only action buttons used to draw empty annotation squares on
        // pages that never revealed them.
        const visibilityHidden = !!(style && (
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            Number(style.opacity) === 0
        ));

        let role = getRole(el, ctx);
        let promotion = null;

        if (role === "generic") {
            promotion = promotionalInput(el, ctx);
            if (promotion) {
                role = promotion.role;
                ctx.promotedInputs.add(promotion.input);
            }
        }

        const interactiveRole = INTERACTIVE_ROLES.has(role);
        const cursor = interactiveRole ? null : cursorInteractive(el, role, ctx);

        let name = computeAccessibleName(el, role, ctx);
        // Promoted controls and cursor-only containers have no implicit role
        // name; use their rendered text instead of emitting an empty ref.
        if (!name && (promotion || cursor)) name = visibleText(el, ctx);

        // Kaiser's access warning is a plain wrapper (role="region", or an
        // unlabelled <section>/<div> which computes as generic) around an
        // alert image, a heading and a paragraph rather than role="alert".
        // Treat that shape as an alert container so its text survives
        // interactive snapshots.
        const alertRegion = (role === "region" || role === "generic" || role === "group") &&
            hasAlertImage(el);
        const insideAlert = ctx.alertDepth != null && domDepth > ctx.alertDepth;

        // Text inside an alert container (or on the container itself) is
        // status information: keep it even when interactive pruning is on.
        const alertTextRole = role === "alert" || role === "alertdialog" || role === "status";
        if (!name && alertTextRole && !el.querySelector("h1, h2, h3, h4, h5, h6, p, li, table")) {
            name = visibleText(el, ctx);
        }

        const forcedAlertParagraph = insideAlert && role === "paragraph";
        if (!name && forcedAlertParagraph) name = visibleText(el, ctx);

        const isInteractive = interactiveRole || !!cursor || !!promotion && role !== "generic";

        const landmark = landmarkRoleFor(el, role);

        const isContent = CONTENT_ROLES.has(role) && !!name;
        const isTextual = TEXT_CONTENT_ROLES.has(role) && !!name;
        const isTableCell = TABLE_CELL_ROLES.has(role);
        const structural = STRUCTURAL_ROLES.has(role);
        const alwaysInclude = ALWAYS_INCLUDE_ROLES.has(role);

        let include;
        if (ctx.options.interactive) include = isInteractive || alwaysInclude || forcedAlertParagraph;
        else include = isInteractive || isContent || isTextual || isTableCell || structural || alwaysInclude;

        if (visibilityHidden) include = false;

        let ref = null;
        if (include && (isInteractive || TABLE_CELL_ROLES.has(role) || isContent || !!cursor)) {
            const count = ctx.tracker.track(role, name);
            const nth = count > 1 ? count - 1 : null;
            ref = ensureRef(el, { role, name, nth }, ctx);
        }

        if (include) {
            const attrs = buildAttrs(el, role, ref, promotion, ctx);
            const value = valueFor(el, role, name);
            ctx.entries.push({
                depth: outDepth,
                text: formatLine(role, name, ref, cursor, attrs, value),
                role,
                landmark: landmark || (ctx.landmark ? ctx.landmark.role : null),
            });
        }

        const childOutDepth = outDepth + (include ? 1 : 0);
        const childDomDepth = domDepth + 1;

        // A <select> renders its options in a browser popup, never in the page
        // flow.  Walking them turns one combobox into 60-90 invisible refs and
        // static-text lines, so expose the selected option as the value
        // instead (see valueFor).
        const isSelect = el.localName === "select";
        const isFrame = el.localName === "iframe" || el.localName === "frame";

        if (domDepth < ctx.options.maxDepth) {
            const previousAlertDepth = ctx.alertDepth;
            const previousLandmark = ctx.landmark;
            if (alertRegion) ctx.alertDepth = domDepth;
            if (landmark) ctx.landmark = { role: landmark, depth: outDepth };

            try {
                if (!isSelect) {
                    walkChildren(el, childDomDepth, childOutDepth, name, ctx);

                    if (el.shadowRoot) walkChildren(el.shadowRoot, childDomDepth, childOutDepth, name, ctx);
                }

                if (isFrame) {
                    try {
                        const doc = el.contentDocument;
                        const complete = !!doc && doc.readyState === "complete" && !!doc.body;
                        const label = name || "Iframe";

                        // Loading frames are called out by buildAttrs() as
                        // [loading]; walking an incomplete body would only
                        // emit stale or empty content.
                        if (complete) walkChildren(doc.body, childDomDepth, childOutDepth, label, ctx);
                    } catch {
                        // Cross-origin frame.
                    }
                }
            } finally {
                ctx.alertDepth = previousAlertDepth;
                ctx.landmark = previousLandmark;
            }
        }
    }

    function pruneEntries(entries) {
        const out = [];

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry || !entry.text) continue;

            const text = entry.text;
            if (/^- StaticText ""$/.test(text)) continue;

            const previous = out[out.length - 1];
            if (previous && previous.text === text && previous.depth === entry.depth) continue;

            // Drop leaf structural noise ("- list", "- table", ...).
            const structuralLeaf = /^- (list|table|row|rowgroup|dialog|form|region|main|navigation|article|tablist|tabpanel|menu|menubar|toolbar|grid|tree|treegrid|figure|group)$/.test(text);
            if (structuralLeaf) {
                const next = entries[i + 1];
                if (!next || next.depth <= entry.depth) continue;
            }

            out.push(entry);
        }

        return out;
    }

    const COMPACT_CONTAINER_ROLES = new Set([
        "list", "table", "row", "rowgroup", "region", "main", "navigation",
        "article", "form", "group", "tablist", "tabpanel", "menu", "menubar",
        "toolbar", "grid", "tree", "treegrid", "figure", "dialog",
    ]);

    function bareStructuralRole(text) {
        const match = /^- ([a-z]+)(?: \[[^\]]*\])?$/.exec(text);
        return match && COMPACT_CONTAINER_ROLES.has(match[1]) ? match[1] : null;
    }

    // Compact mode is the "fewer lines, same meaning" view: a structural
    // container with exactly one child adds indentation but no information.
    // Collapse those chains while keeping every descendant and ref.
    function compactEntries(entries) {
        const collapsed = new Array(entries.length).fill(false);

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!bareStructuralRole(entry.text)) continue;

            let children = 0;
            for (let j = i + 1; j < entries.length && entries[j].depth > entry.depth; j++) {
                if (entries[j].depth === entry.depth + 1) {
                    children += 1;
                    if (children > 1) break;
                }
            }

            if (children === 1) collapsed[i] = true;
        }

        const out = [];
        const collapsedDepths = [];

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];

            while (collapsedDepths.length &&
                entry.depth <= collapsedDepths[collapsedDepths.length - 1]) {
                collapsedDepths.pop();
            }

            if (collapsed[i]) {
                collapsedDepths.push(entry.depth);
                continue;
            }

            out.push({
                ...entry,
                depth: Math.max(0, entry.depth - collapsedDepths.length),
            });
        }

        return out;
    }

    // ── Snapshot budget: keep the page chrome from eating the content ─────
    // Huge pages (search results, dashboards) put dozens of nav/header/footer
    // links before the content.  When a caller supplies a character budget,
    // shorten those landmark subtrees so the budget reaches the page body.
    // Main content is never collapsed; nav/header/footer stay reachable with a
    // scoped snapshot.
    const COLLAPSIBLE_LANDMARKS = new Set([
        "navigation", "banner", "contentinfo", "complementary",
    ]);
    const LANDMARK_KEEP_LINES = 12;

    // The note tells the caller how to inspect what was collapsed, so map the
    // role back to a CSS selector the snapshot resolver understands.
    const LANDMARK_SELECTOR = {
        navigation: "nav",
        banner: "header",
        contentinfo: "footer",
        complementary: "aside",
    };

    function treeCost(entries) {
        let chars = 0;
        for (const entry of entries) {
            chars += (entry.text || "").length + Math.max(0, entry.depth) * 2 + 1;
        }
        return chars;
    }

    function collapseLandmarks(entries, maxChars) {
        const budget = Number(maxChars);
        if (!Number.isFinite(budget) || budget <= 0) return { entries, collapsed: 0 };
        if (treeCost(entries) <= budget) return { entries, collapsed: 0 };

        // Entries carry the innermost landmark they belong to, so a run of
        // consecutive entries with the same landmark is one trimmable block.
        const ranges = [];
        for (let i = 0; i < entries.length; i += 1) {
            const role = entries[i].landmark;
            if (!COLLAPSIBLE_LANDMARKS.has(role)) continue;

            let end = i + 1;
            while (end < entries.length && entries[end].landmark === role) end += 1;
            if (end - i > LANDMARK_KEEP_LINES) ranges.push({ start: i, end, role });
            i = end - 1;
        }

        // Free budget from the largest landmarks first.
        ranges.sort((a, b) => (b.end - b.start) - (a.end - a.start));

        const dropped = new Set();
        const summaries = new Map();
        let collapsed = 0;
        let cost = treeCost(entries);

        for (const range of ranges) {
            if (cost <= budget) break;

            const keepUntil = range.start + LANDMARK_KEEP_LINES;
            const removed = range.end - keepUntil;
            if (removed <= 0) continue;

            let removedCost = 0;
            for (let i = keepUntil; i < range.end; i += 1) {
                dropped.add(i);
                removedCost += (entries[i].text || "").length +
                    Math.max(0, entries[i].depth) * 2 + 1;
            }
            collapsed += removed;

            const selector = LANDMARK_SELECTOR[range.role] || range.role;
            const summary =
                `... ${removed} more ${range.role} items omitted ` +
                `(page is large; pass selector="${selector}" to inspect)`;
            const summaryEntry = {
                depth: entries[range.start].depth + 1,
                role: "note",
                text: `- note ${truncate(summary, 200)}`,
            };
            summaries.set(keepUntil, summaryEntry);
            cost += treeCost([summaryEntry]) - removedCost;
        }

        if (!dropped.size) return { entries, collapsed: 0 };

        const out = [];
        for (let i = 0; i < entries.length; i += 1) {
            const summary = summaries.get(i);
            if (summary) out.push(summary);
            if (!dropped.has(i)) out.push(entries[i]);
        }

        return { entries: out, collapsed };
    }

    function takeSnapshot(options = {}) {
        const opts = {
            selector: options.selector == null ? null : options.selector,
            interactive: !!options.interactive,
            compact: !!options.compact,
            urls: !!options.urls,
            maxDepth: options.maxDepth == null ? Infinity : Number(options.maxDepth),
            // Caller-supplied character budget for the rendered tree.  A
            // scoped snapshot is already focused, so only apply it unscoped.
            maxChars: options.maxChars == null ? null : Number(options.maxChars),
            // Internal snapshots (screenshot annotation passes) must not
            // change the ref baseline used by removedRefs.
            internal: options.internal === true,
        };

        snapshotSeq += 1;
        const ctx = makeCtx(opts);
        ctx.entries = [];

        let root = document.body || document.documentElement;
        let includeRoot = false;

        if (opts.selector) {
            root = resolveElement(opts.selector, { recoverFreshRefs: true });
            if (!root) throw new Error(`Snapshot selector not found: ${opts.selector}`);
            includeRoot = true;
        }

        if (root) {
            if (includeRoot) {
                walkElement(root, 0, 0, "", ctx);
            } else {
                walkChildren(root, 1, 0, "", ctx);
            }
        }

        const pruned = pruneEntries(ctx.entries);
        const compacted = opts.compact ? pruneEntries(compactEntries(pruned)) : pruned;
        const limited = opts.selector
            ? { entries: compacted, collapsed: 0 }
            : collapseLandmarks(compacted, opts.maxChars);
        const entries = limited.entries;
        const tree = entries.map(entry => `${"  ".repeat(Math.max(0, entry.depth))}${entry.text}`).join("\n");

        const refs = ctx.order.map(ref => {
            const entry = refToEntry.get(ref);
            const el = entry && entry.weakEl && typeof entry.weakEl.deref === "function"
                ? entry.weakEl.deref()
                : null;

            return {
                ref,
                role: entry ? entry.role : null,
                name: entry ? entry.name : null,
                nth: entry ? entry.nth : null,
                tag: el ? el.localName : null,
            };
        });

        const removedRefs = [...previousSnapshotRefs].filter(ref => {
            if (ctx.seen.has(ref)) return false;

            // A selector-scoped snapshot only speaks about its subtree.  Refs
            // outside the scope were not removed; they simply were not walked.
            if (root && opts.selector) {
                const entry = refToEntry.get(ref);
                const el = entry && entry.weakEl && typeof entry.weakEl.deref === "function"
                    ? entry.weakEl.deref()
                    : null;
                if (!el || !containsDeep(root, el)) return false;
            }

            return true;
        });

        // Update the baseline for every real full snapshot, interactive or
        // not.  Scoped snapshots cannot replace the global baseline, and
        // internal annotation passes must not mutate it at all.
        if (!opts.internal && !opts.selector) {
            previousSnapshotRefs = new Set(ctx.seen);
        }

        return {
            tree,
            refs,
            removedRefs,
            url: location.href,
            title: document.title,
            interactive: opts.interactive,
            compact: opts.compact,
            urls: opts.urls,
            selector: opts.selector,
            count: refs.length,
            landmarksCollapsed: limited.collapsed,
        };
    }

    // ── Frame settling ───────────────────────────────────────────────────
    // MyChart reports the outer document as complete while its iframe is
    // still being populated.  Waiting briefly here keeps the first snapshot
    // or read after navigation from observing an empty frame.
    const FRAME_SETTLE_TIMEOUT_MS = 1500;
    const FRAME_SETTLE_INTERVAL_MS = 75;

    // Google web apps keep a permanent 0x0 `/_/bscframe` iframe whose <body>
    // is always empty.  Treating that as "still loading" stalls every
    // snapshot/read for the full settle timeout.
    function isFrameVisible(frame) {
        if (!frame || !frame.isConnected) return false;
        if (frame.hasAttribute("hidden") || frame.getAttribute("aria-hidden") === "true") return false;

        const src = frame.getAttribute("src") || "";
        if (/\/_\/bscframe\b/i.test(src)) return false;

        try {
            const style = windowFor(frame).getComputedStyle(frame);
            if (style && (style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse")) {
                return false;
            }
        } catch {
            // Ignore style lookup errors.
        }

        const rect = frame.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
    }

    function collectFrameDocs(root, out = [], depth = 0) {
        if (!root || depth > 5 || !root.querySelectorAll) return out;

        let frames = [];
        try {
            frames = root.querySelectorAll("iframe, frame");
        } catch {
            return out;
        }

        for (const frame of frames) {
            let doc = null;
            try {
                doc = frame.contentDocument;
            } catch {
                doc = null;
            }

            // Cross-origin frames cannot be inspected and are never waited on.
            if (!doc) continue;
            out.push({ frame, doc });
            collectFrameDocs(doc, out, depth + 1);
        }

        return out;
    }

    // Pass only a window index path across worlds. The isolated script
    // resolves the WindowProxy through Firefox, even for identical URLs.
    function frameChildren() {
        const frames = [];
        forEachElement(document, el => {
            if (!["iframe", "frame"].includes(el.localName) || !isFrameVisible(el)) return;
            try { if (el.contentDocument) return; } catch { /* cross-origin */ }
            const path = [];
            let node = el;
            while (node) {
                const owner = node.ownerDocument.defaultView;
                if (!isFrameVisible(node) || !node.contentWindow) return;
                let index = 0;
                while (index < owner.length && owner[index] !== node.contentWindow) index++;
                if (index === owner.length) return;
                path.unshift(index);
                if (owner === window) break;
                node = owner.frameElement;
                if (!node) return;
            }
            const rect = topLevelRect(el);
            const ref = ensureRef(el, { role: "Iframe", name: el.title || el.name || "" });
            frames.push({ ref, path, src: el.src, name: el.name, title: el.title,
                rect: { x: rect.left + el.clientLeft, y: rect.top + el.clientTop,
                    width: el.clientWidth, height: el.clientHeight } });
        });
        return { frames };
    }

    function frameBodyHasContent(doc) {
        const body = doc && doc.body;
        if (!body) return false;

        for (const node of body.childNodes) {
            if (node.nodeType === 3) {
                if (normalizeText(node.nodeValue)) return true;
                continue;
            }

            if (node.nodeType !== 1) continue;

            // Bootstrap/redirect stubs often contain only scripts until they
            // inject the real frame body; those do not count as content.
            if (node.localName === "script" ||
                node.localName === "style" ||
                node.localName === "template" ||
                node.localName === "noscript" ||
                node.localName === "meta" ||
                node.localName === "link") {
                continue;
            }

            return true;
        }

        return false;
    }

    // Angular-style apps finish `readyState === "complete"` while their data
    // XHR is still in flight: a static header is already in the frame body and
    // a spinner is still visible.  Treat a visible busy indicator as pending
    // so the first snapshot/read waits for the async render.
    const FRAME_BUSY_SELECTOR = [
        '[aria-busy="true"]',
        '[role="progressbar"]:not([aria-valuenow]):not([value])',
        '[class*="spinner" i]',
        '[class*="loading" i]',
        "kp-spinner",
    ].join(", ");

    const FRAME_STATUS_SELECTOR = '[role="status"], [aria-live], [aria-busy="true"]';
    const FRAME_SCAN_LIMIT = 800;

    // isVisibleNow() accepts any non-zero box, but Kaiser leaves empty
    // full-width `loading-indicator` containers in the DOM (width > 0,
    // height === 0) after rendering.  A busy indicator must actually paint a
    // box, so require both dimensions and skip fully transparent elements.
    function isBusyIndicatorVisible(el, ctx) {
        if (!el || !el.isConnected) return false;

        const style = styleOf(el, ctx || makeCtx());
        if (style) {
            if (isUnrendered(style) || style.display === "none" ||
                style.visibility === "hidden" || style.visibility === "collapse" ||
                (style.opacity !== "" && Number(style.opacity) === 0)) {
                return false;
            }
        }

        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function isLoadingStatusText(el) {
        if (!el || !el.getAttribute) return false;
        if (el.getAttribute("aria-busy") === "true") return true;

        const text = normalizeText(el.textContent || "").toLowerCase();
        if (!text) return false;
        if (!/^(loading|please wait|processing)\b/.test(text)) return false;
        return !/\b(error|failed|complete|done|loaded)\b/.test(text);
    }

    // Scan open shadow roots too: Angular/Stencil apps often put the spinner
    // inside a custom element whose light DOM contains only the static shell.
    // Skip iframes here because collectFrameDocs() + frameIsPending() already
    // inspects every visible same-origin frame while skipping hidden ones.
    function frameHasVisibleBusy(doc) {
        if (!doc) return false;

        const ctx = makeCtx();
        let scanned = 0;
        let busy = false;

        forEachElement(doc, el => {
            if (busy) return false;
            if (++scanned > FRAME_SCAN_LIMIT) return false;

            let isBusy = false;
            try {
                isBusy = el.matches(FRAME_BUSY_SELECTOR);
            } catch {
                isBusy = false;
            }

            if (isBusy && isBusyIndicatorVisible(el, ctx)) {
                busy = true;
                return false;
            }

            let isStatus = false;
            try {
                isStatus = el.matches(FRAME_STATUS_SELECTOR);
            } catch {
                isStatus = false;
            }

            if (isStatus && isBusyIndicatorVisible(el, ctx) && isLoadingStatusText(el)) {
                busy = true;
                return false;
            }

            return undefined;
        }, 0, { includeFrames: false });

        return busy;
    }

    function frameIsPending(frame, doc) {
        if (!doc) return false;

        // Hidden/zero-size utility frames never receive visible content and
        // must not hold snapshots or reads open.
        if (!isFrameVisible(frame)) return false;

        if (doc.readyState !== "complete") return true;

        const body = doc.body;
        if (!body) return true;

        // Some shells finish loading first and inject the frame body later,
        // so an empty body with a src still counts as pending.
        const src = frame.getAttribute("src") || frame.getAttribute("srcdoc") || "";
        if (src && !frameBodyHasContent(doc)) return true;

        return frameHasVisibleBusy(doc);
    }

    function pendingFrameCount() {
        let pending = 0;
        for (const entry of collectFrameDocs(document)) {
            if (frameIsPending(entry.frame, entry.doc)) pending += 1;
        }
        return pending;
    }

    function hasVisibleLoadingStatus(doc) {
        if (!doc || !doc.querySelectorAll) return false;
        let nodes = [];
        try {
            nodes = doc.querySelectorAll(FRAME_STATUS_SELECTOR);
        } catch {
            return false;
        }
        const ctx = makeCtx();
        for (const el of nodes) {
            if (isBusyIndicatorVisible(el, ctx) && isLoadingStatusText(el)) return true;
        }
        return false;
    }

    function frameStatus() {
        let frameCount = 0;
        let pendingFrames = 0;

        for (const entry of collectFrameDocs(document)) {
            frameCount += 1;
            if (frameIsPending(entry.frame, entry.doc)) pendingFrames += 1;
        }

        return {
            ok: true,
            frameCount,
            pendingFrames,
            url: location.href,
        };
    }

    async function settleFrames(timeoutMs = FRAME_SETTLE_TIMEOUT_MS) {
        if (!timeoutMs) return true;

        const hasFrames = collectFrameDocs(document).length > 0;
        const stillBusy = () => pendingFrameCount() > 0 ||
            (hasFrames && hasVisibleLoadingStatus(document));

        if (!stillBusy()) return true;

        const deadline = Date.now() + timeoutMs;

        while (Date.now() < deadline) {
            await sleep(FRAME_SETTLE_INTERVAL_MS);
            if (!stillBusy()) return true;
        }

        return false;
    }

    // ── Live DOM serialization for browser_read ──────────────────────────
    // Runs in the MAIN world so same-origin frame documents are reachable
    // exactly as the page sees them.  Open shadow roots and same-origin
    // iframes are expanded into plain wrappers (an <iframe> cannot carry
    // child markup through the HTML parser), and invisible subtrees are
    // dropped so cookie modals and loading spinners do not pollute reads.
    const READ_SKIP_TAGS = new Set([
        "script", "style", "noscript", "template", "head", "meta", "link",
        "title", "base", "param", "source", "track", "wbr", "object", "embed", "svg", "canvas", "orange-palette",
    ]);

    const READ_MAX_CHARS = 6_000_000;

    function escapeReadText(value) {
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    function escapeReadAttribute(value) {
        return escapeReadText(value).replace(/"/g, "&quot;");
    }

    function isReadHidden(el) {
        if (el.hasAttribute("hidden")) return true;
        if (el.getAttribute("aria-hidden") === "true") return true;

        // OneTrust's consent shell is injected on MyChart pages and stays in
        // the DOM (hidden by its own CSS) long after consent is recorded.
        if (el.id && /^onetrust/i.test(el.id)) return true;
        if (el.classList) {
            for (const token of el.classList) {
                if (/onetrust/i.test(token)) return true;
            }
        }

        let style = null;
        try {
            style = getComputedStyle(el);
        } catch {
            return false;
        }

        if (!style) return false;
        return style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse";
    }

    function serializeReadDom() {
        let chars = 0;
        let truncated = false;

        const serializeChildren = root => {
            let html = "";
            const children = root ? root.childNodes : [];
            for (let i = 0; i < children.length; i++) {
                html += serializeNode(children[i]);
                if (truncated) break;
            }
            return html;
        };

        const serializeNode = node => {
            if (chars > READ_MAX_CHARS) {
                truncated = true;
                return "";
            }

            if (node.nodeType === 3) {
                const text = node.nodeValue || "";
                chars += text.length;
                return escapeReadText(text);
            }

            if (node.nodeType !== 1) return "";

            const tag = node.localName;
            if (!tag || READ_SKIP_TAGS.has(tag)) return "";
            if (isReadHidden(node)) return "";

            // An open shadow root replaces the light DOM in the rendered
            // tree, so serialize it instead of the host's own children.
            if (node.shadowRoot) {
                chars += 32;
                return `<div data-agent-shadow="${escapeReadAttribute(tag)}">${serializeChildren(node.shadowRoot)}</div>`;
            }

            if (tag === "iframe" || tag === "frame") {
                let doc;
                try {
                    doc = node.contentDocument;
                } catch {
                    // Cross-origin access can throw or return null.
                }
                if (!doc && isFrameVisible(node)) {
                    const ref = ensureRef(node, { role: "Iframe", name: node.title || "" });
                    chars += 32;
                    return `<!--agent-frame:${ref}-->`;
                }
                const inner = doc?.body ? serializeChildren(doc.body) : "";
                if (!inner) return "";
                chars += 32;
                return `<div data-agent-frame="${escapeReadAttribute(node.getAttribute("title") || node.getAttribute("src") || "")}">${inner}</div>`;
            }

            // <slot> renders its assigned nodes, not its fallback children.
            if (tag === "slot" && typeof node.assignedNodes === "function") {
                const assigned = node.assignedNodes({ flatten: true });
                return assigned.length ? serializeChildren({ childNodes: assigned }) : serializeChildren(node);
            }

            let html = `<${tag}`;
            for (const attr of node.attributes) {
                // Child documents can have a different origin or <base>.
                let value = attr.value;
                if (value && (attr.name === "href" || attr.name === "src")) {
                    try {
                        value = new URL(value, node.baseURI).href;
                    } catch {
                        // Retain unparseable attributes.
                    }
                }
                html += ` ${attr.name}="${escapeReadAttribute(value)}"`;
            }
            html += ">";

            chars += html.length;
            html += serializeChildren(node);
            html += `</${tag}>`;
            return html;
        };

        const root = document.documentElement;
        const status = frameStatus();
        return {
            html: root ? serializeNode(root) : "",
            title: document.title,
            url: location.href,
            truncated,
            frameCount: status.frameCount,
            pendingFrames: status.pendingFrames,
        };
    }

    // ── Actionability, scrolling & blocker hit-tests ─────────────────────
    function scrollIntoViewForHitTest(el) {
        let rect = el.getBoundingClientRect();
        const view = windowFor(el);

        const outside = rect.bottom < 0 || rect.top > view.innerHeight ||
            rect.right < 0 || rect.left > view.innerWidth;

        if (outside && (rect.width || rect.height) && typeof el.scrollIntoView === "function") {
            try {
                el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            } catch {
                try {
                    el.scrollIntoView({ block: "center", inline: "center" });
                } catch {
                    el.scrollIntoView();
                }
            }
            rect = el.getBoundingClientRect();
        }

        // The element can be inside the visible part of its frame while the
        // frame itself is scrolled out of the top-level viewport.  Scroll the
        // top document as well, then recompute the local rect.
        const top = topLevelRect(el);
        const topOutside = top.bottom < 0 || top.top > window.innerHeight ||
            top.right < 0 || top.left > window.innerWidth;

        if (topOutside && (top.width || top.height)) {
            try {
                window.scrollBy({
                    left: top.left + top.width / 2 - window.innerWidth / 2,
                    top: top.top + top.height / 2 - window.innerHeight / 2,
                    behavior: "instant",
                });
            } catch {
                window.scrollBy(
                    top.left + top.width / 2 - window.innerWidth / 2,
                    top.top + top.height / 2 - window.innerHeight / 2
                );
            }
            rect = el.getBoundingClientRect();
        }

        return rect;
    }

    function deepHit(doc, x, y, depth = 0) {
        if (!doc || typeof doc.elementFromPoint !== "function" || depth > 4) return null;

        let el = null;
        try {
            el = doc.elementFromPoint(x, y);
        } catch {
            return null;
        }

        let guard = 0;
        while (el && el.shadowRoot && guard++ < 64) {
            let inner = null;
            try {
                inner = el.shadowRoot.elementFromPoint(x, y);
            } catch {
                break;
            }
            if (!inner || inner === el) break;
            el = inner;
        }

        if (el && (el.localName === "iframe" || el.localName === "frame") && el.contentDocument) {
            try {
                const rect = el.getBoundingClientRect();
                const inner = deepHit(
                    el.contentDocument,
                    x - rect.left - (el.clientLeft || 0),
                    y - rect.top - (el.clientTop || 0),
                    depth + 1
                );
                if (inner) return inner;
            } catch {
                // Cross-origin frame.
            }
        }

        return el;
    }

    function blockerAt(el, x, y) {
        // Hit-test from the top-level document so a dialog/banner covering the
        // iframe (or any ancestor frame) is seen.  Without the coordinate
        // translation, an element inside a frame was checked only against the
        // frame's own local stack.
        const point = topLevelPoint(el, x, y);
        const hit = deepHit(document, point.x, point.y);
        if (!hit) return null;
        if (hit === el) return null;
        if (containsDeep(el, hit)) return null;
        if (containsDeep(hit, el)) return null;

        // A click point inside a same-origin frame belongs to the Iframe target.
        try {
            if ((el.localName === "iframe" || el.localName === "frame") &&
                hit.ownerDocument === el.contentDocument) {
                return null;
            }
        } catch {
            // Cross-origin frame.
        }

        const hitLabel = hit.closest ? hit.closest("label") : null;
        const ownLabel = el.closest ? el.closest("label") : null;

        if (hitLabel && (hitLabel === el || hitLabel === ownLabel || hitLabel.control === el)) return null;
        if (ownLabel && ownLabel.control === hit) return null;

        return hit;
    }

    function assertActionable(el, options = {}, targetLabel = "") {
        if (!el || el.nodeType !== 1) throw new Error("Target is not an element");
        if (!el.isConnected) {
            throw new Error(
                `Element '${targetLabel || describeElement(el)}' is not attached to the DOM (stale ref).` +
                " Run snapshot again."
            );
        }

        const rect = scrollIntoViewForHitTest(el);
        const style = styleOf(el, makeCtx());
        const force = options.force === true;

        if (!force) {
            if ((rect.width <= 0 && rect.height <= 0) ||
                (style && (style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none"))) {
                throw new Error(`Element '${targetLabel || describeElement(el)}' is not visible`);
            }

            let disabled = false;
            try {
                disabled = el.disabled === true || (!!el.matches && el.matches(":disabled"));
            } catch {
                disabled = el.disabled === true;
            }

            if (disabled || el.getAttribute("aria-disabled") === "true") {
                throw new Error(`Element '${targetLabel || describeElement(el)}' is disabled`);
            }
        }

        const cx = rect.width ? rect.left + rect.width / 2 : rect.left;
        const cy = rect.height ? rect.top + rect.height / 2 : rect.top;

        if (!force) {
            const blocker = blockerAt(el, cx, cy);
            if (blocker) {
                throw new Error(
                    `Element '${targetLabel || describeElement(el)}' is covered by <${describeElement(blocker)}>` +
                    ` at (${Math.round(cx)}, ${Math.round(cy)}). Dismiss or interact with the covering element first` +
                    " (dialog, banner, or sticky header), or pass { force: true }."
                );
            }
        }

        return { x: cx, y: cy };
    }

    // ── Key chords ───────────────────────────────────────────────────────
    function parseKeyChord(chord) {
        const parts = String(chord || "").split("+").map(part => part.trim()).filter(Boolean);
        if (!parts.length) throw new Error("Empty key chord");

        const key = parts.pop();
        const modifiers = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };

        for (const part of parts) {
            switch (part.toLowerCase()) {
                case "control":
                case "ctrl":
                    modifiers.ctrlKey = true;
                    break;
                case "meta":
                case "cmd":
                case "command":
                case "super":
                    modifiers.metaKey = true;
                    break;
                case "alt":
                case "option":
                    modifiers.altKey = true;
                    break;
                case "shift":
                    modifiers.shiftKey = true;
                    break;
                default:
                    throw new Error(`Unknown key chord modifier: ${part}`);
            }
        }

        return { key, modifiers };
    }

    function pressChord(input, chord, options = {}) {
        const el = requireElement(input);
        const { key, modifiers } = parseKeyChord(chord);
        const doc = documentFor(el);

        if (BASE && BASE.focus && doc.activeElement !== el && isFocusable(el)) BASE.focus(el);

        const modifierKeys = [];
        if (modifiers.ctrlKey) modifierKeys.push("Control");
        if (modifiers.metaKey) modifierKeys.push("Meta");
        if (modifiers.altKey) modifierKeys.push("Alt");
        if (modifiers.shiftKey) modifierKeys.push("Shift");

        for (const modifier of modifierKeys) BASE.keydown(el, modifier, {});

        const chordOptions = { ...options, ...modifiers };
        const combo = modifiers.ctrlKey || modifiers.metaKey;
        let handled = false;

        if (combo && key.toLowerCase() === "a" && isEditableElement(el)) {
            const keydown = BASE.keydown(el, key, chordOptions);
            if (!keydown.defaultPrevented) {
                handled = BASE.selectText ? BASE.selectText(el) : false;
            }
            BASE.keyup(el, key, chordOptions);
        } else if (combo || modifiers.altKey) {
            BASE.keydown(el, key, chordOptions);
            BASE.keyup(el, key, chordOptions);
            handled = true;
        } else {
            handled = BASE.press(el, key, chordOptions);
        }

        for (const modifier of modifierKeys.reverse()) BASE.keyup(el, modifier, {});

        return { ok: true, chord, key, modifiers, handled: !!handled };
    }

    // ── Human / interpolated mouse movement ──────────────────────────────
    function smoothstep(t) {
        return t * t * (3 - 2 * t);
    }

    function mulberry32(seed) {
        let a = seed >>> 0;
        return () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    async function moveMouse(x, y, options = {}) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            throw new Error("moveMouse requires finite x/y coordinates");
        }

        const mode = options.mode || "instant";
        const start = currentMouse || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        const dx = x - start.x;
        const dy = y - start.y;
        const distance = Math.hypot(dx, dy);

        const duration = Math.max(0, Number(options.duration) ||
            (mode === "instant" ? 0 : mode === "human" ? 600 : 300));

        const dispatchAt = (px, py) => {
            const hit = deepHit(document, px, py) || document.body;
            if (!hit || !BASE) return;
            BASE.mousemove(hit, px, py);
        };

        let steps = 0;

        if (mode !== "instant" && duration > 0 && distance > 1) {
            steps = Math.max(2, Math.min(240, Math.round(duration / 16)));
            const random = mulberry32(Number(options.seed) || 1);
            const bend = mode === "human"
                ? (random() * 2 - 1) * Math.min(120, distance * 0.25)
                : 0;
            const perpX = distance ? -dy / distance : 0;
            const perpY = distance ? dx / distance : 0;

            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                const eased = smoothstep(t);
                const offset = bend * Math.sin(Math.PI * t);

                dispatchAt(start.x + dx * eased + perpX * offset, start.y + dy * eased + perpY * offset);

                if (duration / steps > 0) await sleep(duration / steps);
            }
        } else {
            dispatchAt(x, y);
        }

        currentMouse = { x, y };
        return { ok: true, mode, steps, from: start, to: { x, y } };
    }

    // ── Waits ────────────────────────────────────────────────────────────
    function nextTick(timeoutMs = 100) {
        return new Promise(resolve => {
            let done = false;
            let observer = null;
            let timer = null;

            const finish = () => {
                if (done) return;
                done = true;
                if (observer) {
                    try {
                        observer.disconnect();
                    } catch {
                        // Ignore.
                    }
                }
                if (timer) clearTimeout(timer);
                resolve();
            };

            try {
                observer = new MutationObserver(finish);
                observer.observe(document.documentElement, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    characterData: true,
                });
            } catch {
                observer = null;
            }

            if (typeof requestAnimationFrame === "function") requestAnimationFrame(finish);
            timer = setTimeout(finish, timeoutMs);
        });
    }

    function isVisibleNow(el) {
        if (!el || !el.isConnected) return false;
        if (el.hasAttribute && el.hasAttribute("hidden")) return false;
        const style = styleOf(el, makeCtx());
        if (style && (
            isUnrendered(style) ||
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            (style.opacity !== "" && Number(style.opacity) === 0)
        )) {
            return false;
        }
        const rect = el.getBoundingClientRect();
        return !(rect.width <= 0 && rect.height <= 0);
    }

    async function waitFor(params = {}) {
        const rawTimeout = params.timeout ?? params.timeoutMs;
        const timeout = Math.max(0, Number(rawTimeout == null ? 10000 : rawTimeout));
        const state = params.state || "visible";
        const started = Date.now();

        // `browser_wait({ timeoutMs })` with no selector/text/fn means "give
        // the page this long to make progress".  It deliberately does not
        // inspect the DOM: guessing whether an arbitrary top-level document
        // is "still loading" from tags/class names stalls sites that render
        // their main view with plain divs.
        if (params.selector == null && params.text == null && typeof params.fn !== "function") {
            const delayMs = rawTimeout == null ? 2000 : Math.min(timeout, 10000);
            await sleep(delayMs);
            return { ok: true, state: "elapsed", waited: Date.now() - started };
        }

        const wantsGone = state === "hidden" || state === "detached";

        // Re-resolve on every poll.  SPAs replace nodes, so caching the element
        // found at t=0 made `wait` resolve in 0ms against a detached node (or
        // never resolve at all once a matching node was re-rendered).
        const currentElements = () => {
            if (params.selector == null) return [];
            try {
                const raw = String(params.selector).trim();
                if (parseRef(raw) || raw.startsWith("xpath=")) {
                    const single = resolveElement(raw);
                    return single && single.isConnected ? [single] : [];
                }
                return querySelectorAllDeep(raw).filter(el => el && el.isConnected);
            } catch {
                return [];
            }
        };

        const check = () => {
            if (typeof params.fn === "function") return !!params.fn();

            if (params.text != null) {
                const matches = params.selector != null ? currentElements() : [];
                if (params.selector != null && !matches.length) return wantsGone;

                const needle = normalizeText(params.text);
                const hasText = el => visibleText(el, makeCtx(), {
                    maxLength: WAIT_TEXT_MAX_LENGTH,
                    maxNodes: WAIT_TEXT_MAX_NODES,
                }).includes(needle);

                const present = params.selector != null
                    ? matches.some(hasText)
                    : hasText(document.body);
                // state=hidden/detached waits for the text to disappear.
                return wantsGone ? !present : present;
            }

            if (params.selector != null) {
                const matches = currentElements();

                switch (state) {
                    case "attached":
                        return matches.length > 0;
                    case "detached":
                        return matches.length === 0;
                    case "hidden":
                        return matches.every(el => !isVisibleNow(el));
                    case "visible":
                    default:
                        return matches.some(el => isVisibleNow(el));
                }
            }

            return true;
        };

        while (true) {
            let satisfied = false;
            try {
                satisfied = check();
            } catch {
                satisfied = false;
            }

            if (satisfied) {
                return { ok: true, state, waited: Date.now() - started };
            }

            if (Date.now() - started >= timeout) {
                let hint = "";
                try {
                    const headings = querySelectorAllDeep("h1, h2, h3, [role='heading']")
                        .filter(el => isVisibleNow(el))
                        .map(el => truncate(normalizeText(el.textContent), 80))
                        .filter(Boolean)
                        .slice(0, 5);
                    const buttons = querySelectorAllDeep("button, [role='button'], input[type='submit'], input[type='button']")
                        .filter(el => isVisibleNow(el))
                        .map(el => truncate(normalizeText(el.textContent || el.value || (el.getAttribute && el.getAttribute("aria-label")) || ""), 50))
                        .filter(Boolean)
                        .slice(0, 6);

                    const details = [];
                    if (document.title) details.push(`title=${JSON.stringify(truncate(document.title, 80))}`);
                    if (headings.length) details.push(`visibleHeadings=${JSON.stringify(headings)}`);
                    if (buttons.length) details.push(`visibleButtons=${JSON.stringify(buttons)}`);

                    if (details.length) {
                        hint = ` Page has rendered content (${details.join(", ")}) — run browser_snapshot or browser_read to inspect and continue.`;
                    }
                } catch {
                    hint = "";
                }

                throw new Error(
                    `wait() timed out after ${timeout}ms (state=${state}` +
                    `${params.selector != null ? `, selector=${params.selector}` : ""}` +
                    `${params.text != null ? `, text=${JSON.stringify(params.text)}` : ""}).` +
                    hint
                );
            }

            await nextTick(100);
        }
    }

    // ── Semantic locators ────────────────────────────────────────────────
    function matchesText(actual, expected, exact) {
        const a = normalizeText(actual);
        const b = normalizeText(expected);
        return exact ? a === b : a.includes(b);
    }

    function getByRole(role, options = {}) {
        if (!role) throw new Error("getByRole requires a role");
        const exact = options.exact !== false;
        const ctx = makeCtx();
        const matches = [];

        forEachElement(document, el => {
            if (getRole(el, ctx) !== role) return;
            if (options.name != null) {
                const name = computeAccessibleName(el, role, ctx);
                if (!matchesText(name, options.name, exact)) return;
            }
            matches.push(el);
        });

        return matches;
    }

    function getByText(text, options = {}) {
        if (text == null) throw new Error("getByText requires text");
        const exact = options.exact !== false;
        const candidates = [];

        forEachElement(document, el => {
            const value = normalizeText(el.textContent);
            if (!value) return;
            if (!matchesText(value, text, exact)) return;
            candidates.push({ el, value });
        });

        // Prefer the deepest element with the matching text.
        return candidates
            .filter(({ el, value }) => {
                const parent = el.parentElement;
                return !parent || normalizeText(parent.textContent) !== value;
            })
            .map(candidate => candidate.el);
    }

    function controlLabels(el) {
        const labels = [];
        if (el.labels && el.labels.length) labels.push(...Array.from(el.labels));
        const wrapping = nearestLabel(el);
        if (wrapping && !labels.includes(wrapping)) labels.push(wrapping);
        return labels;
    }

    function getByLabel(label, options = {}) {
        if (label == null) throw new Error("getByLabel requires a label");
        const exact = options.exact !== false;
        const ctx = makeCtx();
        const matches = [];

        forEachElement(document, el => {
            if (!isFormControl(el) && !isFocusable(el)) return;

            const texts = [];
            const ariaLabel = el.getAttribute("aria-label");
            if (ariaLabel) texts.push(ariaLabel);

            for (const node of controlLabels(el)) texts.push(visibleText(node, ctx));

            const labelledby = el.getAttribute("aria-labelledby");
            if (labelledby) {
                const root = el.getRootNode ? el.getRootNode() : el.ownerDocument;
                for (const id of labelledby.trim().split(/\s+/)) {
                    const referenced = root && typeof root.getElementById === "function"
                        ? root.getElementById(id)
                        : null;
                    if (referenced) texts.push(visibleText(referenced, ctx));
                }
            }

            if (!texts.length) return;
            if (texts.some(value => matchesText(value, label, exact))) matches.push(el);
        });

        return matches;
    }

    function getByAttribute(attribute, value, options = {}) {
        if (value == null) throw new Error(`getByAttribute requires a value for ${attribute}`);
        const exact = options.exact !== false;
        const matches = [];

        // Query through forEachElement so open shadow roots and same-origin
        // iframes are searched too (document.querySelectorAll only sees the
        // top-level light DOM).
        forEachElement(document, el => {
            const actual = el.getAttribute ? el.getAttribute(attribute) : null;
            if (actual != null && matchesText(actual, value, exact)) matches.push(el);
        });

        return matches;
    }

    function getByPlaceholder(text, options = {}) {
        return getByAttribute("placeholder", text, options);
    }

    function getByAltText(text, options = {}) {
        return getByAttribute("alt", text, options);
    }

    function getByTitle(text, options = {}) {
        return getByAttribute("title", text, options);
    }

    function getByTestId(id, options = {}) {
        if (id == null) throw new Error("getByTestId requires an id");
        const exact = options.exact !== false;
        const matches = [];
        const attributes = ["data-testid", "data-test-id", "data-test", "test-id"];

        forEachElement(document, el => {
            if (!el.getAttribute) return;

            for (const attribute of attributes) {
                const actual = el.getAttribute(attribute);
                if (actual != null && matchesText(actual, id, exact)) {
                    matches.push(el);
                    break;
                }
            }
        });

        return matches;
    }

    function locate(params = {}) {
        const by = String(params.by || params.strategy || "role").toLowerCase();
        const exact = params.exact !== false;

        let matches = [];

        switch (by) {
            case "role":
                if (!params.role) throw new Error("locate(role) requires a role");
                matches = getByRole(params.role, { name: params.name, exact });
                break;
            case "text":
                matches = getByText(params.text, { exact });
                break;
            case "label":
                matches = getByLabel(params.label, { exact });
                break;
            case "placeholder":
                matches = getByPlaceholder(params.placeholder, { exact });
                break;
            case "alt":
            case "alttext":
                matches = getByAltText(params.alt ?? params.text, { exact });
                break;
            case "title":
                matches = getByTitle(params.title, { exact });
                break;
            case "testid":
            case "test-id":
                matches = getByTestId(params.testId ?? params.id, { exact });
                break;
            default:
                throw new Error(`Unknown locator strategy: ${by}`);
        }

        if (!matches.length) {
            throw new Error(`locate(${by}) found no matching elements`);
        }

        const el = matches[0];
        const ctx = makeCtx();
        let role = getRole(el, ctx);
        const promotion = role === "generic" ? promotionalInput(el, ctx) : null;
        if (promotion) role = promotion.role;

        const name = computeAccessibleName(el, role, ctx) || visibleText(el, ctx);
        const ref = ensureRef(el, { role, name, nth: null }, makeCtx());

        return {
            ok: true,
            ref,
            role,
            name,
            tag: el.localName,
            matches: matches.length,
        };
    }

    // ── Annotation overlays (screenshot Set-of-Mark) ─────────────────────
    function clearAnnotations() {
        const existing = document.getElementById("__agent_browser_annotations__");
        if (existing) existing.remove();
        return { ok: true, removed: !!existing };
    }

    // Map an element's client rect into the top-level viewport, adding the
    // offsets of any same-origin frame ancestors.
    function topLevelRect(el) {
        let rect = el.getBoundingClientRect();
        let doc = el.ownerDocument;
        let win = doc && doc.defaultView;
        let guard = 0;

        while (doc && doc !== document && win && win.frameElement && guard++ < 8) {
            const frame = win.frameElement;
            const frameRect = frame.getBoundingClientRect();
            const left = rect.left + frameRect.left + (frame.clientLeft || 0);
            const top = rect.top + frameRect.top + (frame.clientTop || 0);
            rect = {
                left,
                top,
                width: rect.width,
                height: rect.height,
                right: left + rect.width,
                bottom: top + rect.height,
            };
            doc = frame.ownerDocument;
            win = doc && doc.defaultView;
        }

        return rect;
    }

    // Map a point in `el`'s local viewport coordinates into the top-level
    // viewport, adding every same-origin frame offset along the way.
    function topLevelPoint(el, x, y) {
        let px = x;
        let py = y;
        let doc = el.ownerDocument;
        let win = doc && doc.defaultView;
        let guard = 0;

        while (doc && doc !== document && win && win.frameElement && guard++ < 8) {
            const frame = win.frameElement;
            const frameRect = frame.getBoundingClientRect();
            px += frameRect.left + (frame.clientLeft || 0);
            py += frameRect.top + (frame.clientTop || 0);
            doc = frame.ownerDocument;
            win = doc && doc.defaultView;
        }

        return { x: px, y: py };
    }

    function rectViewport(el) {
        const rect = topLevelRect(el);
        return {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
        };
    }

    // Padding box of `el` in viewport coordinates.  Overflow clipping applies
    // to the padding box rather than the border box.
    function paddingBoxRect(el, style) {
        const rect = el.getBoundingClientRect();
        const left = parseFloat(style.borderLeftWidth) || 0;
        const top = parseFloat(style.borderTopWidth) || 0;
        const right = parseFloat(style.borderRightWidth) || 0;
        const bottom = parseFloat(style.borderBottomWidth) || 0;

        return {
            left: rect.left + left,
            top: rect.top + top,
            right: rect.right - right,
            bottom: rect.bottom - bottom,
        };
    }

    // Intersect `rect` with every ancestor that clips overflow.  Returns null
    // when the remaining sliver is too small to be a real target: a few
    // scrolled-off pixels produced annotation boxes pinned to y = 0.
    function clippedRect(el, rect, cache) {
        let left = rect.left;
        let top = rect.top;
        let right = rect.right;
        let bottom = rect.bottom;

        const size = () => ({ left, top, right, bottom, width: right - left, height: bottom - top });

        const minW = Math.min(8, rect.width);
        const minH = Math.min(8, rect.height);
        const enoughVisible = () => {
            const width = right - left;
            const height = bottom - top;
            if (width < minW || height < minH) return false;
            // A 4px strip of a tall element is scrolled out of view, not a
            // target.  Tiny elements stay exempt so 1px rules still count.
            if (rect.height >= 16 && height / rect.height < 0.25) return false;
            if (rect.width >= 16 && width / rect.width < 0.25) return false;
            return true;
        };

        if (el.ownerDocument !== document) {
            // Frame crossing: rect is already in top-level coordinates while
            // ancestors clip in frame coordinates, so do not mix the two.
            return enoughVisible() ? size() : null;
        }

        let position = "";
        try {
            position = window.getComputedStyle(el).position || "";
        } catch {
            position = "";
        }

        // Absolutely/fixed positioned boxes escape clipping by static
        // ancestors; they are still clipped by positioned ones.
        const escapesStaticClippers = position === "absolute" || position === "fixed";

        let ancestor = el.parentElement;
        let guard = 0;

        while (ancestor && ancestor !== document.body && ancestor !== document.documentElement && guard++ < 64) {
            let record = cache.get(ancestor);

            if (record === undefined) {
                let style = null;
                try {
                    style = window.getComputedStyle(ancestor);
                } catch {
                    style = null;
                }

                if (style) {
                    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip" ||
                        style.overflowX === "scroll" || style.overflowX === "auto";
                    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip" ||
                        style.overflowY === "scroll" || style.overflowY === "auto";
                    // `display: contents` has no box, and overflow does not
                    // apply to non-replaced inline boxes, so neither clips.
                    const establishesClip = style.display !== "contents" && style.display !== "inline";

                    record = (clipsX || clipsY) && establishesClip
                        ? {
                            clipsX,
                            clipsY,
                            positioned: style.position !== "static",
                            box: paddingBoxRect(ancestor, style),
                        }
                        : null;
                } else {
                    record = null;
                }

                cache.set(ancestor, record);
            }

            if (record && !(escapesStaticClippers && !record.positioned)) {
                if (record.clipsX) {
                    left = Math.max(left, record.box.left);
                    right = Math.min(right, record.box.right);
                }
                if (record.clipsY) {
                    top = Math.max(top, record.box.top);
                    bottom = Math.min(bottom, record.box.bottom);
                }

                if (!enoughVisible()) return null;
            }

            ancestor = ancestor.parentElement;
        }

        return enoughVisible() ? size() : null;
    }

    // A generic (clickable-container) ref adds nothing when an annotated
    // interactive descendant already covers the same area.
    function wrapsAnnotatedChild(el, annotated) {
        let count = 0;

        for (const node of el.querySelectorAll("*")) {
            if (annotated.has(node)) return true;
            if (++count > 200) return false;
        }

        return false;
    }

    function renderAnnotations(selector, labels) {
        clearAnnotations();

        // Re-snapshot before drawing.  refToEntry accumulates refs across
        // snapshots, and a ref that is still connected may now sit inside a
        // collapsed/clipped subtree.  Boxes must describe the page as it is
        // right now, not as it was when the refs were first handed out.
        const snapshot = takeSnapshot({ interactive: true, selector, internal: true });

        let targetEl = null;
        if (selector != null && selector !== "") targetEl = requireElement(selector);

        const scrollX = window.scrollX;
        const scrollY = window.scrollY;
        const clipCache = new Map();
        const candidates = [];

        for (const [ref, entry] of refToEntry) {
            // Only refs produced by the snapshot taken above; everything else
            // is stale or outside the requested scope.
            if (entry.seenAt !== snapshotSeq) continue;

            const el = entry.weakEl && typeof entry.weakEl.deref === "function"
                ? entry.weakEl.deref()
                : null;

            if (!el || !el.isConnected) continue;
            if (targetEl && !(el === targetEl || containsDeep(targetEl, el))) continue;

            const rect = topLevelRect(el);
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) continue;

            const visible = clippedRect(el, rect, clipCache);
            if (!visible) continue;

            candidates.push({ ref, entry, el, rect: visible });
        }

        const annotated = new Set(candidates.map(candidate => candidate.el));
        const annotations = [];
        const host = document.createElement("div");

        host.id = "__agent_browser_annotations__";
        host.setAttribute("aria-hidden", "true");
        host.style.cssText =
            "position:absolute;top:0;left:0;width:0;height:0;overflow:visible;" +
            "z-index:2147483647;pointer-events:none;";

        for (const { ref, entry, el, rect } of candidates) {
            if (entry.role === "generic" && wrapsAnnotatedChild(el, annotated)) continue;

            const x = rect.left + scrollX;
            const y = rect.top + scrollY;
            // Preserve local refs in the reply, but paint the tab-wide label.
            // A ref that appeared between passes has no global label yet.
            if (labels && !labels[ref]) continue;
            const number = (labels?.[ref] || ref).replace(/^e/, "");

            const outline = document.createElement("div");
            outline.style.cssText =
                `position:absolute;left:${x}px;top:${y}px;` +
                `width:${rect.width}px;height:${rect.height}px;` +
                "border:2px solid #e11d48;box-sizing:border-box;border-radius:2px;";

            const badge = document.createElement("div");
            badge.textContent = number;
            badge.style.cssText =
                `position:absolute;left:${x}px;top:${Math.max(0, y - 17)}px;` +
                "background:#e11d48;color:#fff;font:600 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace;" +
                "padding:0 4px;border-radius:3px;white-space:nowrap;";

            host.appendChild(outline);
            host.appendChild(badge);

            annotations.push({
                ref,
                label: number,
                x,
                y,
                width: rect.width,
                height: rect.height,
                role: entry.role,
                name: entry.name,
            });
        }

        // Anchor the overlay to the root element: <body> may be positioned,
        // transformed, or carry margins, which shifted every box.
        (document.documentElement || document.body).appendChild(host);

        // Force layout so the boxes are painted before captureVisibleTab runs.
        void host.offsetHeight;

        return {
            ok: true,
            annotations,
            frames: snapshot.refs.filter(item => item.tag === "iframe" || item.tag === "frame"),
            scrollX,
            scrollY,
            targetRect: targetEl ? rectViewport(targetEl) : null,
        };
    }

    async function nextFrame() {
        await new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                resolve();
            };

            // Hidden tabs do not run animation frames.  Waiting for them
            // would burn the full fallback delay before a background
            // captureTab paint; one turn of the timer is enough.
            if (!document.hidden && typeof requestAnimationFrame === "function") {
                requestAnimationFrame(() => requestAnimationFrame(finish));
            } else {
                setTimeout(finish, 16);
            }
            setTimeout(finish, 120);
        });

        return { ok: true };
    }

    function getPageRect() {
        const doc = document.documentElement;
        return {
            ok: true,
            width: Math.max(doc ? doc.scrollWidth : 0, window.innerWidth),
            height: Math.max(doc ? doc.scrollHeight : 0, window.innerHeight),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            devicePixelRatio: window.devicePixelRatio || 1,
        };
    }

    function getElementRect(selector) {
        const el = requireElement(selector);
        const rect = topLevelRect(el);
        return {
            ok: true,
            rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            pageRect: {
                x: rect.left + window.scrollX,
                y: rect.top + window.scrollY,
                width: rect.width,
                height: rect.height,
            },
            scrollX: window.scrollX,
            scrollY: window.scrollY,
        };
    }

    function loadImage(dataUrl) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error("Unable to decode screenshot data URL"));
            image.src = dataUrl;
        });
    }

    async function cropImage(params = {}) {
        if (!params.dataUrl) throw new Error("cropImage requires a dataUrl");
        if (!params.rect) return { ok: true, dataUrl: params.dataUrl };

        const image = await loadImage(params.dataUrl);
        const scaleX = image.naturalWidth / Math.max(1, window.innerWidth);
        const scaleY = image.naturalHeight / Math.max(1, window.innerHeight);

        const x = Math.max(0, Math.round(params.rect.x * scaleX));
        const y = Math.max(0, Math.round(params.rect.y * scaleY));
        const width = Math.max(1, Math.round(params.rect.width * scaleX));
        const height = Math.max(1, Math.round(params.rect.height * scaleY));

        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.min(width, image.naturalWidth - x));
        canvas.height = Math.max(1, Math.min(height, image.naturalHeight - y));

        const context = canvas.getContext("2d");
        context.drawImage(image, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);

        return {
            ok: true,
            dataUrl: canvas.toDataURL("image/png"),
            width: canvas.width,
            height: canvas.height,
        };
    }

    // ── Storage & SPA helpers ────────────────────────────────────────────
    function getStorage(params = {}) {
        const type = String(params.type || "local").toLowerCase();
        const store = type === "session" ? window.sessionStorage : window.localStorage;

        if (params.key != null) {
            return { ok: true, type, key: String(params.key), value: store.getItem(String(params.key)) };
        }

        const values = {};
        for (let i = 0; i < store.length; i++) {
            const key = store.key(i);
            values[key] = store.getItem(key);
        }

        return { ok: true, type, values };
    }

    function setStorage(params = {}) {
        const type = String(params.type || "local").toLowerCase();
        const store = type === "session" ? window.sessionStorage : window.localStorage;

        if (params.values && typeof params.values === "object") {
            for (const [key, value] of Object.entries(params.values)) {
                if (value == null) store.removeItem(key);
                else store.setItem(key, String(value));
            }
            return { ok: true, type, written: Object.keys(params.values).length };
        }

        if (params.key == null) throw new Error("setStorage requires a key or a values object");
        store.setItem(String(params.key), String(params.value));
        return { ok: true, type, key: String(params.key) };
    }

    function pushState(url) {
        if (!url) throw new Error("pushState requires a url");

        const next = window.next && window.next.router;
        if (next && typeof next.push === "function") {
            const result = next.push(url);
            if (result && typeof result.catch === "function") result.catch(() => {});
            return { ok: true, method: "next-router", url };
        }

        const before = location.href;
        history.pushState({ __browserUse: Date.now() }, "", url);

        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));

        try {
            if (new URL(before, location.href).hash !== location.hash) {
                window.dispatchEvent(new HashChangeEvent("hashchange"));
            }
        } catch {
            // Ignore malformed URLs.
        }

        return { ok: true, method: "history", url: location.href };
    }

    // ── React introspection ──────────────────────────────────────────────
    function serializeValue(value, depth = 0, seen = new WeakSet()) {
        if (value === null || value === undefined) return null;

        const type = typeof value;
        if (type === "string" || type === "number" || type === "boolean") return value;
        if (type === "function") return `[Function ${value.name || "anonymous"}]`;
        if (type === "symbol") return String(value);
        if (type === "bigint") return String(value);
        if (type !== "object") return String(value);

        if (seen.has(value)) return "[Circular]";
        if (depth >= 4) return "[Object]";

        seen.add(value);

        if (typeof Node !== "undefined" && value instanceof Node) return `[${value.nodeName}]`;
        if (Array.isArray(value)) return value.slice(0, 50).map(item => serializeValue(item, depth + 1, seen));

        const out = {};
        let count = 0;

        for (const key of Object.keys(value)) {
            if (count++ >= 30) {
                out.__truncated = true;
                break;
            }
            try {
                out[key] = serializeValue(value[key], depth + 1, seen);
            } catch {
                out[key] = "[Unserializable]";
            }
        }

        return out;
    }

    function fiberTypeName(fiber) {
        const type = fiber && fiber.type;
        if (typeof type === "string") return type;
        if (typeof type === "function") return type.displayName || type.name || "Anonymous";
        if (type && typeof type === "object") {
            return type.displayName || (type.render && (type.render.displayName || type.render.name)) || "Object";
        }
        return "Unknown";
    }

    function reactRoots() {
        const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
        const roots = [];

        if (hook) {
            let rendererIds = [];
            try {
                if (hook.renderers && typeof hook.renderers.keys === "function") {
                    rendererIds = Array.from(hook.renderers.keys());
                } else if (Array.isArray(hook.renderers)) {
                    rendererIds = hook.renderers.map(renderer => renderer && renderer.id);
                }
            } catch {
                rendererIds = [];
            }

            for (const id of rendererIds) {
                try {
                    const set = hook.getFiberRoots ? hook.getFiberRoots(id) : null;
                    if (set) for (const root of set) roots.push(root);
                } catch {
                    // Ignore renderer.
                }
            }

            if (!roots.length && hook._fiberRoots) {
                try {
                    for (const set of hook._fiberRoots.values()) {
                        for (const root of set) roots.push(root);
                    }
                } catch {
                    // Ignore.
                }
            }
        }

        if (!roots.length && typeof document !== "undefined") {
            for (const el of document.querySelectorAll("*")) {
                const key = Object.keys(el).find(name =>
                    name.startsWith("__reactFiber$") || name.startsWith("__reactContainer$")
                );
                if (!key) continue;

                let fiber = el[key];
                let guard = 0;
                while (fiber && fiber.return && guard++ < 1000) fiber = fiber.return;
                if (fiber) roots.push({ current: fiber });
                break;
            }
        }

        return { hook, roots };
    }

    function reactTree() {
        fiberIds.clear();

        const { hook, roots } = reactRoots();

        if (!roots.length) {
            throw new Error(
                "No React fiber roots found. React DevTools must have initialized on this page" +
                " (or the page must use React with its fiber keys exposed)."
            );
        }

        const nodes = [];
        const MAX_NODES = 2000;

        for (const root of roots) {
            const rootFiber = root.current || root;
            const stack = [{ fiber: rootFiber, parent: null, depth: 0 }];

            while (stack.length && nodes.length < MAX_NODES) {
                const { fiber, parent, depth } = stack.pop();
                if (!fiber) continue;

                const node = {
                    id: nodes.length + 1,
                    parent,
                    depth,
                    type: fiberTypeName(fiber),
                    key: fiber.key == null ? null : String(fiber.key),
                    tag: fiber.tag,
                };

                if (fiber.memoizedProps && typeof fiber.memoizedProps === "object") {
                    node.props = serializeValue(fiber.memoizedProps);
                }

                nodes.push(node);
                fiberIds.set(node.id, fiber);

                const children = [];
                let child = fiber.child;
                while (child) {
                    children.push(child);
                    child = child.sibling;
                }

                for (let i = children.length - 1; i >= 0; i--) {
                    stack.push({ fiber: children[i], parent: node.id, depth: depth + 1 });
                }
            }
        }

        return {
            ok: true,
            hook: !!hook,
            nodes,
            count: nodes.length,
            truncated: nodes.length >= 2000,
        };
    }

    function reactInspect(fiberId) {
        const id = Number(fiberId);
        const fiber = fiberIds.get(id);

        if (!fiber) {
            throw new Error(
                `Unknown fiber id ${fiberId}. Call reactTree() first; ids are assigned per reactTree() run.`
            );
        }

        const hooks = [];
        let hookState = fiber.memoizedState;
        let guard = 0;

        while (hookState && guard++ < 40) {
            hooks.push(serializeValue(hookState.memoizedState));
            hookState = hookState.next;
        }

        return {
            ok: true,
            id,
            type: fiberTypeName(fiber),
            key: fiber.key == null ? null : String(fiber.key),
            tag: fiber.tag,
            props: serializeValue(fiber.memoizedProps),
            state: serializeValue(fiber.memoizedState),
            hooks,
            children: (() => {
                const out = [];
                let child = fiber.child;
                while (child && out.length < 50) {
                    out.push(fiberTypeName(child));
                    child = child.sibling;
                }
                return out;
            })(),
        };
    }

    // ── Action wrappers ──────────────────────────────────────────────────
    function requireBase(action) {
        if (!BASE) {
            throw new Error(`Cannot run '${action}': hooks/spoof.js did not install the input layer`);
        }
    }

    function resultFor(el, extra = {}) {
        const info = {
            ok: true,
            tag: el && el.localName ? el.localName : null,
            ref: null,
            role: null,
            name: null,
            ...extra,
        };

        if (el && el.nodeType === 1) {
            const ctx = makeCtx();
            const existing = elementToRef.get(el);
            let role = getRole(el, ctx);
            const promotion = role === "generic" ? promotionalInput(el, ctx) : null;
            if (promotion) role = promotion.role;

            info.ref = existing || null;
            info.role = role;
            info.name = computeAccessibleName(el, role, ctx) || visibleText(el, ctx);
            info.id = el.id || null;
        }

        return info;
    }

    function normalizeArgs(x, y, options) {
        if (x && typeof x === "object") {
            const opts = x;
            return { x: opts.x, y: opts.y, options: opts };
        }
        return { x, y, options: options || {} };
    }

    function isRootTarget(value) {
        return value === window || (value && value.nodeType === 9);
    }

    function clickAction(target, x, y, options) {
        requireBase("click");
        const args = normalizeArgs(x, y, options);

        if (isRootTarget(target)) {
            BASE.click(target, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined);
            return { ok: true, tag: null, ref: null, role: null, name: null };
        }

        const el = requireElement(target);
        assertActionable(el, args.options, labelFor(target, el));

        const px = Number.isFinite(args.x) ? args.x : undefined;
        const py = Number.isFinite(args.y) ? args.y : undefined;
        BASE.click(el, px, py);

        return resultFor(el);
    }

    function dblclickAction(target, x, y, options) {
        requireBase("dblclick");
        const args = normalizeArgs(x, y, options);

        if (isRootTarget(target)) {
            BASE.dblclick(target, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined);
            return { ok: true, tag: null, ref: null, role: null, name: null };
        }

        const el = requireElement(target);
        assertActionable(el, args.options, labelFor(target, el));

        BASE.dblclick(el, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined);
        return resultFor(el);
    }

    function contextmenuAction(target, x, y, options) {
        requireBase("contextmenu");
        const args = normalizeArgs(x, y, options);

        if (isRootTarget(target)) {
            BASE.contextmenu(target, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined);
            return { ok: true, tag: null, ref: null, role: null, name: null };
        }

        const el = requireElement(target);
        assertActionable(el, args.options, labelFor(target, el));

        BASE.contextmenu(el, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined);
        return resultFor(el);
    }

    function hoverAction(target, x, y, options) {
        requireBase("hover");
        const args = normalizeArgs(x, y, options);

        if (isRootTarget(target)) {
            BASE.hover(target, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined, args.options);
            return { ok: true, tag: null, ref: null, role: null, name: null };
        }

        const el = requireElement(target);
        BASE.hover(el, Number.isFinite(args.x) ? args.x : undefined, Number.isFinite(args.y) ? args.y : undefined, args.options);
        return resultFor(el);
    }

    function setFiles(target, files) {
        const node = requireElement(target);
        const selector = 'input[type="file"]';
        const el = node.matches(selector) ? node :
            (node.control?.matches(selector) ? node.control : node.querySelector(selector));
        if (!el) throw new Error("Target has no file input");
        if (!Array.isArray(files) || !files.length) throw new Error("No files supplied");
        if (files.length > 1 && !el.multiple) throw new Error("Input accepts only one file");
        const view = el.ownerDocument.defaultView;
        const dt = new view.DataTransfer();
        for (const { name, mimeType, base64 } of files) {
            const binary = view.atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
            dt.items.add(new view.File([bytes], name, { type: mimeType }));
        }
        const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "files").set;
        setter.call(el, dt.files);
        const selected = Array.from(el.files, ({ name, type, size }) => ({ name, type, size }));
        for (const type of ["input", "change"]) el.dispatchEvent(new view.Event(type, { bubbles: true }));
        return resultFor(el, { files: selected });
    }

    function fillAction(target, value, options = {}) {
        requireBase("fill");
        const el = requireElement(target);
        assertActionable(el, options, labelFor(target, el));
        const changed = BASE.fill(el, value);
        return resultFor(el, { changed: !!changed });
    }

    async function typeAction(target, text, options = {}) {
        requireBase("type");
        const el = requireElement(target);
        assertActionable(el, options, labelFor(target, el));
        const changed = await BASE.type(el, text, { delay: options.delay });
        return resultFor(el, { changed: !!changed });
    }

    function pressAction(target, key, options = {}) {
        requireBase("press");

        if (key && typeof key === "object") {
            options = key;
            key = options.key;
        }

        const el = requireElement(target);

        if (options.chord || (typeof key === "string" && key.includes("+"))) {
            return pressChord(el, options.chord || key, options);
        }

        if (!key) throw new Error("press requires a key or chord");
        const handled = BASE.press(el, key, options);
        return resultFor(el, { handled: !!handled });
    }

    function checkAction(target, checked = true, options = {}) {
        requireBase("check");

        if (typeof checked === "object") {
            options = checked;
            checked = options.checked !== false;
        }

        const el = requireElement(target);
        assertActionable(el, options, labelFor(target, el));

        const ctx = makeCtx();
        const role = getRole(el, ctx);
        const promotion = role === "generic" ? promotionalInput(el, ctx) : null;
        // A promoted wrapper is what the snapshot names, but the actual
        // checkbox/radio is the hidden input it wraps.
        const input = promotion ? promotion.input : el;
        const changed = BASE.check(input, checked);
        const actual = checkedState(input, promotion ? promotion.role : role);

        return resultFor(el, { checked: actual, changed: !!changed });
    }

    function selectAction(target, value, options = {}) {
        requireBase("select");
        const el = requireElement(target);
        assertActionable(el, options, labelFor(target, el));

        if (!el.localName || el.localName !== "select") {
            throw new Error(`Element '${labelFor(target, el)}' is not a <select>`);
        }

        const changed = BASE.selectOption(el, value);
        return resultFor(el, { value: el.value, changed: !!changed });
    }

    function focusAction(target) {
        requireBase("focus");
        const el = requireElement(target);
        const focused = BASE.focus(el);
        return resultFor(el, { focused: !!focused });
    }

    function blurAction(target) {
        requireBase("blur");
        const el = requireElement(target);
        const blurred = BASE.blur(el);
        return resultFor(el, { blurred: !!blurred });
    }

    function scrollAction(target, options = {}) {
        if (typeof options === "number") options = { y: options };

        if (target) {
            const el = requireElement(target);
            if (options.intoView !== false) {
                try {
                    el.scrollIntoView({
                        block: options.block || "center",
                        inline: options.inline || "center",
                        behavior: options.behavior || "instant",
                    });
                } catch {
                    el.scrollIntoView();
                }
            }
        } else {
            window.scrollBy({
                left: Number(options.x) || 0,
                top: Number(options.y) || 0,
                behavior: options.behavior || "instant",
            });
        }

        return { ok: true, scrollX: window.scrollX, scrollY: window.scrollY };
    }

    function dragAction(fromOrParams, to, options = {}) {
        requireBase("drag");

        // Support both drag(params) from the RPC dispatcher and the legacy
        // drag(fromTarget, toTarget, options) signature used by Client.drag().
        const params = to !== undefined
            ? { from: fromOrParams, to, ...options }
            : (fromOrParams || {});

        let fromEl = null;
        let toEl = null;

        const point = value => value && typeof value === "object" && Number.isFinite(value.x) && Number.isFinite(value.y);

        if (point(params.from) && point(params.to)) {
            fromEl = deepHit(document, params.from.x, params.from.y) || document.body;
            toEl = deepHit(document, params.to.x, params.to.y) || document.body;
        } else {
            const resolveDragTarget = value => {
                if (value === window || (value && value.nodeType === 9)) return document.body;
                return requireElement(value);
            };

            fromEl = resolveDragTarget(params.from);
            toEl = resolveDragTarget(params.to);
            assertActionable(fromEl, params, labelFor(params.from, fromEl));
        }

        BASE.drag(fromEl, toEl, {
            fromX: params.from && params.from.x,
            fromY: params.from && params.from.y,
            toX: params.to && params.to.x,
            toY: params.to && params.to.y,
            steps: params.steps,
        });

        return resultFor(toEl, { from: describeElement(fromEl), to: describeElement(toEl) });
    }

    function textAction(target) {
        if (target) {
            const el = requireElement(target);
            return { ok: true, text: visibleText(el, makeCtx()), value: typeof el.value === "string" ? el.value : null };
        }
        return { ok: true, text: normalizeText(document.body ? document.body.innerText : "") };
    }

    // Evaluate in the page's MAIN world so window globals, expando props and
    // framework internals (__reactProps$..., public page APIs) are visible.
    // tabs.executeScript runs in the isolated content-script world instead.
    async function evaluateAction(params = {}) {
        if (params.expression == null && params.code == null) {
            throw new Error("evaluate: expression or code is required");
        }

        let value;

        try {
            const factory = params.expression != null
                ? new Function(`return (async () => (${params.expression}))();`)
                : new Function(`return (async () => {\n${params.code}\n})();`);

            value = await factory.call(window);
        } catch (error) {
            throw new Error(`evaluate failed: ${error && error.message ? error.message : error}`);
        }

        return { ok: true, result: serializeValue(value), world: "main" };
    }

    // ── Dispatcher ───────────────────────────────────────────────────────
    async function run(action, params = {}) {
        switch (action) {
            case "ping":
                return {
                    ok: true,
                    ready: true,
                    version: HARNESS_VERSION,
                    url: location.href,
                    title: document.title,
                    refs: refToEntry.size,
                };

            case "snapshot":
                await settleFrames();
                return takeSnapshot(params);

            case "read_dom":
                await settleFrames();
                return serializeReadDom();

            case "frame_children":
                return frameChildren();
            case "frame_scroll":
                scrollIntoViewForHitTest(requireElement(params.selector));
                return { ok: true };
            case "frame_point": {
                const el = requireElement(params.selector);
                const rect = scrollIntoViewForHitTest(el);
                return topLevelPoint(el, rect.left + rect.width / 2, rect.top + rect.height / 2);
            }
            case "frame_hit": {
                const frame = requireElement(params.selector);
                const rect = frame.getBoundingClientRect();
                const x = rect.left + frame.clientLeft + params.x;
                const y = rect.top + frame.clientTop + params.y;
                const blocker = blockerAt(frame, x, y);
                if (blocker) throw new Error(`Iframe is covered by <${describeElement(blocker)}>`);
                return topLevelPoint(frame, x, y);
            }
            case "frame_status":
                return frameStatus();

            case "click":
                return clickAction(params.selector ?? params.ref ?? params.target, params.x, params.y, params);
            case "dblclick":
                return dblclickAction(params.selector ?? params.ref ?? params.target, params.x, params.y, params);
            case "contextmenu":
                return contextmenuAction(params.selector ?? params.ref ?? params.target, params.x, params.y, params);
            case "hover":
                return hoverAction(params.selector ?? params.ref ?? params.target, params.x, params.y, params);
            case "set_files":
                return setFiles(params.selector, params.files);
            case "fill":
                return fillAction(params.selector ?? params.ref ?? params.target, params.value ?? params.text, params);
            case "type":
                return await typeAction(params.selector ?? params.ref ?? params.target, params.text ?? params.value, params);
            case "press":
                return pressAction(params.selector ?? params.ref ?? params.target, params.key ?? params.chord, params);
            case "check":
                return checkAction(params.selector ?? params.ref ?? params.target, params.checked === false ? false : true, params);
            case "uncheck":
                return checkAction(params.selector ?? params.ref ?? params.target, false, params);
            case "select":
                return selectAction(params.selector ?? params.ref ?? params.target, params.value, params);
            case "focus":
                return focusAction(params.selector ?? params.ref ?? params.target);
            case "blur":
                return blurAction(params.selector ?? params.ref ?? params.target);
            case "scroll":
                return scrollAction(params.selector ?? params.ref ?? params.target, params);
            case "drag":
                return dragAction(params);
            case "wait":
                return await waitFor(params);
            case "locate":
                return locate(params);
            case "text":
                return textAction(params.selector ?? params.ref ?? params.target);
            case "evaluate":
                return await evaluateAction(params);

            case "move_mouse":
                return await moveMouse(params.x, params.y, params);

            case "render_annotations":
                return renderAnnotations(params.selector, params.labels);
            case "clear_annotations":
                return clearAnnotations();
            case "next_frame":
                return await nextFrame();
            case "get_page_rect":
                return getPageRect();
            case "get_element_rect":
                return getElementRect(params.selector ?? params.ref);
            case "crop_image":
                return await cropImage(params);

            case "get_storage":
                return getStorage(params);
            case "set_storage":
                return setStorage(params);

            case "push_state":
                return pushState(params.url);
            case "react_tree":
                return reactTree();
            case "react_inspect":
                return reactInspect(params.id ?? params.fiberId);

            case "get_by_role":
                return describeMatches(getByRole(params.role, params));
            case "get_by_text":
                return describeMatches(getByText(params.text, params));
            case "get_by_label":
                return describeMatches(getByLabel(params.label, params));
            case "get_by_placeholder":
                return describeMatches(getByPlaceholder(params.placeholder ?? params.text, params));
            case "get_by_alt_text":
                return describeMatches(getByAltText(params.text, params));
            case "get_by_title":
                return describeMatches(getByTitle(params.text, params));
            case "get_by_test_id":
                return describeMatches(getByTestId(params.testId ?? params.id, params));

            default:
                throw new Error(`Unknown agent action: ${action}`);
        }
    }

    function describeMatches(matches) {
        if (!matches || !matches.length) return { ok: true, count: 0, matches: [] };

        const ctx = makeCtx();
        const out = matches.slice(0, 20).map(el => {
            const role = getRole(el, ctx);
            const name = computeAccessibleName(el, role, ctx);
            const ref = elementToRef.get(el) || null;
            return { tag: el.localName, role, name, ref };
        });

        return { ok: true, count: matches.length, matches: out };
    }

    // ── Response bridge ──────────────────────────────────────────────────
    function respond(data) {
        try {
            window.postMessage(data, "*");
        } catch (error) {
            try {
                window.postMessage({
                    origin: "browser-use-agent-res",
                    id: data.id,
                    ok: false,
                    error: `Agent result could not be serialized: ${error.message}`,
                }, "*");
            } catch {
                // Nothing else we can do.
            }
        }
    }

    // Capture phase so this build runs before the bubble-phase listener left
    // behind by a pre-3.5.1 harness.  stopImmediatePropagation() then keeps
    // that stale dispatcher from racing a second response for the same id.
    // A re-injected same-version build returns above, so only one live
    // dispatcher ever holds the current session token.
    window.addEventListener("message", async event => {
        if (window.__browserUseHarnessSession !== HARNESS_SESSION) return;
        if (event.source && event.source !== window) return;

        const data = event.data;
        if (!data || typeof data !== "object") return;
        if (data.origin !== "browser-use-agent-req" || data.id == null) return;

        event.stopImmediatePropagation();

        try {
            const result = await run(data.action, data.params || {});
            respond({
                origin: "browser-use-agent-res",
                id: data.id,
                ok: true,
                data: result === undefined ? null : result,
            });
        } catch (error) {
            respond({
                origin: "browser-use-agent-res",
                id: data.id,
                ok: false,
                error: String(error && error.message ? error.message : error),
            });
        }
    }, true);

    // ── Install extended window.__agent ──────────────────────────────────
    const agent = {};

    if (BASE) {
        for (const key of Object.keys(BASE)) {
            if (key === "version" || key === "__installed") continue;
            agent[key] = BASE[key];
        }
    }

    Object.assign(agent, {
        version: HARNESS_VERSION,
        __harnessVersion: HARNESS_VERSION,

        // Durable refs
        parseRef,
        resolveElement,
        requireElement,
        refs: () => [...refToEntry.entries()],
        clearRefs: () => {
            refToEntry.clear();
            previousSnapshotRefs = new Set();
        },

        // Perception
        snapshot: takeSnapshot,
        readDom: serializeReadDom,
        frameStatus,

        // Upgraded interaction (ref-aware + actionability checked)
        click: clickAction,
        dblclick: dblclickAction,
        contextmenu: contextmenuAction,
        hover: hoverAction,
        fill: fillAction,
        type: typeAction,
        press: pressAction,
        pressChord,
        check: checkAction,
        uncheck: (target, options = {}) => checkAction(target, false, options),
        select: selectAction,
        selectOption: selectAction,
        focus: focusAction,
        blur: blurAction,
        scroll: scrollAction,
        drag: dragAction,

        // Locators
        locate,
        getByRole,
        getByText,
        getByLabel,
        getByPlaceholder,
        getByAltText,
        getByTitle,
        getByTestId,
        find: {
            getByRole,
            getByText,
            getByLabel,
            getByPlaceholder,
            getByAltText,
            getByTitle,
            getByTestId,
        },

        // Mouse, waits
        moveMouse,
        wait: waitFor,

        // Screenshot helpers
        renderAnnotations,
        clearAnnotations,
        nextFrame,
        getPageRect,
        getElementRect,
        cropImage,

        // Storage, SPA, React
        getStorage,
        setStorage,
        pushState,
        reactTree,
        reactInspect,

        // Escape hatch for the RPC dispatcher
        run,
        invoke: run,
    });

    // Keep spoof.js from reinstalling on later injections.
    Object.defineProperty(agent, "__installed", { value: true, enumerable: false });

    try {
        Object.defineProperty(window, "__agent", {
            value: Object.freeze(agent),
            configurable: true,
            enumerable: false,
            writable: false,
        });
    } catch {
        try {
            window.__agent = Object.freeze(agent);
        } catch (error) {
            console.warn("[Browser Use] unable to expose the extended window.__agent", error);
        }
    }

    try {
        window.postMessage({ origin: "browser-use-agent-ready", version: HARNESS_VERSION }, "*");
    } catch {
        // Ignore.
    }
})();
