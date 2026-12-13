// agent/background/network.js — per-tab webRequest tracker and route mocking.
//
// Firefox MV2 can use blocking webRequest listeners.  Listeners are attached
// lazily on the first tracking/route request so tabs that never use the agent
// pay nothing.  All work is scoped by tabId and the listeners detach when the
// last tracked tab closes.

const MAX_REQUESTS = 500;
const TRACKED_TYPES = new Set(["xmlhttprequest", "fetch", "document"]);

// tabId -> { tracking, requests: [], byId: Map, routes: Map }
const states = new Map();

let listeners = null;
let tabListenerAttached = false;

function stateFor(tabId, create = false) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) throw new Error("network: a numeric tabId is required");

    let state = states.get(id);
    if (!state && create) {
        state = { tracking: false, requests: [], byId: new Map(), routes: new Map() };
        states.set(id, state);
    }

    return state || null;
}

function activeTabIds() {
    return [...states.keys()];
}

function matchesUrlPattern(pattern, url) {
    if (pattern instanceof RegExp) {
        pattern.lastIndex = 0;
        return pattern.test(url);
    }

    const text = String(pattern == null ? "" : pattern).trim();
    if (!text) return false;

    if (text.includes("*")) {
        const source = text
            .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*");
        try {
            return new RegExp(source).test(url);
        } catch {
            return false;
        }
    }

    return url.includes(text);
}

function findRoute(state, url) {
    if (!state) return null;

    for (const route of state.routes.values()) {
        if (matchesUrlPattern(route.urlPattern, url)) return route;
    }

    return null;
}

function routeBodyText(route) {
    if (route.body == null) return "";
    if (typeof route.body === "string") return route.body;
    if (route.body instanceof ArrayBuffer) return new TextDecoder().decode(route.body);
    return JSON.stringify(route.body);
}

function dataUrlForRoute(route) {
    const body = routeBodyText(route);
    const type = route.contentType || (typeof route.body === "object" ? "application/json" : "text/plain");
    return `data:${type};charset=utf-8,${encodeURIComponent(body)}`;
}

function upsertHeader(headers, name, value) {
    const lower = name.toLowerCase();
    const existing = headers.find(header => header.name.toLowerCase() === lower);

    if (value == null) {
        return headers.filter(header => header.name.toLowerCase() !== lower);
    }

    if (existing) existing.value = String(value);
    else headers.push({ name, value: String(value) });

    return headers;
}

// Bounded preview of a POST body.  `formData` is already structured; raw
// bytes are decoded as UTF-8 text so JSON/form payloads are readable in the
// request list without buffering unbounded uploads.
const MAX_BODY_PREVIEW = 16384;

function extractRequestBody(requestBody) {
    if (!requestBody) return null;
    if (requestBody.formData) return requestBody.formData;

    if (Array.isArray(requestBody.raw) && requestBody.raw.length) {
        try {
            const decoder = new TextDecoder("utf-8", { fatal: false });
            const text = requestBody.raw
                .map(part => (part && part.bytes ? decoder.decode(part.bytes, { stream: true }) : ""))
                .join("") + decoder.decode();

            return text.length > MAX_BODY_PREVIEW ? `${text.slice(0, MAX_BODY_PREVIEW)}…` : text;
        } catch {
            return null;
        }
    }

    return null;
}

function recordRequest(state, details) {
    if (!state.tracking || !TRACKED_TYPES.has(details.type)) return;

    const record = {
        id: details.requestId,
        url: details.url,
        method: details.method,
        type: details.type,
        tabId: details.tabId,
        startedAt: Date.now(),
        status: null,
        ok: null,
        timeMs: null,
        contentType: null,
        error: null,
        fromCache: null,
        requestBody: extractRequestBody(details.requestBody),
    };

    state.requests.push(record);
    state.byId.set(record.id, record);

    if (state.requests.length > MAX_REQUESTS) {
        const dropped = state.requests.splice(0, state.requests.length - MAX_REQUESTS);
        for (const item of dropped) state.byId.delete(item.id);
    }
}

function finishRequest(state, details, patch) {
    if (!state) return;

    const record = state.byId.get(details.requestId);
    if (!record) return;

    Object.assign(record, patch);
    if (record.startedAt) record.timeMs = Date.now() - record.startedAt;
}

function onBeforeRequest(details) {
    const state = states.get(details.tabId);
    if (!state) return {};

    recordRequest(state, details);

    const route = findRoute(state, details.url);
    if (!route) return {};

    if (route.abort) return { cancel: true };
    if (route.redirectUrl) return { redirectUrl: route.redirectUrl };
    if (route.body != null && route.redirectViaData === true) {
        return { redirectUrl: dataUrlForRoute(route) };
    }

    return {};
}

function onBeforeSendHeaders(details) {
    const state = states.get(details.tabId);
    if (!state) return {};

    const route = findRoute(state, details.url);
    if (!route || !route.headers) return {};

    const headers = details.requestHeaders || [];

    for (const [name, value] of Object.entries(route.headers)) {
        upsertHeader(headers, name, value);
    }

    return { requestHeaders: headers };
}

function onHeadersReceived(details) {
    const state = states.get(details.tabId);
    if (!state) return {};

    let headers = details.responseHeaders || [];

    finishRequest(state, details, {
        status: details.statusCode,
        ok: details.statusCode >= 200 && details.statusCode < 400,
        contentType: (headers.find(header => header.name.toLowerCase() === "content-type") || {}).value || null,
        fromCache: details.fromCache ?? null,
    });

    const route = findRoute(state, details.url);
    if (!route) return {};

    const wantsBody = route.body != null;
    const wantsContentType = !!route.contentType;
    const wantsStatus = Number.isFinite(Number(route.status)) && Number(route.status) > 0;

    if (!wantsBody && !wantsContentType && !wantsStatus) return {};

    if (wantsBody) {
        const body = routeBodyText(route);
        const bytes = new TextEncoder().encode(body);
        const contentType = route.contentType ||
            (typeof route.body === "object" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8");

        headers = upsertHeader(headers, "content-type", contentType);
        headers = upsertHeader(headers, "content-length", String(bytes.byteLength));
        headers = upsertHeader(headers, "content-encoding", null);
        headers = upsertHeader(headers, "access-control-allow-origin", "*");
        headers = upsertHeader(headers, "access-control-allow-headers", "*");
        headers = upsertHeader(headers, "access-control-allow-methods", "*");

        try {
            if (browser.webRequest && typeof browser.webRequest.filterResponseData === "function") {
                const filter = browser.webRequest.filterResponseData(details.requestId);
                let written = false;

                const write = () => {
                    if (written) return;
                    written = true;
                    try {
                        filter.write(bytes);
                    } catch {
                        // Stream already closed.
                    }
                };

                filter.ondata = () => write();
                filter.onstop = () => {
                    write();
                    try {
                        filter.close();
                    } catch {
                        // Ignore.
                    }
                };
                filter.onerror = () => {
                    try {
                        filter.disconnect();
                    } catch {
                        // Ignore.
                    }
                };
            }
        } catch {
            // filterResponseData is Firefox-only; fall through with headers.
        }
    } else if (wantsContentType) {
        // Override the MIME type only.  Installing filterResponseData here
        // would replace the server's body with the empty route body and
        // content-length: 0.
        headers = upsertHeader(headers, "content-type", route.contentType);
    }

    const response = { responseHeaders: headers };

    // Best effort: Firefox may ignore statusLine on onHeadersReceived.
    if (Number.isFinite(Number(route.status)) && Number(route.status) > 0) {
        const status = Number(route.status);
        response.statusLine = `HTTP/1.1 ${status} ${route.statusText || (status === 204 ? "No Content" : "OK")}`;
    }

    return response;
}

function onCompleted(details) {
    const state = states.get(details.tabId);
    if (!state) return;

    finishRequest(state, details, {
        status: details.statusCode,
        ok: details.statusCode >= 200 && details.statusCode < 400,
        fromCache: details.fromCache ?? null,
    });
}

function onErrorOccurred(details) {
    const state = states.get(details.tabId);
    if (!state) return;

    finishRequest(state, details, {
        status: 0,
        ok: false,
        error: details.error,
    });
}

function attachListeners() {
    if (listeners || typeof browser === "undefined" || !browser.webRequest) return;

    const filter = { urls: ["<all_urls>"] };

    try {
        // `requestBody` is what makes details.requestBody available for POSTs.
        browser.webRequest.onBeforeRequest.addListener(onBeforeRequest, filter, ["blocking", "requestBody"]);
        browser.webRequest.onBeforeSendHeaders.addListener(onBeforeSendHeaders, filter, ["blocking", "requestHeaders"]);
        browser.webRequest.onHeadersReceived.addListener(onHeadersReceived, filter, ["blocking", "responseHeaders"]);
        browser.webRequest.onCompleted.addListener(onCompleted, filter);
        browser.webRequest.onErrorOccurred.addListener(onErrorOccurred, filter);

        listeners = { filter };
    } catch (error) {
        listeners = null;
        throw new Error(`Unable to attach webRequest listeners: ${error.message}`);
    }

    if (!tabListenerAttached && browser.tabs && browser.tabs.onRemoved) {
        tabListenerAttached = true;
        browser.tabs.onRemoved.addListener(tabId => {
            states.delete(tabId);
            if (states.size === 0) detachListeners();
        });
    }
}

function detachListeners() {
    if (!listeners) return;

    try {
        browser.webRequest.onBeforeRequest.removeListener(onBeforeRequest);
        browser.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeaders);
        browser.webRequest.onHeadersReceived.removeListener(onHeadersReceived);
        browser.webRequest.onCompleted.removeListener(onCompleted);
        browser.webRequest.onErrorOccurred.removeListener(onErrorOccurred);
    } catch {
        // Ignore.
    }

    listeners = null;
}

function ensureNetwork(tabId) {
    attachListeners();
    return stateFor(tabId, true);
}

function requestFilter(options = {}) {
    const filter = options.filter;
    let matcher = null;

    if (filter != null && filter !== "") {
        if (filter instanceof RegExp) {
            matcher = url => {
                filter.lastIndex = 0;
                return filter.test(url);
            };
        } else {
            const text = String(filter);
            const asRegex = /^\/(.+)\/([gimsuy]*)$/.exec(text);

            if (asRegex) {
                try {
                    // `g`/`y` make test() stateful across requests.
                    const flags = asRegex[2].replace(/[gy]/g, "");
                    const regex = new RegExp(asRegex[1], flags);
                    matcher = url => regex.test(url);
                } catch {
                    matcher = url => url.includes(text);
                }
            } else {
                const needle = text.toLowerCase();
                matcher = url => url.toLowerCase().includes(needle);
            }
        }
    }

    const method = options.method ? String(options.method).toUpperCase() : null;
    const status = options.status == null ? null : String(options.status);
    const type = options.type ? String(options.type).toLowerCase() : null;

    return record => {
        if (matcher && !matcher(record.url)) return false;
        if (method && String(record.method).toUpperCase() !== method) return false;
        if (type && String(record.type).toLowerCase() !== type) return false;

        if (status != null) {
            const actual = record.status == null ? "" : String(record.status);
            if (actual !== status) return false;
        }

        return true;
    };
}

// ── Public API ───────────────────────────────────────────────────────────
export function requests(tabId, options = {}) {
    const state = ensureNetwork(tabId);

    // Listeners attach lazily, so the first call cannot have observed the
    // page's earlier traffic.  Say so instead of returning a silent 0.
    const justStartedTracking = !state.tracking;
    state.tracking = true;

    let list = state.requests.slice();
    const matches = requestFilter(options);

    list = list.filter(matches);

    if (options.clear === true) {
        state.requests.length = 0;
        state.byId.clear();
    }

    const limit = Math.max(1, Math.min(Number(options.limit) || 200, MAX_REQUESTS));

    return {
        ok: true,
        tabId: Number(tabId),
        tracking: true,
        justStartedTracking,
        count: list.length,
        requests: list.slice(-limit).map(record => ({ ...record })),
    };
}

export function route(tabId, options = {}) {
    if (!options.urlPattern && !options.url) {
        throw new Error("route: urlPattern is required");
    }

    const state = ensureNetwork(tabId);
    const id = String(options.id || options.urlPattern || options.url);

    const entry = {
        id,
        urlPattern: options.urlPattern || options.url,
        abort: !!options.abort,
        status: options.status == null ? null : Number(options.status),
        statusText: options.statusText || null,
        body: options.body,
        contentType: options.contentType || null,
        headers: options.headers || null,
        redirectUrl: options.redirectUrl || null,
        redirectViaData: !!options.redirectViaData,
        createdAt: Date.now(),
    };

    state.routes.set(id, entry);

    return {
        ok: true,
        tabId: Number(tabId),
        route: { ...entry },
        routes: [...state.routes.keys()],
    };
}

export function unroute(tabId, urlPattern) {
    const state = stateFor(tabId);
    if (!state) return { ok: true, tabId: Number(tabId), removed: 0, routes: [] };

    let removed = 0;

    if (urlPattern == null) {
        removed = state.routes.size;
        state.routes.clear();
    } else {
        for (const [id, entry] of state.routes) {
            if (id === String(urlPattern) || String(entry.urlPattern) === String(urlPattern)) {
                state.routes.delete(id);
                removed += 1;
            }
        }
    }

    const remaining = [...state.routes.keys()];
    releaseIdleState(tabId);

    return { ok: true, tabId: Number(tabId), removed, routes: remaining };
}

// A tab that only ever used route() has no reason to keep blocking
// webRequest listeners after its last route is removed.  Keep the state when
// request tracking is active, because the tracker still needs those events.
function releaseIdleState(tabId) {
    const id = Number(tabId);
    const state = states.get(id);
    if (!state) return;

    if (!state.tracking && state.routes.size === 0) {
        states.delete(id);
        if (states.size === 0) detachListeners();
    }
}

export function clearTab(tabId) {
    const removed = states.delete(Number(tabId));
    if (states.size === 0) detachListeners();
    return { ok: true, tabId: Number(tabId), removed };
}

export function networkTabs() {
    return activeTabIds().map(tabId => {
        const state = states.get(tabId);
        return {
            tabId,
            tracking: state.tracking,
            requests: state.requests.length,
            routes: [...state.routes.keys()],
        };
    });
}
