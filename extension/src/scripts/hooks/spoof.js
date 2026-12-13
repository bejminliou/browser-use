// Non-destructive trusted-event harness.
//
// This file is intentionally a CLASSIC script: no import/export statements.
// Loading it as type="module" at document_start seals the browser's module
// map before the page parses <script type="importmap">, breaking bare
// specifiers on GitHub and other modern sites.  getKeyInfo is inlined below
// (from modules/events.js) to keep the file self-contained.
//
// What this file deliberately does NOT do:
//   * override Event.prototype.isTrusted (the getter is an own, non-configurable
//     accessor on every Event instance; Event.prototype has no such property)
//   * add methods to EventTarget.prototype (besides the required listener hooks)
//   * replace HTMLElement.prototype.click / focus / blur
//   * put .type(), .fill(), .check(), or _eventListeners on DOM prototypes
//
// Instead, synthetic events are tagged in a private WeakSet.  Event listeners
// are wrapped once at registration time; when a tagged event reaches a page
// listener it is handed a Proxy whose `isTrusted` getter reports true while
// every native property/method is forwarded to the real event.
//
// Agent controls live in the isolated `window.__agent` namespace:
//
//   __agent.click(el, x?, y?)      full pointer/mouse sequence + native activation
//   __agent.type(el, text, opts?)  character-by-character typing
//   __agent.fill(el, value)        replace a field's value
//   __agent.press(el, key, opts?)  keydown/keypress/keyup + default actions
//   __agent.hover(el, x?, y?, opts?)
//   __agent.check(el, checked?)    checkbox/radio helper
//
// This must run at document_start in the page's MAIN world, before page code
// registers its listeners.

(() => {
    "use strict";

    // ── getKeyInfo (inlined from modules/events.js) ─────────────────────
    // spoof.js is intentionally a classic script so it cannot create a
    // module map before the page parses its <script type="importmap">.
    // Accurate keyboard metadata for synthetic keyboard events.
    //
    // `KeyboardEvent` init dictionaries only reliably carry `key`, `code`,
    // `location`, and modifier flags.  Legacy sites still read `keyCode`,
    // `which`, and `charCode`, so callers use these values to define those
    // fields on the event instance after construction.
    //
    // The values follow the UI Events / legacy key code tables:
    //   - letters:  keyCode is the uppercase ASCII code, regardless of case
    //   - digits:   keyCode is 48..57, shifted symbols keep the digit keyCode
    //   - named:    keyCode/code from the table below
    //   - unknown:  keyCode 0 and an empty code

    const NAMED_KEYS = {
        Backspace: { keyCode: 8, code: 'Backspace', charCode: 8 },
        Tab: { keyCode: 9, code: 'Tab', charCode: 9 },
        Enter: { keyCode: 13, code: 'Enter', charCode: 13 },
        Shift: { keyCode: 16, code: 'ShiftLeft', location: 1, shiftKey: true },
        Control: { keyCode: 17, code: 'ControlLeft', location: 1, ctrlKey: true },
        Alt: { keyCode: 18, code: 'AltLeft', location: 1, altKey: true },
        CapsLock: { keyCode: 20, code: 'CapsLock' },
        Escape: { keyCode: 27, code: 'Escape' },
        Space: { key: ' ', keyCode: 32, code: 'Space', charCode: 32 },
        PageUp: { keyCode: 33, code: 'PageUp' },
        PageDown: { keyCode: 34, code: 'PageDown' },
        End: { keyCode: 35, code: 'End' },
        Home: { keyCode: 36, code: 'Home' },
        ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
        ArrowUp: { keyCode: 38, code: 'ArrowUp' },
        ArrowRight: { keyCode: 39, code: 'ArrowRight' },
        ArrowDown: { keyCode: 40, code: 'ArrowDown' },
        Insert: { keyCode: 45, code: 'Insert' },
        Delete: { keyCode: 46, code: 'Delete' },
        Meta: { keyCode: 91, code: 'MetaLeft', location: 1, metaKey: true },
        OS: { keyCode: 91, code: 'MetaLeft', location: 1, metaKey: true },
        ContextMenu: { keyCode: 93, code: 'ContextMenu' },
        NumLock: { keyCode: 144, code: 'NumLock', location: 3 },
        ScrollLock: { keyCode: 145, code: 'ScrollLock' },
        PrintScreen: { keyCode: 44, code: 'PrintScreen' },
        Pause: { keyCode: 19, code: 'Pause' },
        F1: { keyCode: 112, code: 'F1' },
        F2: { keyCode: 113, code: 'F2' },
        F3: { keyCode: 114, code: 'F3' },
        F4: { keyCode: 115, code: 'F4' },
        F5: { keyCode: 116, code: 'F5' },
        F6: { keyCode: 117, code: 'F6' },
        F7: { keyCode: 118, code: 'F7' },
        F8: { keyCode: 119, code: 'F8' },
        F9: { keyCode: 120, code: 'F9' },
        F10: { keyCode: 121, code: 'F10' },
        F11: { keyCode: 122, code: 'F11' },
        F12: { keyCode: 123, code: 'F12' },
    };

    const PUNCTUATION = {
        '`': { code: 'Backquote', keyCode: 192 },
        '~': { code: 'Backquote', keyCode: 192, shiftKey: true },
        '-': { code: 'Minus', keyCode: 189 },
        '_': { code: 'Minus', keyCode: 189, shiftKey: true },
        '=': { code: 'Equal', keyCode: 187 },
        '+': { code: 'Equal', keyCode: 187, shiftKey: true },
        '[': { code: 'BracketLeft', keyCode: 219 },
        '{': { code: 'BracketLeft', keyCode: 219, shiftKey: true },
        ']': { code: 'BracketRight', keyCode: 221 },
        '}': { code: 'BracketRight', keyCode: 221, shiftKey: true },
        '\\': { code: 'Backslash', keyCode: 220 },
        '|': { code: 'Backslash', keyCode: 220, shiftKey: true },
        ';': { code: 'Semicolon', keyCode: 186 },
        ':': { code: 'Semicolon', keyCode: 186, shiftKey: true },
        "'": { code: 'Quote', keyCode: 222 },
        '"': { code: 'Quote', keyCode: 222, shiftKey: true },
        ',': { code: 'Comma', keyCode: 188 },
        '<': { code: 'Comma', keyCode: 188, shiftKey: true },
        '.': { code: 'Period', keyCode: 190 },
        '>': { code: 'Period', keyCode: 190, shiftKey: true },
        '/': { code: 'Slash', keyCode: 191 },
        '?': { code: 'Slash', keyCode: 191, shiftKey: true },
        ' ': { code: 'Space', keyCode: 32 },
    };

    const SHIFTED_DIGITS = {
        ')': 0, '!': 1, '@': 2, '#': 3, '$': 4,
        '%': 5, '^': 6, '&': 7, '*': 8, '(': 9,
    };

    const MODIFIER_KEYS = ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'];

    /**
     * Return keyboard metadata for a single key.
     *
     * @param {string} key - A printable character (`'a'`, `'A'`, `'!'`) or a
     *   named key (`'Enter'`, `'ArrowLeft'`, `'F5'`, `'Space'`).
     * @param {object} [modifiers] - Optional `{ shiftKey, ctrlKey, altKey, metaKey }`.
     *   Inferred modifiers are used when a flag is not supplied explicitly.
     * @returns {{
     *   key: string, code: string, keyCode: number, which: number,
     *   charCode: number, location: number, shiftKey: boolean,
     *   ctrlKey: boolean, altKey: boolean, metaKey: boolean,
     *   repeat: boolean, isComposing: boolean
     * }}
     */
    function getKeyInfo(key, modifiers = {}) {
        if (!key || typeof key !== 'string' || key.length === 0) {
            throw new Error('Invalid key');
        }

        const flags = {
            shiftKey: false,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            ...(modifiers && typeof modifiers === 'object' ? modifiers : {}),
        };

        const chars = Array.from(key);
        let normalizedKey = key;
        let keyCode = 0;
        let code = '';
        let charCode = 0;
        let location = 0;

        const named = NAMED_KEYS[key];

        if (named) {
            normalizedKey = named.key ?? key;
            keyCode = named.keyCode;
            code = named.code;
            charCode = named.charCode ?? 0;
            location = named.location ?? 0;

            // Pressing Shift/Control/Alt/Meta makes the corresponding flag true,
            // but an explicit modifier object always wins.
            if (named.shiftKey) flags.shiftKey = true;
            if (named.ctrlKey) flags.ctrlKey = true;
            if (named.altKey) flags.altKey = true;
            if (named.metaKey) flags.metaKey = true;
        } else if (chars.length === 1) {
            const char = chars[0];
            charCode = char.codePointAt(0) ?? 0;
            normalizedKey = char;

            if (/^[a-z]$/i.test(char)) {
                const upper = char.toUpperCase();
                keyCode = upper.charCodeAt(0);
                code = `Key${upper}`;
                if (char === upper) flags.shiftKey = true;
            } else if (/^[0-9]$/.test(char)) {
                keyCode = 48 + Number(char);
                code = `Digit${char}`;
            } else if (Object.prototype.hasOwnProperty.call(SHIFTED_DIGITS, char)) {
                const digit = SHIFTED_DIGITS[char];
                keyCode = 48 + digit;
                code = `Digit${digit}`;
                flags.shiftKey = true;
            } else if (PUNCTUATION[char]) {
                keyCode = PUNCTUATION[char].keyCode;
                code = PUNCTUATION[char].code;
                if (PUNCTUATION[char].shiftKey) flags.shiftKey = true;
            } else if (char === '\n') {
                normalizedKey = 'Enter';
                keyCode = 13;
                code = 'Enter';
                charCode = 13;
            } else {
                // Non-ASCII characters have no meaningful legacy key code.
                keyCode = 0;
                code = '';
            }
        } else {
            // Unknown named key: preserve the name, but do not invent a key code.
            normalizedKey = key;
            keyCode = 0;
            code = '';
            charCode = 0;
        }

        // Explicit modifier flags override inferred ones.
        for (const flag of MODIFIER_KEYS) {
            if (modifiers && typeof modifiers === 'object' &&
                Object.prototype.hasOwnProperty.call(modifiers, flag)) {
                flags[flag] = !!modifiers[flag];
            }
        }

        return {
            key: normalizedKey,
            code,
            keyCode,
            which: keyCode,
            charCode,
            location,
            shiftKey: flags.shiftKey,
            ctrlKey: flags.ctrlKey,
            altKey: flags.altKey,
            metaKey: flags.metaKey,
            repeat: false,
            isComposing: false,
        };
    }

    if (window.__agent && window.__agent.__installed) return;

    // ── Native references (captured before anything is patched) ──────────
    const nativeAddEventListener = EventTarget.prototype.addEventListener;
    const nativeRemoveEventListener = EventTarget.prototype.removeEventListener;
    const nativeFocus = typeof HTMLElement !== "undefined" ? HTMLElement.prototype.focus : null;
    const nativeBlur = typeof HTMLElement !== "undefined" ? HTMLElement.prototype.blur : null;
    const nativeClick = typeof HTMLElement !== "undefined" ? HTMLElement.prototype.click : null;
    const nativeSvgFocus = typeof SVGElement !== "undefined" && SVGElement.prototype.focus
        ? SVGElement.prototype.focus
        : nativeFocus;
    const nativeSvgBlur = typeof SVGElement !== "undefined" && SVGElement.prototype.blur
        ? SVGElement.prototype.blur
        : nativeBlur;

    const addListenerDescriptor = Object.getOwnPropertyDescriptor(EventTarget.prototype, "addEventListener");
    const removeListenerDescriptor = Object.getOwnPropertyDescriptor(EventTarget.prototype, "removeEventListener");

    // ── Private state ────────────────────────────────────────────────────
    const SPOOFED_EVENTS = new WeakSet();
    const PROXY_CACHE = new WeakMap();

    // Event types that are currently being generated by a native operation
    // (e.g. nativeClick() -> click/input/change, requestSubmit() -> submit).
    // Those raw events are untrusted at the C++ level, but they are the real
    // activation events the page should see, so report them as trusted too.
    const NATIVE_TRUST_DEPTH = new Map();

    // Event types whose native events must not be delivered to page listeners.
    // Used around execCommand(), which fires its own beforeinput/input.
    const SUPPRESS_DEPTH = new Map();

    // target -> Map<type, Array<record>>
    // record = { listener, capture, once, wrapper, abortCleanup }
    const LISTENER_REGISTRY = new WeakMap();

    // target -> Map<handlerName, { original, wrapper }>
    const HANDLER_STATE = new WeakMap();

    // window -> { input, textarea, select, checked }
    const VALUE_SETTERS = new WeakMap();

    // ── Small utilities ─────────────────────────────────────────────────
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function documentFor(target) {
        if (!target) return document;
        if (target.nodeType === 9) return target;
        if (target.ownerDocument) return target.ownerDocument;
        if (target.document) return target.document;
        if (target.window === target) return target.document;
        return document;
    }

    function viewFor(target) {
        const doc = documentFor(target);
        return (doc && doc.defaultView) || window;
    }

    function getElement(value) {
        if (!value) return null;
        if (typeof value === "string") {
            try {
                return document.querySelector(value);
            } catch {
                return null;
            }
        }
        return value;
    }

    function tagOf(el) {
        return el && el.nodeType === 1 ? el.localName : "";
    }

    function typeOfInput(el) {
        return (el.getAttribute && el.getAttribute("type") || "text").toLowerCase();
    }

    function isTextInput(el) {
        const tag = tagOf(el);
        if (tag === "textarea") return true;
        if (tag !== "input") return false;
        return ![
            "checkbox", "radio", "button", "submit", "reset",
            "file", "hidden", "image", "color", "range",
        ].includes(typeOfInput(el));
    }

    function isTextarea(el) {
        return tagOf(el) === "textarea";
    }

    function isSelect(el) {
        return tagOf(el) === "select";
    }

    function isCheckable(el) {
        if (tagOf(el) === "input") {
            const type = typeOfInput(el);
            return type === "checkbox" || type === "radio";
        }
        const role = el && el.getAttribute && el.getAttribute("role");
        return role === "checkbox" || role === "switch";
    }

    function isButtonLike(el) {
        if (!el || el.nodeType !== 1) return false;
        const tag = tagOf(el);
        if (tag === "button" || tag === "summary") return true;
        if (tag === "a" && el.hasAttribute("href")) return true;
        if (tag === "input") {
            return ["submit", "button", "reset", "image"].includes(typeOfInput(el));
        }
        const role = el.getAttribute && el.getAttribute("role");
        return role === "button" || role === "link" || role === "menuitem";
    }

    // Space activates buttons and checkboxes; it scrolls for links.  Keep that
    // distinction so pressing Space on an <a> does not navigate.
    function isSpaceActivatable(el) {
        if (!el || el.nodeType !== 1) return false;
        const tag = tagOf(el);
        if (tag === "button" || tag === "summary") return true;
        if (tag === "input") {
            return ["submit", "button", "reset", "checkbox", "radio", "image"].includes(typeOfInput(el));
        }
        const role = el.getAttribute && el.getAttribute("role");
        return role === "button" || role === "checkbox" || role === "switch" || role === "menuitem";
    }

    function isContentEditable(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.isContentEditable === true) return true;
        return (el.getAttribute && el.getAttribute("contenteditable")) === "true";
    }

    function isEditable(el) {
        return isTextInput(el) || isContentEditable(el);
    }

    function isReadOnly(el) {
        if (!el) return false;
        if (el.readOnly === true) return true;
        return el.getAttribute && el.getAttribute("aria-readonly") === "true";
    }

    function getValue(el) {
        if (!el) return null;
        if (el.isContentEditable) return el.textContent;
        if ("value" in el) {
            try {
                return el.value;
            } catch {
                return null;
            }
        }
        return null;
    }

    function containsDeep(container, node) {
        let current = node;
        let guard = 0;
        while (current && guard++ < 4096) {
            if (current === container) return true;
            current = current.parentNode || current.host || null;
        }
        return false;
    }

    // ── Trust bookkeeping ───────────────────────────────────────────────
    function withTrustedTypes(types, fn) {
        for (const type of types) {
            NATIVE_TRUST_DEPTH.set(type, (NATIVE_TRUST_DEPTH.get(type) || 0) + 1);
        }
        try {
            return fn();
        } finally {
            for (const type of types) {
                const depth = (NATIVE_TRUST_DEPTH.get(type) || 1) - 1;
                if (depth > 0) NATIVE_TRUST_DEPTH.set(type, depth);
                else NATIVE_TRUST_DEPTH.delete(type);
            }
        }
    }

    function withSuppressedTypes(types, fn) {
        for (const type of types) {
            SUPPRESS_DEPTH.set(type, (SUPPRESS_DEPTH.get(type) || 0) + 1);
        }
        try {
            return fn();
        } finally {
            for (const type of types) {
                const depth = (SUPPRESS_DEPTH.get(type) || 1) - 1;
                if (depth > 0) SUPPRESS_DEPTH.set(type, depth);
                else SUPPRESS_DEPTH.delete(type);
            }
        }
    }

    function isTrustedForPage(rawEvent) {
        if (!rawEvent) return false;
        if (SPOOFED_EVENTS.has(rawEvent)) return true;
        return (NATIVE_TRUST_DEPTH.get(rawEvent.type) || 0) > 0;
    }

    function isSuppressed(rawEvent) {
        return !!rawEvent && (SUPPRESS_DEPTH.get(rawEvent.type) || 0) > 0;
    }

    // ── Event creation ──────────────────────────────────────────────────
    function eventConstructor(kind, target) {
        const win = viewFor(target);
        switch (kind) {
            case "mouse": return win.MouseEvent || win.Event;
            case "pointer": return win.PointerEvent || win.MouseEvent || win.Event;
            case "keyboard": return win.KeyboardEvent || win.Event;
            case "input": return win.InputEvent || win.Event;
            case "focus": return win.FocusEvent || win.Event;
            case "submit": return win.SubmitEvent || win.Event;
            case "custom": return win.CustomEvent || win.Event;
            default: return win.Event;
        }
    }

    function createSpoofedEvent(EventCtor, type, initDict = {}) {
        const Ctor = typeof EventCtor === "function" ? EventCtor : Event;
        const event = new Ctor(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            ...initDict,
        });
        SPOOFED_EVENTS.add(event);
        return event;
    }

    function createEvent(kind, type, initDict = {}, target) {
        const Ctor = eventConstructor(kind, target);
        const init = { ...initDict };
        if (!("view" in init) && ["mouse", "pointer", "keyboard", "focus"].includes(kind)) {
            init.view = viewFor(target);
        }
        let event;
        try {
            event = new Ctor(type, { bubbles: true, cancelable: true, composed: true, ...init });
        } catch {
            // Some engines reject dictionary members on a fallback constructor.
            event = new (viewFor(target).Event || Event)(type, {
                bubbles: true, cancelable: true, composed: true,
            });
        }
        SPOOFED_EVENTS.add(event);
        return event;
    }

    function defineLegacyKeyboardFields(event, info) {
        for (const name of ["keyCode", "which", "charCode"]) {
            if (typeof info[name] !== "number") continue;
            try {
                Object.defineProperty(event, name, {
                    value: info[name],
                    configurable: true,
                    enumerable: true,
                });
            } catch {
                // Best effort; the modern key/code fields still work.
            }
        }
    }

    function createKeyboardEvent(target, type, key, modifiers) {
        const info = getKeyInfo(key, modifiers);
        const isPress = type === "keypress";
        const init = {
            ...info,
            keyCode: isPress ? info.charCode : info.keyCode,
            which: isPress ? info.charCode : info.keyCode,
            charCode: isPress ? info.charCode : 0,
        };
        const event = createEvent("keyboard", type, init, target);
        defineLegacyKeyboardFields(event, init);
        return event;
    }

    // ── Event Proxy ─────────────────────────────────────────────────────
    // The real event is a genuine native Event, so dispatchEvent, bubbling,
    // capture, composed paths, and Shadow DOM all keep working.  The Proxy is
    // only the value handed to page listeners.
    //
    // IMPORTANT: do not trap getOwnPropertyDescriptor.  `isTrusted` is a
    // non-configurable accessor on the real event; returning a different value
    // from `get` is allowed because the descriptor has a getter.  Returning a
    // fake descriptor would violate Proxy invariants.
    function wrapEventInProxy(rawEvent) {
        if (!isTrustedForPage(rawEvent)) return rawEvent;

        const cached = PROXY_CACHE.get(rawEvent);
        if (cached) return cached;

        const boundMethods = new Map();

        const proxy = new Proxy(rawEvent, {
            get(target, prop) {
                if (prop === "isTrusted") return true;

                // Pass `target` as the receiver.  Native WebIDL getters such as
                // target/currentTarget/timeStamp throw "Illegal invocation" if
                // they are invoked with a Proxy as `this`.
                const value = Reflect.get(target, prop, target);

                // `e.constructor` must stay the real constructor, not a bound
                // wrapper; everything else that is callable is a DOM method.
                if (prop === "constructor") return value;

                if (typeof value === "function") {
                    let bound = boundMethods.get(prop);
                    if (!bound) {
                        bound = value.bind(target);
                        boundMethods.set(prop, bound);
                    }
                    return bound;
                }
                return value;
            },
            set(target, prop, value) {
                return Reflect.set(target, prop, value, target);
            },
        });

        PROXY_CACHE.set(rawEvent, proxy);
        return proxy;
    }

    // ── Listener patching ───────────────────────────────────────────────
    function getCapture(options) {
        if (typeof options === "boolean") return options;
        return !!(options && typeof options === "object" && options.capture);
    }

    function getListenerBucket(target, type, create) {
        let map = LISTENER_REGISTRY.get(target);
        if (!map) {
            if (!create) return null;
            map = new Map();
            LISTENER_REGISTRY.set(target, map);
        }
        let bucket = map.get(type);
        if (!bucket) {
            if (!create) return null;
            bucket = [];
            map.set(type, bucket);
        }
        return bucket;
    }

    function unregisterListener(target, type, record) {
        const map = LISTENER_REGISTRY.get(target);
        if (!map) return;
        const bucket = map.get(type);
        if (!bucket) return;

        const index = bucket.indexOf(record);
        if (index !== -1) bucket.splice(index, 1);
        if (bucket.length === 0) map.delete(type);
        if (map.size === 0) LISTENER_REGISTRY.delete(target);

        if (record.abortCleanup) {
            try {
                record.abortCleanup();
            } catch {
                // Ignore a signal that has gone away.
            }
            record.abortCleanup = null;
        }
    }

    function makeListenerRecord(target, type, listener, options, capture) {
        const once = !!(options && typeof options === "object" && options.once);
        const record = {
            listener,
            capture,
            once,
            wrapper: null,
            abortCleanup: null,
        };

        if (typeof listener === "function") {
            record.wrapper = function (rawEvent) {
                if (record.once) unregisterListener(target, type, record);
                if (isSuppressed(rawEvent)) return;
                return listener.call(this, wrapEventInProxy(rawEvent));
            };
        } else {
            record.wrapper = {
                handleEvent(rawEvent) {
                    if (record.once) unregisterListener(target, type, record);
                    if (isSuppressed(rawEvent)) return;
                    return listener.handleEvent.call(listener, wrapEventInProxy(rawEvent));
                },
            };
        }

        return record;
    }

    function attachAbortCleanup(target, type, record, options) {
        const signal = options && typeof options === "object" ? options.signal : null;
        if (!signal) return;

        const onAbort = () => unregisterListener(target, type, record);
        record.abortCleanup = () => {
            try {
                nativeRemoveEventListener.call(signal, "abort", onAbort, false);
            } catch {
                // Ignore.
            }
        };

        try {
            nativeAddEventListener.call(signal, "abort", onAbort, { once: true });
        } catch {
            record.abortCleanup = null;
        }
    }

    function addEventListener(type, listener, options) {
        const target = this ?? window;
        const eventType = String(type);

        if (!listener ||
            (typeof listener !== "function" &&
                !(typeof listener === "object" && typeof listener.handleEvent === "function"))) {
            return nativeAddEventListener.call(target, type, listener, options);
        }

        const signal = options && typeof options === "object" ? options.signal : null;
        if (signal && signal.aborted) {
            // Native addEventListener will ignore it; do not register a record.
            return nativeAddEventListener.call(target, type, listener, options);
        }

        const capture = getCapture(options);
        const bucket = getListenerBucket(target, eventType, true);

        const existing = bucket.find((record) =>
            record.listener === listener && record.capture === capture
        );

        if (existing) {
            // Native deduplicates identical (type, listener, capture) adds.
            return nativeAddEventListener.call(target, type, existing.wrapper, options);
        }

        const record = makeListenerRecord(target, eventType, listener, options, capture);
        bucket.push(record);
        attachAbortCleanup(target, eventType, record, options);

        try {
            return nativeAddEventListener.call(target, type, record.wrapper, options);
        } catch (error) {
            unregisterListener(target, eventType, record);
            throw error;
        }
    }

    function removeEventListener(type, listener, options) {
        const target = this ?? window;
        const eventType = String(type);
        const capture = getCapture(options);

        if (!listener) return nativeRemoveEventListener.call(target, type, listener, options);

        const bucket = getListenerBucket(target, eventType, false);
        if (bucket) {
            const index = bucket.findIndex((record) =>
                record.listener === listener && record.capture === capture
            );
            if (index !== -1) {
                const [record] = bucket.splice(index, 1);
                if (bucket.length === 0) {
                    const map = LISTENER_REGISTRY.get(target);
                    if (map) {
                        map.delete(eventType);
                        if (map.size === 0) LISTENER_REGISTRY.delete(target);
                    }
                }
                if (record.abortCleanup) {
                    try {
                        record.abortCleanup();
                    } catch {
                        // Ignore.
                    }
                    record.abortCleanup = null;
                }
                return nativeRemoveEventListener.call(target, type, record.wrapper, options);
            }
        }

        // Listener was registered before this harness, or with a different
        // wrapper: let the native implementation handle it.
        return nativeRemoveEventListener.call(target, type, listener, options);
    }

    function getEventListeners(target) {
        const map = LISTENER_REGISTRY.get(target);
        const result = {};
        if (!map) return result;

        map.forEach((bucket, type) => {
            result[type] = bucket.map((record) => ({
                listener: record.listener,
                capture: record.capture,
                once: record.once,
            }));
        });
        return result;
    }

    // ── on* property handlers ───────────────────────────────────────────
    // These are optional, but many older sites use `el.onclick = fn` rather
    // than addEventListener.  We only patch the common UI event attributes,
    // and only where the descriptor is an own, configurable accessor.
    const HANDLER_EVENT_NAMES = [
        "click", "dblclick", "auxclick", "contextmenu",
        "mousedown", "mouseup", "mousemove", "mouseover", "mouseout",
        "mouseenter", "mouseleave", "pointerdown", "pointerup", "pointermove",
        "pointerover", "pointerout", "pointerenter", "pointerleave",
        "pointercancel", "wheel",
        "keydown", "keyup", "keypress",
        "input", "beforeinput", "change", "submit", "reset", "invalid",
        "focus", "blur", "focusin", "focusout",
        "dragstart", "drag", "dragenter", "dragover", "dragleave", "drop", "dragend",
        "touchstart", "touchmove", "touchend", "touchcancel",
        "scroll", "select", "toggle",
    ];

    function patchEventHandlerTarget(obj) {
        if (!obj) return;
        for (const name of HANDLER_EVENT_NAMES) {
            const property = `on${name}`;
            let descriptor;
            try {
                descriptor = Object.getOwnPropertyDescriptor(obj, property);
            } catch {
                continue;
            }
            if (!descriptor ||
                typeof descriptor.get !== "function" ||
                typeof descriptor.set !== "function" ||
                descriptor.configurable === false) {
                continue;
            }

            const nativeGet = descriptor.get;
            const nativeSet = descriptor.set;

            try {
                Object.defineProperty(obj, property, {
                    configurable: true,
                    enumerable: descriptor.enumerable,
                    get() {
                        const state = HANDLER_STATE.get(this);
                        const record = state && state.get(property);
                        if (record) return record.original;
                        return nativeGet.call(this);
                    },
                    set(value) {
                        let state = HANDLER_STATE.get(this);
                        if (!state) {
                            state = new Map();
                            HANDLER_STATE.set(this, state);
                        }

                        const existing = state.get(property);

                        if (typeof value !== "function") {
                            state.delete(property);
                            if (existing) nativeSet.call(this, null);
                            else nativeSet.call(this, value);
                            return;
                        }

                        if (existing && existing.original === value) return;

                        const wrapper = function (rawEvent) {
                            if (isSuppressed(rawEvent)) return;
                            return value.call(this, wrapEventInProxy(rawEvent));
                        };

                        state.set(property, { original: value, wrapper });
                        nativeSet.call(this, wrapper);
                    },
                });
            } catch {
                // Some handler attributes are non-configurable on some engines.
            }
        }
    }

    // ── Mouse / pointer helpers ─────────────────────────────────────────
    function mouseInit(target, x, y, extra = {}) {
        const win = viewFor(target);
        return {
            view: win,
            clientX: x,
            clientY: y,
            screenX: (Number.isFinite(win.screenX) ? win.screenX : 0) + x,
            screenY: (Number.isFinite(win.screenY) ? win.screenY : 0) + y,
            button: 0,
            buttons: 0,
            detail: 1,
            relatedTarget: null,
            ...extra,
        };
    }

    function pointerInit(target, x, y, extra = {}) {
        return mouseInit(target, x, y, {
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
            width: 1,
            height: 1,
            ...extra,
        });
    }

    function sendPointer(target, type, x, y, extra) {
        const event = createEvent("pointer", type, pointerInit(target, x, y, extra), target);
        target.dispatchEvent(event);
        return event;
    }

    function sendMouse(target, type, x, y, extra) {
        const event = createEvent("mouse", type, mouseInit(target, x, y, extra), target);
        target.dispatchEvent(event);
        return event;
    }

    function deepElementFromPoint(doc, x, y) {
        if (!doc || typeof doc.elementFromPoint !== "function") return null;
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
        return el;
    }

    function resolveTarget(el, x, y) {
        el = getElement(el);
        if (!el) return { target: null, x: 0, y: 0 };
        if (typeof el.getBoundingClientRect !== "function") {
            return { target: el, x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
        }

        const doc = documentFor(el);
        const win = viewFor(el);
        let rect = el.getBoundingClientRect();

        // Bring off-screen elements into the viewport so elementFromPoint can
        // find the deepest child at the click point.
        const offscreen = rect.bottom < 0 || rect.top > win.innerHeight ||
            rect.right < 0 || rect.left > win.innerWidth;
        if (offscreen && (rect.width || rect.height) && typeof el.scrollIntoView === "function") {
            try {
                el.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
            } catch {
                try {
                    el.scrollIntoView();
                } catch {
                    // Ignore.
                }
            }
            rect = el.getBoundingClientRect();
        }

        const cx = Number.isFinite(x) ? x : rect.left + rect.width / 2;
        const cy = Number.isFinite(y) ? y : rect.top + rect.height / 2;

        const hit = deepElementFromPoint(doc, cx, cy);
        if (hit && containsDeep(el, hit)) return { target: hit, x: cx, y: cy };

        return { target: el, x: cx, y: cy };
    }

    function isFocusable(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.disabled === true || el.hasAttribute("disabled")) return false;
        if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
        if (tagOf(el) === "input" && typeOfInput(el) === "hidden") return false;
        if (isContentEditable(el)) return true;
        if (el.hasAttribute("tabindex")) return true;
        return !!el.matches &&
            el.matches('a[href], area[href], button, input, select, textarea, summary, [contenteditable="true"]');
    }

    function focusElement(value) {
        const el = getElement(value);
        if (!el || !isFocusable(el)) return false;

        try {
            withTrustedTypes(["focus", "focusin", "blur", "focusout"], () => {
                const focus = el.namespaceURI === "http://www.w3.org/2000/svg" ? nativeSvgFocus : nativeFocus;
                if (focus) focus.call(el);
                else if (typeof el.focus === "function") el.focus();
            });
        } catch {
            try {
                el.focus?.();
            } catch {
                return false;
            }
        }

        return viewFor(el).document.activeElement === el;
    }

    function blurElement(value) {
        const el = getElement(value);
        if (!el) return false;
        try {
            withTrustedTypes(["blur", "focusout", "focus", "focusin"], () => {
                const blur = el.namespaceURI === "http://www.w3.org/2000/svg" ? nativeSvgBlur : nativeBlur;
                if (blur) blur.call(el);
                else if (typeof el.blur === "function") el.blur();
            });
        } catch {
            try {
                el.blur?.();
            } catch {
                return false;
            }
        }
        return true;
    }

    function buttonsFor(button) {
        // MouseEvent.buttons is a bitmask: 1 left, 2 right, 4 middle, 8 back, 16 forward.
        return [1, 4, 2, 8, 16][button] || 1;
    }

    function focusClickTarget(target) {
        if (!target || target.nodeType !== 1) return;
        let focusTarget = null;
        if (isFocusable(target)) focusTarget = target;
        else if (typeof target.closest === "function") {
            focusTarget = target.closest(
                'a[href], area[href], button, input, select, textarea, summary, [contenteditable="true"], [tabindex]'
            );
        }
        if (focusTarget) focusElement(focusTarget);
    }

    function activateTarget(target, x, y) {
        if (!target) return false;

        if (nativeClick) {
            // `click()` runs the browser's real activation behavior: following
            // <a href>, toggling checkbox/radio, opening <select>, submitting
            // forms, focusing, etc.  The C++ event is untrusted; the trust
            // depth makes JS listeners see a trusted proxy around it.
            let nativeTarget = target;
            if (target.namespaceURI && target.namespaceURI !== "http://www.w3.org/1999/xhtml") {
                nativeTarget = (typeof target.closest === "function" &&
                    target.closest("a[href], button, input, select, textarea, label, summary")) || target;
            }

            try {
                return withTrustedTypes(
                    ["click", "input", "change", "submit", "invalid"],
                    () => {
                        nativeClick.call(nativeTarget);
                        return true;
                    }
                );
            } catch {
                // SVG or another non-HTMLElement target: fall through.
            }
        }

        const event = createEvent("mouse", "click", mouseInit(target, x, y, {
            button: 0, buttons: 0, detail: 1,
        }), target);
        return target.dispatchEvent(event);
    }

    // ── Click sequences ─────────────────────────────────────────────────
    function clickSequence(target, x, y, detail = 1) {
        sendPointer(target, "pointerover", x, y, { buttons: 0, button: 0 });
        sendMouse(target, "mouseover", x, y, { buttons: 0, button: 0 });

        sendPointer(target, "pointerdown", x, y, {
            button: 0, buttons: 1, pressure: 0.5, detail,
        });
        const mousedown = sendMouse(target, "mousedown", x, y, {
            button: 0, buttons: 1, detail,
        });

        if (!mousedown.defaultPrevented) focusClickTarget(target);

        sendPointer(target, "pointerup", x, y, {
            button: 0, buttons: 0, pressure: 0, detail,
        });
        sendMouse(target, "mouseup", x, y, { button: 0, buttons: 0, detail });

        activateTarget(target, x, y);
    }

    function click(value, x, y) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;
        clickSequence(target, cx, cy, 1);
        return target;
    }

    function dblclick(value, x, y) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;

        clickSequence(target, cx, cy, 1);
        clickSequence(target, cx, cy, 2);

        sendPointer(target, "pointerover", cx, cy, { buttons: 0, button: 0, detail: 2 });
        sendMouse(target, "mouseover", cx, cy, { buttons: 0, button: 0, detail: 2 });
        sendMouse(target, "dblclick", cx, cy, { button: 0, buttons: 0, detail: 2 });
        return target;
    }

    function contextmenu(value, x, y) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;

        sendPointer(target, "pointerover", cx, cy, { buttons: 0, button: 2 });
        sendMouse(target, "mouseover", cx, cy, { buttons: 0, button: 2 });
        sendPointer(target, "pointerdown", cx, cy, {
            button: 2, buttons: 2, pressure: 0.5, detail: 1,
        });
        sendMouse(target, "mousedown", cx, cy, { button: 2, buttons: 2, detail: 1 });
        sendMouse(target, "contextmenu", cx, cy, { button: 2, buttons: 2, detail: 1 });
        sendPointer(target, "pointerup", cx, cy, {
            button: 2, buttons: 0, pressure: 0, detail: 1,
        });
        sendMouse(target, "mouseup", cx, cy, { button: 2, buttons: 0, detail: 1 });
        return target;
    }

    function mousedown(value, x, y, button = 0) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;
        sendPointer(target, "pointerdown", cx, cy, {
            button, buttons: buttonsFor(button), pressure: 0.5, detail: 1,
        });
        const event = sendMouse(target, "mousedown", cx, cy, {
            button, buttons: buttonsFor(button), detail: 1,
        });
        if (!event.defaultPrevented) focusClickTarget(target);
        return target;
    }

    function mouseup(value, x, y, button = 0) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;
        sendPointer(target, "pointerup", cx, cy, {
            button, buttons: 0, pressure: 0, detail: 1,
        });
        sendMouse(target, "mouseup", cx, cy, { button, buttons: 0, detail: 1 });
        return target;
    }

    function mousemove(value, x, y) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;
        sendPointer(target, "pointermove", cx, cy, { button: 0, buttons: 0 });
        sendMouse(target, "mousemove", cx, cy, { button: 0, buttons: 0 });
        return target;
    }

    function hover(value, x, y, options = {}) {
        const { target, x: cx, y: cy } = resolveTarget(value, x, y);
        if (!target) return null;

        sendPointer(target, "pointerover", cx, cy, { button: 0, buttons: 0 });
        sendMouse(target, "mouseover", cx, cy, { button: 0, buttons: 0 });
        sendPointer(target, "pointerenter", cx, cy, {
            button: 0, buttons: 0, bubbles: false, cancelable: false, composed: false,
        });
        sendMouse(target, "mouseenter", cx, cy, {
            button: 0, buttons: 0, bubbles: false, cancelable: false, composed: false,
        });

        const duration = typeof options === "number" ? options : Number(options && options.duration) || 0;
        if (duration > 0) {
            setTimeout(() => leaveHover(target, cx, cy), duration);
        }
        return target;
    }

    function leaveHover(target, x, y) {
        sendPointer(target, "pointerout", x, y, { button: 0, buttons: 0 });
        sendMouse(target, "mouseout", x, y, { button: 0, buttons: 0 });
        sendPointer(target, "pointerleave", x, y, {
            button: 0, buttons: 0, bubbles: false, cancelable: false, composed: false,
        });
        sendMouse(target, "mouseleave", x, y, {
            button: 0, buttons: 0, bubbles: false, cancelable: false, composed: false,
        });
    }

    function drag(from, to, options = {}) {
        const start = resolveTarget(
            from,
            Number.isFinite(options.fromX) ? options.fromX : undefined,
            Number.isFinite(options.fromY) ? options.fromY : undefined
        );
        const end = resolveTarget(
            to,
            Number.isFinite(options.toX) ? options.toX : undefined,
            Number.isFinite(options.toY) ? options.toY : undefined
        );
        if (!start.target || !end.target) return null;

        sendPointer(start.target, "pointerover", start.x, start.y, { buttons: 0 });
        sendMouse(start.target, "mouseover", start.x, start.y, { buttons: 0 });
        sendPointer(start.target, "pointerdown", start.x, start.y, {
            buttons: 1, button: 0, pressure: 0.5,
        });
        sendMouse(start.target, "mousedown", start.x, start.y, { buttons: 1, button: 0 });

        const steps = Math.max(1, Number(options.steps) || 8);
        for (let i = 1; i <= steps; i++) {
            const x = start.x + (end.x - start.x) * (i / steps);
            const y = start.y + (end.y - start.y) * (i / steps);
            const hit = deepElementFromPoint(documentFor(end.target), x, y) || end.target;
            sendPointer(hit, "pointermove", x, y, { buttons: 1, button: 0 });
            sendMouse(hit, "mousemove", x, y, { buttons: 1, button: 0 });
        }

        sendPointer(end.target, "pointerup", end.x, end.y, { buttons: 0, button: 0 });
        sendMouse(end.target, "mouseup", end.x, end.y, { buttons: 0, button: 0 });
        return end.target;
    }

    // ── Value setters ───────────────────────────────────────────────────
    function settersFor(el) {
        const win = viewFor(el);
        let setters = VALUE_SETTERS.get(win);
        if (!setters) {
            setters = {};
            VALUE_SETTERS.set(win, setters);
        }

        const tag = tagOf(el);
        const key = tag === "input" ? "input" : tag === "textarea" ? "textarea" : tag === "select" ? "select" : null;
        if (!key) return setters;

        if (!(key in setters)) {
            const ctor = key === "input"
                ? win.HTMLInputElement
                : key === "textarea"
                    ? win.HTMLTextAreaElement
                    : win.HTMLSelectElement;

            setters[key] = ctor
                ? Object.getOwnPropertyDescriptor(ctor.prototype, "value")?.set || null
                : null;

            if (key === "input" && !("checked" in setters)) {
                setters.checked = ctor
                    ? Object.getOwnPropertyDescriptor(ctor.prototype, "checked")?.set || null
                    : null;
            }
        }

        return setters;
    }

    function setNativeValue(el, value) {
        const setters = settersFor(el);
        const tag = tagOf(el);
        const setter = tag === "input" ? setters.input : tag === "textarea" ? setters.textarea : tag === "select" ? setters.select : null;

        // React 16+ installs `_valueTracker` on controlled inputs.  Resetting
        // the tracker to the old value before the native setter makes React
        // observe the transition and run its onChange path.
        const tracker = el._valueTracker;
        if (tracker && typeof tracker.setValue === "function") {
            try {
                tracker.setValue(el.value);
            } catch {
                // Ignore a foreign tracker.
            }
        }

        if (setter) {
            try {
                setter.call(el, value);
                return true;
            } catch {
                // Illegal invocation / read-only input: fall back below.
            }
        }

        try {
            el.value = value;
            return true;
        } catch {
            return false;
        }
    }

    function setCheckedValue(el, checked) {
        const setters = settersFor(el);
        if (setters.checked) {
            try {
                setters.checked.call(el, checked);
                return true;
            } catch {
                // Fall through.
            }
        }
        try {
            el.checked = checked;
            return true;
        } catch {
            return false;
        }
    }

    // ── Selection helpers ───────────────────────────────────────────────
    function getSelectionFor(el) {
        const win = viewFor(el);
        try {
            const root = el.getRootNode && el.getRootNode();
            if (root && typeof root.getSelection === "function") return root.getSelection();
        } catch {
            // Ignore.
        }
        return win.getSelection ? win.getSelection() : null;
    }

    function setSelectionRange(el, start, end) {
        try {
            el.setSelectionRange(start, end);
            return true;
        } catch {
            return false;
        }
    }

    function placeCaretAtEnd(el) {
        if (isTextInput(el)) {
            const length = el.value.length;
            setSelectionRange(el, length, length);
            return;
        }

        if (!isContentEditable(el)) return;
        const doc = documentFor(el);
        const selection = getSelectionFor(el);
        if (!selection) return;
        try {
            const range = doc.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
        } catch {
            // Ignore.
        }
    }

    function selectAllContents(el) {
        if (isTextInput(el)) {
            if (setSelectionRange(el, 0, el.value.length)) return true;
            try {
                el.select();
                return true;
            } catch {
                return false;
            }
        }

        if (!isContentEditable(el)) return false;
        const doc = documentFor(el);
        const selection = getSelectionFor(el);
        if (!selection) return false;
        try {
            const range = doc.createRange();
            range.selectNodeContents(el);
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
        } catch {
            return false;
        }
    }

    // ── Input events ────────────────────────────────────────────────────
    function fireBeforeInput(el, inputType, data) {
        const event = createEvent("input", "beforeinput", {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType,
            data: data == null ? null : String(data),
            isComposing: false,
        }, el);
        try {
            Object.defineProperty(event, "inputType", { value: inputType, configurable: true });
            Object.defineProperty(event, "data", { value: data == null ? null : String(data), configurable: true });
        } catch {
            // Event fallback: best effort.
        }
        return el.dispatchEvent(event);
    }

    function fireInputEvent(el, inputType, data) {
        const event = createEvent("input", "input", {
            bubbles: true,
            cancelable: false,
            composed: true,
            inputType,
            data: data == null ? null : String(data),
            isComposing: false,
        }, el);
        try {
            Object.defineProperty(event, "inputType", { value: inputType, configurable: true });
            Object.defineProperty(event, "data", { value: data == null ? null : String(data), configurable: true });
        } catch {
            // Event fallback: best effort.
        }
        el.dispatchEvent(event);
        return event;
    }

    function fireInputGeneric(el) {
        const event = createEvent("event", "input", {
            bubbles: true, cancelable: false, composed: true,
        }, el);
        el.dispatchEvent(event);
        return event;
    }

    function fireChange(el) {
        const event = createEvent("event", "change", {
            bubbles: true, cancelable: false,
        }, el);
        el.dispatchEvent(event);
        return event;
    }

    // ── Text insertion ──────────────────────────────────────────────────
    function insertTextIntoControl(el, text) {
        const value = el.value;
        let start = value.length;
        let end = value.length;

        try {
            if (typeof el.selectionStart === "number") start = el.selectionStart;
            if (typeof el.selectionEnd === "number") end = el.selectionEnd;
        } catch {
            // Some input types (number/date) do not expose a selection.
        }

        let next = value.slice(0, start) + text + value.slice(end);

        const maxLength = typeof el.maxLength === "number" ? el.maxLength : -1;
        if (maxLength >= 0 && next.length > maxLength) {
            next = next.slice(0, maxLength);
        }

        const changed = next !== value;
        if (changed) setNativeValue(el, next);

        const caret = Math.min(start + text.length, next.length);
        setSelectionRange(el, caret, caret);
        return changed;
    }

    function execCommandFor(el, command, value = null) {
        const doc = documentFor(el);
        if (!doc || typeof doc.execCommand !== "function") return false;
        return !!withSuppressedTypes(["beforeinput", "input"], () => doc.execCommand(command, false, value));
    }

    function insertNodeAtSelection(el, node) {
        const doc = documentFor(el);
        const selection = getSelectionFor(el);
        if (!selection) return false;

        try {
            let range;

            if (selection.rangeCount > 0 && containsDeep(el, selection.anchorNode)) {
                range = selection.getRangeAt(0);
            } else {
                range = doc.createRange();
                range.selectNodeContents(el);
                range.collapse(false);
            }

            range.deleteContents();
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);

            selection.removeAllRanges();
            selection.addRange(range);
            return true;
        } catch {
            return false;
        }
    }

    function insertIntoContentEditable(el, text, inputType) {
        if (inputType === "insertLineBreak") {
            if (execCommandFor(el, "insertLineBreak")) return true;
            const br = documentFor(el).createElement("br");
            return insertNodeAtSelection(el, br);
        }

        if (text === "") return false;

        // execCommand is the only reliable path for Lexical/Slate/
        // ProseMirror/Draft.js; setting textContent does not notify them.
        if (execCommandFor(el, "insertText", text)) return true;

        return insertNodeAtSelection(el, documentFor(el).createTextNode(text));
    }

    function insertText(el, text, inputType = "insertText") {
        if (!fireBeforeInput(el, inputType, text)) return false;

        let changed = false;
        if (isContentEditable(el)) {
            changed = insertIntoContentEditable(el, text, inputType);
        } else if (isTextInput(el)) {
            changed = insertTextIntoControl(el, text);
        }

        fireInputEvent(el, inputType, text);
        return changed;
    }

    function deleteFromTextControl(el, direction) {
        const value = el.value;
        let start = value.length;
        let end = value.length;

        try {
            if (typeof el.selectionStart === "number") start = el.selectionStart;
            if (typeof el.selectionEnd === "number") end = el.selectionEnd;
        } catch {
            // Ignore.
        }

        let next;
        let caret;

        if (start !== end) {
            next = value.slice(0, start) + value.slice(end);
            caret = start;
        } else if (direction === "forward") {
            next = value.slice(0, start) + value.slice(Math.min(value.length, end + 1));
            caret = start;
        } else {
            next = value.slice(0, Math.max(0, start - 1)) + value.slice(end);
            caret = Math.max(0, start - 1);
        }

        const changed = next !== value;
        if (changed) setNativeValue(el, next);
        setSelectionRange(el, caret, caret);
        return changed;
    }

    function deleteFromContentEditable(el, direction) {
        const selection = getSelectionFor(el);
        if (!selection) return false;

        if (selection.rangeCount > 0 && !selection.isCollapsed) {
            try {
                selection.deleteFromDocument();
                return true;
            } catch {
                return false;
            }
        }

        const command = direction === "forward" ? "forwardDelete" : "delete";
        if (execCommandFor(el, command)) return true;

        // No execCommand support: extend the collapsed range by one character.
        try {
            selection.modify("extend", direction === "forward" ? "forward" : "backward", "character");
            selection.deleteFromDocument();
            return true;
        } catch {
            return false;
        }
    }

    function deleteText(el, direction = "backward") {
        if (!isEditable(el) || isReadOnly(el)) return false;
        const inputType = direction === "forward" ? "deleteContentForward" : "deleteContentBackward";
        if (!fireBeforeInput(el, inputType, null)) return false;

        const changed = isContentEditable(el)
            ? deleteFromContentEditable(el, direction)
            : deleteFromTextControl(el, direction);

        fireInputEvent(el, inputType, null);
        return changed;
    }

    // ── Typing / filling ────────────────────────────────────────────────
    async function type(value, text, options = {}) {
        const el = getElement(value);
        if (!el || !isEditable(el) || el.disabled || text == null) return false;

        const delay = Number(options.delay) || 0;
        const wasFocused = documentFor(el).activeElement === el;

        focusElement(el);

        if (isContentEditable(el) && !wasFocused) placeCaretAtEnd(el);
        else if (isTextInput(el) && !wasFocused) placeCaretAtEnd(el);

        const before = getValue(el);
        const readOnly = isReadOnly(el);
        let changed = false;

        for (const char of Array.from(String(text))) {
            const keydown = createKeyboardEvent(el, "keydown", char, options);
            el.dispatchEvent(keydown);

            if (!keydown.defaultPrevented && !readOnly) {
                if (insertText(el, char)) changed = true;
            }

            el.dispatchEvent(createKeyboardEvent(el, "keyup", char, options));

            if (delay > 0) await sleep(delay);
        }

        if (getValue(el) !== before) fireChange(el);
        return changed || getValue(el) !== before;
    }

    function fillSelect(el, value) {
        const options = Array.from(el.options || []);
        const requested = Array.isArray(value) ? value.map(String) : [String(value)];
        const matched = [];

        for (const request of requested) {
            let option = options.find((candidate) => candidate.value === request) ||
                options.find((candidate) => candidate.label.trim() === request) ||
                options.find((candidate) => candidate.textContent.trim() === request);

            if (!option && /^\d+$/.test(request)) option = options[Number(request)];
            if (option) matched.push(option);
        }

        if (matched.length === 0) return false;

        const before = el.value;

        if (el.multiple) {
            for (const option of options) option.selected = matched.includes(option);
        } else {
            matched[0].selected = true;
            setNativeValue(el, matched[0].value);
        }

        fireInputGeneric(el);
        fireChange(el);
        return el.value !== before || el.multiple;
    }

    function fill(value, nextValue) {
        const el = getElement(value);
        if (!el) return false;

        if (isSelect(el)) return fillSelect(el, nextValue);

        if (isCheckable(el)) {
            const desired = typeof nextValue === "boolean"
                ? nextValue
                : ["true", "1", "on", "checked", "yes"].includes(String(nextValue).toLowerCase());
            return check(el, desired);
        }

        if (!isEditable(el)) return false;

        focusElement(el);

        const before = getValue(el);
        const text = nextValue == null ? "" : String(nextValue);

        if (isContentEditable(el)) {
            selectAllContents(el);
            if (text === "") {
                if (!fireBeforeInput(el, "deleteContentBackward", null)) return false;
                if (!execCommandFor(el, "delete")) {
                    const selection = getSelectionFor(el);
                    try {
                        selection?.deleteFromDocument();
                        if (el.textContent !== "") el.textContent = "";
                    } catch {
                        el.textContent = "";
                    }
                }
                fireInputEvent(el, "deleteContentBackward", null);
            } else {
                insertText(el, text);
            }
        } else {
            selectAllContents(el);
            insertText(el, text);
        }

        if (getValue(el) !== before) fireChange(el);
        return getValue(el) !== before;
    }

    function check(value, checked) {
        const el = getElement(value);
        if (!el) return false;

        const role = el.getAttribute && el.getAttribute("role");
        if (tagOf(el) !== "input" && role === "checkbox") {
            const desired = checked === undefined ? el.getAttribute("aria-checked") !== "true" : !!checked;
            click(el);
            el.setAttribute("aria-checked", String(desired));
            fireInputGeneric(el);
            fireChange(el);
            return true;
        }

        const input = isCheckable(el) && tagOf(el) === "input"
            ? el
            : (el.querySelector && el.querySelector('input[type="checkbox"], input[type="radio"]'));

        if (!input || !("checked" in input)) return false;

        const desired = checked === undefined ? !input.checked : !!checked;
        if (input.checked === desired) return true;

        // Native activation toggles the real state and fires click/input/change.
        click(el);

        if (input.checked !== desired) {
            setCheckedValue(input, desired);
            fireInputGeneric(input);
            fireChange(input);
        }

        return input.checked === desired;
    }

    // ── Focus traversal / select navigation ─────────────────────────────
    const FOCUSABLE_SELECTOR =
        'a[href], area[href], button, input, select, textarea, summary, [contenteditable="true"], [tabindex]';

    function moveFocus(from, backwards) {
        const doc = documentFor(from || document);
        const candidates = Array.from(doc.querySelectorAll(FOCUSABLE_SELECTOR))
            .filter((el) => isFocusable(el) &&
                (el.offsetWidth || el.offsetHeight || el.getClientRects().length));

        if (candidates.length === 0) return false;

        const current = doc.activeElement;
        let index = candidates.indexOf(current);
        if (index === -1) index = backwards ? 0 : -1;

        const next = candidates[(index + (backwards ? -1 : 1) + candidates.length) % candidates.length];
        return next ? focusElement(next) : false;
    }

    function moveSelect(el, key) {
        const options = Array.from(el.options || []);
        if (options.length === 0) return false;

        let index = el.selectedIndex;

        switch (key) {
            case "ArrowDown": index = Math.min(options.length - 1, index + 1); break;
            case "ArrowUp": index = Math.max(0, index - 1); break;
            case "Home": index = 0; break;
            case "End": index = options.length - 1; break;
            case "PageDown": index = Math.min(options.length - 1, index + 10); break;
            case "PageUp": index = Math.max(0, index - 10); break;
            default: return false;
        }

        if (index === el.selectedIndex) return false;
        el.selectedIndex = index;
        fireInputGeneric(el);
        fireChange(el);
        return true;
    }

    // ── Press ────────────────────────────────────────────────────────────
    function submit(value, submitter) {
        let el = getElement(value);
        if (!el) return false;

        if (tagOf(el) !== "form") {
            el = el.form || (typeof el.closest === "function" ? el.closest("form") : null);
        }
        if (!el) return false;

        if (typeof el.requestSubmit === "function") {
            return withTrustedTypes(["submit", "invalid"], () => {
                try {
                    if (submitter) el.requestSubmit(submitter);
                    else el.requestSubmit();
                    return true;
                } catch {
                    try {
                        el.requestSubmit();
                        return true;
                    } catch {
                        return dispatch(el, "submit", { bubbles: true, cancelable: true });
                    }
                }
            });
        }

        return dispatch(el, "submit", { bubbles: true, cancelable: true });
    }

    function press(value, key, options = {}) {
        const el = getElement(value);
        if (!el) return false;

        const info = getKeyInfo(key, options);
        const doc = documentFor(el);

        if (doc.activeElement !== el && isFocusable(el)) focusElement(el);

        const keydown = createKeyboardEvent(el, "keydown", key, options);
        el.dispatchEvent(keydown);

        let activateOnKeyup = false;
        const prevented = keydown.defaultPrevented;

        if (!prevented) {
            if (info.key.length === 1 && info.charCode) {
                const keypress = createKeyboardEvent(el, "keypress", key, options);
                el.dispatchEvent(keypress);

                if (!keypress.defaultPrevented) {
                    if (isEditable(el)) {
                        insertText(el, info.key);
                    } else if (info.key === " " && isSpaceActivatable(el)) {
                        activateOnKeyup = true;
                    }
                }
            } else if (info.key === "Enter") {
                if (isTextarea(el) || isContentEditable(el)) {
                    insertText(el, "\n", "insertLineBreak");
                } else if (isButtonLike(el)) {
                    const { x, y } = resolveTarget(el);
                    activateTarget(el, x, y);
                } else {
                    const form = el.form || (typeof el.closest === "function" ? el.closest("form") : null);
                    if (form) submit(form, isButtonLike(el) ? el : undefined);
                }
            } else if (info.key === "Tab") {
                moveFocus(el, info.shiftKey);
            } else if (info.key === "Backspace" || info.key === "Delete") {
                deleteText(el, info.key === "Delete" ? "forward" : "backward");
            } else if (isSelect(el) &&
                ["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"].includes(info.key)) {
                moveSelect(el, info.key);
            }
        }

        const keyup = createKeyboardEvent(el, "keyup", key, options);
        el.dispatchEvent(keyup);

        if (activateOnKeyup && !keyup.defaultPrevented) {
            if (isCheckable(el)) click(el);
            else {
                const { x, y } = resolveTarget(el);
                activateTarget(el, x, y);
            }
        }

        return !prevented;
    }

    // ── Misc agent helpers ──────────────────────────────────────────────
    function dispatch(value, type, initDict = {}, EventCtor) {
        const target = getElement(value);
        if (!target) return false;

        const event = EventCtor
            ? createSpoofedEvent(EventCtor, type, initDict)
            : createEvent("event", type, initDict, target);

        return target.dispatchEvent(event);
    }

    function keydown(value, key, options = {}) {
        const el = getElement(value);
        if (!el) return null;
        const event = createKeyboardEvent(el, "keydown", key, options);
        el.dispatchEvent(event);
        return event;
    }

    function keyup(value, key, options = {}) {
        const el = getElement(value);
        if (!el) return null;
        const event = createKeyboardEvent(el, "keyup", key, options);
        el.dispatchEvent(event);
        return event;
    }

    function keypress(value, key, options = {}) {
        const el = getElement(value);
        if (!el) return null;
        const event = createKeyboardEvent(el, "keypress", key, options);
        el.dispatchEvent(event);
        return event;
    }

    // ── Install ──────────────────────────────────────────────────────────
    if (addListenerDescriptor) {
        Object.defineProperty(EventTarget.prototype, "addEventListener", {
            ...addListenerDescriptor,
            value: addEventListener,
        });
    } else {
        EventTarget.prototype.addEventListener = addEventListener;
    }

    if (removeListenerDescriptor) {
        Object.defineProperty(EventTarget.prototype, "removeEventListener", {
            ...removeListenerDescriptor,
            value: removeEventListener,
        });
    } else {
        EventTarget.prototype.removeEventListener = removeEventListener;
    }

    // Common on* property handlers.  Window handlers are own properties of the
    // global object in modern engines, so patch `window` too.
    patchEventHandlerTarget(window);
    if (typeof HTMLElement !== "undefined") patchEventHandlerTarget(HTMLElement.prototype);
    if (typeof SVGElement !== "undefined") patchEventHandlerTarget(SVGElement.prototype);
    if (typeof Document !== "undefined") patchEventHandlerTarget(Document.prototype);
    if (typeof HTMLBodyElement !== "undefined") patchEventHandlerTarget(HTMLBodyElement.prototype);
    if (typeof HTMLFrameSetElement !== "undefined") patchEventHandlerTarget(HTMLFrameSetElement.prototype);
    if (typeof Window !== "undefined") patchEventHandlerTarget(Window.prototype);

    const agent = {
        version: "2.0.0",

        click,
        dblclick,
        contextmenu,
        hover,
        mousedown,
        mouseup,
        mousemove,
        drag,

        type,
        fill,
        press,
        focus: focusElement,
        blur: blurElement,
        check,
        selectOption: fillSelect,
        selectText: selectAllContents,
        submit,

        change: fireChange,
        input: (value, data) => {
            const el = getElement(value);
            return el ? fireInputEvent(el, "insertText", data) : null;
        },

        keydown,
        keyup,
        keypress,
        dispatch,
        createEvent: createSpoofedEvent,
        createSpoofedEvent,
        getEventListeners,
    };

    Object.defineProperty(agent, "__installed", { value: true });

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
            console.warn("[Browser Use] unable to expose window.__agent", error);
        }
    }
})();
