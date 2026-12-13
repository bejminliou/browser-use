// agent/background/controller.js — stateful per-tab agent command dispatcher.
//
// Every command goes through AgentController.execute(tabId, cmd).  Page-level
// work is delegated to agent/page/harness.js through the
// { target: 'agent-page' } RPC bridge in utils/inject.js.

import { diffSnapshots, computeSnapshotDelta, snapshotComparisonText } from "./diff.js";
import { readUrl } from "./read.js";
import { takeScreenshot } from "./screenshot.js";
import { clearFrames, frameRoute } from "./frames.js";
import * as Network from "./network.js";

const PAGE_TIMEOUT = 120000;
const NAVIGATION_TIMEOUT = 30000;

const BOUND_TAB_STORAGE_KEY = "browser_use_bound_tab";

// Read-only actions are safe to retry after activating a throttled background
// tab.  Interactive actions are not retried: repeating a click or fill could
// duplicate its side effects.
const READ_ONLY_PAGE_ACTIONS = new Set([
    "ping", "snapshot", "read_dom", "frame_status", "text", "locate",
    "get_storage", "get_page_rect", "get_element_rect", "react_tree", "react_inspect",
]);

// tabId -> { revision, tree, comparison, refs, url, title, at }
const revisions = new Map();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function actionOf(cmd) {
    if (!cmd || typeof cmd !== "object") return null;
    return cmd.action || cmd.command || (typeof cmd.type === "string" && cmd.type !== "agent" ? cmd.type : null);
}

function pickParams(cmd) {
    const params = { ...cmd };
    delete params.action;
    delete params.command;
    delete params.tabId;
    delete params.cmd;
    return params;
}

function isConnectionError(message) {
    return /receiving end does not exist|could not establish connection|message port closed|message manager disconnected|page navigated before the agent request finished/i.test(String(message));
}

// Firefox/Zen may briefly expose an empty about:blank document while a
// cross-process (Fission) navigation swaps the tab into its new content
// process.  Treat it as a placeholder, not the destination page.
function isBlankUrl(url) {
    const value = String(url || "");
    return value === "" || value === "about:blank" || value.startsWith("about:blank#");
}

async function getTab(tabId) {
    const id = Number(tabId);
    if (!Number.isFinite(id)) throw new Error("agent: a numeric tabId is required");
    return browser.tabs.get(id);
}

async function waitForNavigation(tabId, previousUrl, timeoutMs = NAVIGATION_TIMEOUT, targetUrl = null) {
    const id = Number(tabId);
    const allowBlank = targetUrl != null && isBlankUrl(targetUrl);

    // The "no navigation happened" shortcut below is only safe when the caller
    // did not ask for a specific destination (back/forward/reload).  With an
    // explicit cross-document target, a tab that still reports the previous
    // URL as "complete" is a navigation that has not committed yet, not a
    // no-op: heavy sites can take longer than the shortcut's window before
    // Firefox starts loading.
    const allowNoNavigationShortcut = targetUrl == null;
    const deadline = Date.now() + timeoutMs;

    return new Promise(resolve => {
        let settled = false;
        let timer = null;

        const finish = status => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(status);
        };

        const cleanup = () => {
            try {
                browser.webNavigation.onCompleted.removeListener(onCompleted);
                browser.webNavigation.onErrorOccurred.removeListener(onError);
            } catch {
                // Ignore.
            }
            if (timer) clearTimeout(timer);
        };

        const onCompleted = async details => {
            if (details.tabId !== id || details.frameId !== 0) return;
            if (!allowBlank && isBlankUrl(details.url)) return;

            // A completed placeholder can be followed immediately by the real
            // navigation; verify the tab still points at a usable document.
            await sleep(50);
            try {
                const tab = await browser.tabs.get(id);
                if (!tab || tab.status !== "complete") return;
                if (!allowBlank && isBlankUrl(tab.url)) return;
                finish("complete");
            } catch {
                finish("closed");
            }
        };

        const onError = async details => {
            if (details.tabId !== id || details.frameId !== 0) return;
            if (!allowBlank && isBlankUrl(details.url)) return;

            // NS_BINDING_ABORTED is routine when an outgoing document or an
            // intermediate redirect is cancelled.  It says nothing about the
            // destination: let polling/onCompleted settle that navigation
            // instead of reporting the cancellation as the result.
            if (/NS_BINDING_ABORTED|NS_BINDING_REDIRECTED/i.test(String(details.error || ""))) {
                return;
            }

            await sleep(80);
            try {
                const tab = await browser.tabs.get(id);
                if (!tab) {
                    finish("closed");
                    return;
                }
                if (tab.status === "loading") return;
                if (tab.status === "complete" && !isBlankUrl(tab.url) && tab.url !== previousUrl) {
                    finish("complete");
                    return;
                }
                finish("error");
            } catch {
                finish("closed");
            }
        };

        try {
            browser.webNavigation.onCompleted.addListener(onCompleted);
            browser.webNavigation.onErrorOccurred.addListener(onError);
        } catch {
            // webNavigation may be unavailable; fall back to polling below.
        }

        timer = setTimeout(() => finish("timeout"), timeoutMs);

        // Hash/SPA navigations never fire onCompleted; detect them quickly.
        // Tab status can be stale for a tick after tabs.update(), so also
        // require either a URL change or an observed loading phase.
        (async () => {
            let sawLoading = false;
            let ticks = 0;

            while (!settled && Date.now() < deadline) {
                await sleep(100);
                ticks += 1;

                try {
                    const tab = await browser.tabs.get(id);
                    if (!tab) {
                        finish("closed");
                        return;
                    }

                    if (tab.status === "loading") sawLoading = true;

                    const usableUrl = allowBlank || !isBlankUrl(tab.url);
                    if (tab.status === "complete" && usableUrl &&
                        (sawLoading || (tab.url && tab.url !== previousUrl))) {
                        finish("complete");
                        return;
                    }

                    // No navigation actually occurred (e.g. back with no
                    // history).  Never use this shortcut while a load is still
                    // in progress: the tab can report "complete" on the old
                    // document for a tick before the new request commits.
                    // It is also unsafe for an explicit goto(), where the same
                    // stale "complete" state means the new request has not
                    // started yet.
                    if (allowNoNavigationShortcut && ticks >= 15 && !sawLoading &&
                        tab.status === "complete" && tab.url === previousUrl) {
                        finish("complete");
                        return;
                    }
                } catch {
                    finish("closed");
                    return;
                }
            }
        })();
    });
}

// After a navigation reports "complete", Firefox can still be swapping the tab
// into a new content process; tabs.get briefly returns the about:blank
// placeholder with status "loading".  Wait that out so callers see the
// destination page rather than a transient blank document.  A real page that
// is merely still loading is reported as such by navigationReportStatus().
async function readSettledTab(tabId, { allowBlank = false, timeoutMs = 2000 } = {}) {
    const id = Number(tabId);

    let tab = await browser.tabs.get(id).catch(() => null);
    if (!tab) return null;
    if (allowBlank || !isBlankUrl(tab.url)) return tab;

    await waitForNavigation(id, "", timeoutMs);

    return await browser.tabs.get(id).catch(() => null);
}

// Prefer the navigation wait result, but do not call a blank/loading tab
// "complete": that is exactly the placeholder race callers used to see.
function navigationReportStatus(status, tab, { allowBlank = false } = {}) {
    if (status !== "complete") return status;
    if (!tab) return "closed";
    if (allowBlank) return "complete";
    return tab.status === "complete" && !isBlankUrl(tab.url) ? "complete" : "loading";
}

async function describeTab(tab) {
    return {
        id: tab.id,
        windowId: tab.windowId,
        active: tab.active,
        pinned: tab.pinned,
        index: tab.index,
        url: tab.url,
        title: tab.title,
        status: tab.status,
    };
}

function isEnterKey(key) {
    const value = String(key == null ? "" : key).trim().toLowerCase();
    return value === "enter" || value === "numpadenter";
}

// Actions that commonly navigate (form submits, SPA routes, link buttons).
function navigatesOnAction(action, params = {}) {
    if (action === "click" || action === "dblclick" || action === "select") return true;
    return action === "press" && isEnterKey(params.key ?? params.chord);
}

// Give the page a beat to start loading, then wait for the navigation to
// finish so the next command does not read a half-loaded or outgoing document.
async function navigationStart(tabId, previousUrl, delayMs = 120) {
    const id = Number(tabId);

    await sleep(delayMs);

    let tab;
    let navigated = false;

    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            tab = await browser.tabs.get(id);
        } catch {
            return { navigated: false, navigationStatus: "closed" };
        }

        if (!tab) return { navigated: false, navigationStatus: "closed" };

        navigated = tab.status === "loading" ||
            (!!previousUrl && !!tab.url && tab.url !== previousUrl);
        if (navigated) break;

        if (attempt < 3) await sleep(75);
    }

    if (!navigated) return { navigated: false, navigationStatus: tab.status || "complete" };

    const wasPushState = tab.status === "complete";
    const status = await waitForNavigation(id, previousUrl, 10000);

    // A history.pushState() URL change leaves tab.status === "complete", so
    // waitForNavigation finishes on its first poll (~100ms).  Give the SPA
    // router a short beat to begin mounting the new route before returning.
    if (wasPushState) await sleep(100);

    let navigatedUrl = tab.url || previousUrl || "";
    // Click/Enter navigations hit the same Fission placeholder window as
    // navigate(); keep the reported URL on the destination page.
    const settledTab = await readSettledTab(id);
    if (settledTab && settledTab.url) navigatedUrl = settledTab.url;

    return {
        navigated: true,
        navigationStatus: status,
        navigatedUrl,
    };
}

// Attach navigation metadata to an action result after the page settles.
async function settleAfterAction(tabId, previousUrl, result, delayMs = 120) {
    const navigation = await navigationStart(tabId, previousUrl, delayMs);
    if (!navigation.navigated) return result;

    // The recorded tree/refs belong to the document being replaced.
    revisions.delete(Number(tabId));

    const base = result && typeof result === "object" ? result : { result };
    return { ...base, ...navigation };
}

function bumpRevision(tabId, snapshot) {
    const previous = revisions.get(Number(tabId));
    const revision = (previous ? previous.revision : 0) + 1;

    const entry = {
        revision,
        tree: snapshot.tree || "",
        comparison: snapshotComparisonText(snapshot.tree || ""),
        refs: snapshot.refs || [],
        url: snapshot.url || "",
        title: snapshot.title || "",
        // Snapshot modes are not interchangeable: refs, scoping and pruning
        // all change the tree, so a delta across a mode change would be a
        // meaningless splice.
        interactive: snapshot.interactive === true,
        compact: snapshot.compact === true,
        urls: snapshot.urls === true,
        selector: snapshot.selector == null ? null : snapshot.selector,
        at: Date.now(),
    };

    revisions.set(Number(tabId), entry);
    return { previous, entry };
}

export class AgentController {
    // Sticky target for external callers (MCP, CLI, palette) that omit tabId.
    // Set by the first resolved command and by tab_new / tab_switch /
    // tab_bind; cleared when the tab closes.  Manual tab switches do not
    // redirect it, so the agent keeps working where it started.
    static boundTabId = null;

    // Timestamp of the last time boundTabId was set or successfully used.
    static boundAt = 0;

    // True only when the binding came from an explicit tab_bind.  It makes
    // one-off commands with an explicit tabId target that tab without
    // replacing the pin.
    static explicitlyPinned = false;

    // Resolves once the persisted binding has been read back from storage.
    // Extension reloads used to forget the target tab entirely, so commands
    // without an explicit tabId hit whatever tab happened to be active.
    static bindingRestored = null;

    static async restoreBoundTab() {
        if (AgentController.bindingRestored) return AgentController.bindingRestored;

        AgentController.bindingRestored = (async () => {
            try {
                const store = browser.storage && browser.storage.local;
                if (!store) return;

                const stored = await store.get(BOUND_TAB_STORAGE_KEY);
                const saved = stored && stored[BOUND_TAB_STORAGE_KEY];
                if (!saved || AgentController.boundTabId != null) return;

                const id = Number(saved.boundTabId);
                if (!Number.isFinite(id)) return;

                const tab = await browser.tabs.get(id).catch(() => null);
                if (!tab) {
                    await store.remove(BOUND_TAB_STORAGE_KEY).catch(() => {});
                    return;
                }

                AgentController.boundTabId = id;
                AgentController.boundAt = Number(saved.boundAt) || Date.now();
                AgentController.explicitlyPinned = saved.explicitlyPinned === true;
            } catch {
                // A broken storage area must not block tab resolution.
            }
        })();

        return AgentController.bindingRestored;
    }

    static persistBoundTab() {
        try {
            const store = browser.storage && browser.storage.local;
            if (!store) return;

            const value = AgentController.boundTabId == null
                ? null
                : {
                    boundTabId: AgentController.boundTabId,
                    boundAt: AgentController.boundAt,
                    explicitlyPinned: AgentController.explicitlyPinned,
                };

            const write = value
                ? store.set({ [BOUND_TAB_STORAGE_KEY]: value })
                : store.remove(BOUND_TAB_STORAGE_KEY);

            if (write && typeof write.catch === "function") write.catch(() => {});
        } catch {
            // Persistence is best effort.
        }
    }

    static setBoundTab(tabId, { pinned = false } = {}) {
        const id = Number(tabId);
        if (!Number.isFinite(id)) return null;

        const changed = AgentController.boundTabId !== id ||
            AgentController.explicitlyPinned !== (pinned === true);

        AgentController.boundTabId = id;
        AgentController.boundAt = Date.now();
        AgentController.explicitlyPinned = pinned === true;

        // Commands resolve the same tab repeatedly; only write on a change.
        if (changed) AgentController.persistBoundTab();
        return id;
    }

    static clearBoundTab() {
        const hadBinding = AgentController.boundTabId != null || AgentController.explicitlyPinned;

        AgentController.boundTabId = null;
        AgentController.boundAt = 0;
        AgentController.explicitlyPinned = false;

        if (hadBinding) AgentController.persistBoundTab();
    }

    // Resolve the tab a command should run against.
    //
    //   1. An explicit numeric tabId wins, once verified to still exist.
    //   2. Otherwise the sticky bound tab, if it is still open.
    //   3. Otherwise the active tab in the last focused window.
    static async resolveTargetTabId(explicitTabId) {
        await AgentController.restoreBoundTab();

        if (explicitTabId !== null && explicitTabId !== undefined && explicitTabId !== "") {
            const requested = Number(explicitTabId);

            if (Number.isFinite(requested)) {
                const tab = await browser.tabs.get(requested).catch(() => null);
                if (tab) {
                    const resolved = tab.id ?? requested;
                    // An explicit command also establishes the working tab,
                    // unless the caller pinned one on purpose.
                    if (!AgentController.explicitlyPinned) AgentController.setBoundTab(resolved);
                    return resolved;
                }

                throw new Error(`agent: tab ${requested} does not exist`);
            }
        }

        if (AgentController.boundTabId != null) {
            const boundId = Number(AgentController.boundTabId);
            const tab = await browser.tabs.get(boundId).catch(() => null);

            if (tab) {
                AgentController.boundAt = Date.now();
                return tab.id ?? boundId;
            }

            AgentController.clearBoundTab();
        }

        let [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
        if (!active) [active] = await browser.tabs.query({ active: true });

        if (!active || active.id == null) {
            throw new Error("agent: no active tab is available; pass tabId or open a tab");
        }

        // Lock onto the tab the agent started working on.  The user's later
        // tab switches must not redirect implicit commands.
        AgentController.setBoundTab(active.id);
        return active.id;
    }

    // tab_list / tab_new never need a target tab.  read only needs one when it
    // has no explicit URL.
    static requiresTab(action, params) {
        if (action === "tab_close" && params.tabIds !== undefined) return false;
        if (action === "tab_list" || action === "tab_new") return false;
        if (action === "read" && params.url) return false;
        return true;
    }

    static async execute(tabId, cmd = {}) {
        const action = actionOf(cmd);

        if (!action) throw new Error("agent: command is missing an action");

        // Explicit pin/unpin: { action: 'tab_bind', tabId: number | null }.
        // null (or an omitted tabId) resets to the active tab.
        if (action === "tab_bind") {
            const requested = cmd.tabId !== undefined
                ? cmd.tabId
                : cmd.params && typeof cmd.params === "object" && "tabId" in cmd.params
                    ? cmd.params.tabId
                    : tabId;

            return await AgentController.tabBind(requested);
        }

        const extra = cmd.params && typeof cmd.params === 'object' ? cmd.params : {};
        const params = { ...extra, ...pickParams(cmd) };
        delete params.params;

        if (params.tabIds !== undefined &&
            (action !== "tab_close" || cmd.tabId != null || params.id != null || (tabId != null && tabId !== 0))) {
            throw new Error("tabIds requires tab_close without a single tabId");
        }
        const requestedTabId = cmd.tabId ?? tabId ?? (action === "tab_close" ? params.id : null);
        const id = AgentController.requiresTab(action, params)
            ? await AgentController.resolveTargetTabId(requestedTabId)
            : requestedTabId;

        switch (action) {
            case "navigate":
                return await AgentController.navigate(id, params);
            case "back":
                return await AgentController.back(id);
            case "forward":
                return await AgentController.forward(id);
            case "reload":
                return await AgentController.reload(id, params);

            case "tab_list":
                return await AgentController.tabList();
            case "tab_new":
                return await AgentController.tabNew(params);
            case "tab_switch":
                return await AgentController.tabSwitch(id, params);
            case "tab_close":
                return await AgentController.tabClose(id, params);
            case "url":
                return await AgentController.url(id);
            case "title":
                return await AgentController.title(id);

            case "snapshot":
                return await AgentController.snapshot(id, params);
            case "diff_snapshot":
                return await AgentController.diffSnapshot(id, params);
            case "screenshot":
                return await takeScreenshot(id, params);
            case "read":
                return await readUrl(params.url || null, id, params);

            case "click":
            case "dblclick":
            case "contextmenu":
            case "hover":
            case "drag":
            case "set_files":
            case "fill":
            case "type":
            case "press":
            case "check":
            case "uncheck":
            case "select":
            case "scroll":
            case "focus":
            case "blur":
            case "wait":
            case "locate":
            case "move_mouse":
            case "push_state":
            case "react_tree":
            case "react_inspect":
            case "text":
                return await AgentController.page(id, action, params);

            case "evaluate":
                return await AgentController.evaluate(id, params);

            case "cookies_get":
                return await AgentController.cookiesGet(id, params);
            case "cookies_set":
                return await AgentController.cookiesSet(id, params);
            case "storage_get":
                return await AgentController.page(id, "get_storage", params);
            case "storage_set":
                return await AgentController.page(id, "set_storage", params);

            case "requests":
                return Network.requests(id, params);
            case "route":
                return Network.route(id, params);
            case "unroute":
                return Network.unroute(id, params.urlPattern ?? params.url);

            case "ping":
                return { ok: true, ...(await AgentController.page(id, "ping", {}, 2500)) };

            default:
                throw new Error(`agent: unknown action '${action}'`);
        }
    }

    static async page(tabId, action, params = {}, timeoutMs = PAGE_TIMEOUT) {
        const id = Number(tabId);
        if (!Number.isFinite(id)) throw new Error("agent: a numeric tabId is required");

        const settles = navigatesOnAction(action, params);

        let previousUrl = "";
        if (settles) {
            const before = await browser.tabs.get(id).catch(() => null);
            previousUrl = before ? before.url || "" : "";
        }

        // Background tabs throttle timers and requestAnimationFrame.  That is
        // acceptable for normal commands, and captureTab handles background
        // screenshots, so activation is opt-in: pass `focus: true` when the
        // caller actually wants the tab brought to the front.
        const focusTab = async () => {
            const tab = await browser.tabs.get(id);

            if (tab && !tab.active) {
                await browser.tabs.update(id, { active: true });
                await sleep(50);
            }
        };

        const route = frameRoute(id, action, params, timeoutMs);
        const send = async () => {
            if (params.focus === true) await focusTab();
            return route.send();
        };

        const settle = async result => {
            if (!settles) return result;
            const settled = await settleAfterAction(id, previousUrl, result, 120);
            if (settled?.navigated || !route.frameId) return settled;
            const child = await route.navigation();
            return child ? { ok: true, ...settled, ...child } : settled;
        };

        try {
            return await settle(await send());
        } catch (error) {
            const message = String(error && error.message ? error.message : error);

            if (isConnectionError(message)) {
                // Click/Enter/select often commit a navigation, which can tear
                // down the message port before the reply arrives.  A navigating
                // tab is success, and retrying would repeat the action on the
                // new document.
                if (settles) {
                    const navigation = await navigationStart(id, previousUrl, 150);
                    if (navigation.navigated) {
                        revisions.delete(id);
                        return {
                            ok: true,
                            ...navigation,
                        };
                    }
                }
                if (route.frameId) {
                    const child = await route.navigation();
                    if (child) return { ok: true, ...child };
                    throw error;
                }
                if (!settles) {
                    // Perception/state actions can also race a redirect or an
                    // async navigation the page started on its own.  Wait for
                    // that navigation to settle before retrying against the
                    // document it lands on.
                    const tab = await browser.tabs.get(id).catch(() => null);
                    if (tab && tab.status === "loading") {
                        await waitForNavigation(id, "", Math.min(10000, timeoutMs));
                    } else if (tab && isBlankUrl(tab.url)) {
                        // A Fission placeholder usually resolves in a tick; do
                        // not stall on a genuinely blank tab.
                        await waitForNavigation(id, "", 3000);
                    } else {
                        await sleep(150);
                    }
                }

                // One retry covers injection racing a freshly navigated tab.
                await sleep(250);
                try {
                    return await settle(await send());
                } catch (retryError) {
                    throw new Error(
                        `Agent harness is not reachable in tab ${id}. Reload the tab so ` +
                        `utils/inject.js can inject agent/page/harness.js.`
                    );
                }
            }

            // Background tabs throttle timers and some layout work.  For safe
            // read-only actions, fall back to the old foreground behavior
            // once: activate the tab and retry.
            if (READ_ONLY_PAGE_ACTIONS.has(action) &&
                /timed out|timeout|not visible|not reachable|background|hidden/i.test(message)) {
                const tab = await browser.tabs.get(id).catch(() => null);
                if (tab && !tab.active) {
                    await focusTab();
                    try {
                        return await settle(await send());
                    } catch {
                        // Report the original failure below.
                    }
                }
            }

            throw new Error(message.replace(/^(?:Error:\s*)+/i, ""));
        }
    }

    // ── Navigation & tabs ────────────────────────────────────────────────
    static async navigate(tabId, params) {
        const url = params.url;
        if (!url) throw new Error("navigate: url is required");

        const tab = await getTab(tabId);
        const previousUrl = tab.url;

        await browser.tabs.update(Number(tabId), { url });
        const status = await waitForNavigation(
            tabId,
            previousUrl,
            Number(params.timeoutMs) || NAVIGATION_TIMEOUT,
            url
        );

        revisions.delete(Number(tabId));

        const updated = await readSettledTab(tabId, { allowBlank: isBlankUrl(url) });
        if (!updated) throw new Error(`navigate: tab ${tabId} was closed during navigation`);
        return {
            ok: status !== "error",
            ...(await describeTab(updated)),
            status: navigationReportStatus(status, updated, { allowBlank: isBlankUrl(url) }),
            tabStatus: updated.status,
        };
    }

    static async back(tabId) {
        const tab = await getTab(tabId);
        const previousUrl = tab.url;

        await browser.tabs.goBack(Number(tabId));
        const status = await waitForNavigation(tabId, previousUrl);

        revisions.delete(Number(tabId));

        const updated = await readSettledTab(tabId);
        if (!updated) throw new Error(`back: tab ${tabId} was closed during navigation`);
        return {
            ok: status !== "error",
            ...(await describeTab(updated)),
            status: navigationReportStatus(status, updated),
            tabStatus: updated.status,
        };
    }

    static async forward(tabId) {
        const tab = await getTab(tabId);
        const previousUrl = tab.url;

        await browser.tabs.goForward(Number(tabId));
        const status = await waitForNavigation(tabId, previousUrl);

        revisions.delete(Number(tabId));

        const updated = await readSettledTab(tabId);
        if (!updated) throw new Error(`forward: tab ${tabId} was closed during navigation`);
        return {
            ok: status !== "error",
            ...(await describeTab(updated)),
            status: navigationReportStatus(status, updated),
            tabStatus: updated.status,
        };
    }

    static async reload(tabId, params = {}) {
        const tab = await getTab(tabId);
        const previousUrl = tab.url;

        await browser.tabs.reload(Number(tabId), { bypassCache: !!params.bypassCache });
        const status = await waitForNavigation(tabId, previousUrl);

        revisions.delete(Number(tabId));

        const updated = await readSettledTab(tabId);
        if (!updated) throw new Error(`reload: tab ${tabId} was closed during navigation`);
        return {
            ok: status !== "error",
            ...(await describeTab(updated)),
            status: navigationReportStatus(status, updated),
            tabStatus: updated.status,
        };
    }

    static async tabList() {
        const tabs = await browser.tabs.query({});

        return {
            ok: true,
            tabs: tabs.map(tab => ({
                id: tab.id,
                windowId: tab.windowId,
                active: tab.active,
                pinned: tab.pinned,
                index: tab.index,
                url: tab.url,
                title: tab.title,
            })),
        };
    }

    static async tabNew(params = {}) {
        const tab = await browser.tabs.create({
            url: params.url,
            // Agent-created tabs stay in the background unless explicitly
            // requested, so opening one does not yank the user's view.
            active: params.active === true,
            windowId: params.windowId,
        });

        AgentController.setBoundTab(tab.id);

        let status = "complete";
        if (params.url) {
            status = await waitForNavigation(
                tab.id,
                "",
                Number(params.timeoutMs) || NAVIGATION_TIMEOUT,
                params.url
            );
        }

        const updated = await readSettledTab(tab.id, { allowBlank: !params.url || isBlankUrl(params.url) });
        if (!updated) throw new Error("tab_new: the new tab was closed during navigation");
        return {
            ok: status !== "error",
            ...(await describeTab(updated)),
            status: navigationReportStatus(status, updated, { allowBlank: !params.url || isBlankUrl(params.url) }),
            tabStatus: updated.status,
        };
    }

    static async tabSwitch(tabId, params = {}) {
        const tab = await getTab(tabId);

        await browser.tabs.update(Number(tabId), { active: true });
        AgentController.setBoundTab(tab.id ?? Number(tabId));

        if (params.focusWindow !== false) {
            try {
                await browser.windows.update(tab.windowId, { focused: true });
            } catch {
                // Window focus is best effort.
            }
        }

        return { ok: true, ...(await describeTab(await browser.tabs.get(Number(tabId)))) };
    }

    static async tabBind(tabId) {
        if (tabId === null || tabId === undefined || tabId === "") {
            AgentController.clearBoundTab();
            return { ok: true, boundTabId: null };
        }

        const id = Number(tabId);
        if (!Number.isFinite(id)) throw new Error("tab_bind: tabId must be a number or null");

        const tab = await browser.tabs.get(id);
        AgentController.setBoundTab(tab.id ?? id, { pinned: true });

        return {
            ok: true,
            boundTabId: AgentController.boundTabId,
            ...(await describeTab(tab)),
        };
    }

    static async tabClose(tabId, params = {}) {
        if (params.tabIds !== undefined) {
            const ids = params.tabIds;
            if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
                throw new Error("tabIds must be a non-empty array of positive integers");
            }
            const open = new Set((await browser.tabs.query({})).map(tab => tab.id));
            const closed = [], failed = [];
            for (const id of new Set(ids)) {
                if (open.has(id)) closed.push(id);
                else failed.push({ id, error: "tab does not exist" });
            }
            if (closed.length) await browser.tabs.remove(closed);
            for (const id of closed) AgentController.clear(id);
            return { ok: closed.length > 0, closed, failed };
        }
        const id = Number(params.id ?? tabId);

        await browser.tabs.remove(id);
        AgentController.clear(id);

        return { ok: true, closed: id };
    }

    static async url(tabId) {
        const tab = await getTab(tabId);
        return { ok: true, url: tab.url, tabId: Number(tabId) };
    }

    static async title(tabId) {
        const tab = await getTab(tabId);
        return { ok: true, title: tab.title, tabId: Number(tabId) };
    }

    // ── Perception ───────────────────────────────────────────────────────
    static async snapshot(tabId, params = {}) {
        const snapshot = await AgentController.page(tabId, "snapshot", params);
        const { previous, entry } = bumpRevision(tabId, snapshot);

        if (params.delta) {
            const modeChanged = !!previous && (
                previous.interactive !== entry.interactive ||
                previous.compact !== entry.compact ||
                previous.urls !== entry.urls ||
                previous.selector !== entry.selector
            );

            const delta = computeSnapshotDelta(
                modeChanged ? null : previous,
                entry,
                snapshot.tree,
                snapshot.refs,
                "snapshot"
            );
            const payload = modeChanged ? { ...delta, reason: "mode-changed" } : delta;

            return {
                ok: true,
                ...payload,
                tabId: Number(tabId),
                url: snapshot.url,
                title: snapshot.title,
                count: (snapshot.refs || []).length,
                interactive: entry.interactive,
                compact: entry.compact,
                selector: entry.selector,
            };
        }

        return {
            ok: true,
            kind: "full",
            revision: entry.revision,
            baseRevision: previous ? previous.revision : null,
            tree: snapshot.tree,
            refs: snapshot.refs,
            removedRefs: snapshot.removedRefs || [],
            count: (snapshot.refs || []).length,
            interactive: entry.interactive,
            compact: entry.compact,
            selector: entry.selector,
            landmarksCollapsed: snapshot.landmarksCollapsed || 0,
            url: snapshot.url,
            title: snapshot.title,
            tabId: Number(tabId),
        };
    }

    static async diffSnapshot(tabId, params = {}) {
        if (params.before != null && params.after != null) {
            return {
                ok: true,
                ...diffSnapshots(params.before, params.after),
            };
        }

        const snapshot = await AgentController.page(tabId, "snapshot", params);
        const { previous, entry } = bumpRevision(tabId, snapshot);

        const baseTree = previous ? previous.comparison : "";
        const nextTree = entry.comparison;
        const diff = diffSnapshots(baseTree, nextTree);

        return {
            ok: true,
            tabId: Number(tabId),
            baseRevision: previous ? previous.revision : null,
            revision: entry.revision,
            url: snapshot.url,
            title: snapshot.title,
            refs: snapshot.refs,
            ...diff,
        };
    }

    // ── State ────────────────────────────────────────────────────────────
    // Privileged MAIN-world injection.  Unlike harness.js (a page script),
    // this is compiled and injected by the browser, so it does not depend on
    // the page CSP allowing Function()/eval.  It returns null when the API or
    // world is unavailable so evaluate() can fall back to tabs.executeScript.
    static async evaluateInMainWorldViaScripting(tabId, params = {}) {
        if (!browser.scripting || typeof browser.scripting.executeScript !== "function") return null;

        let func;
        try {
            func = params.expression != null
                ? new Function(`return (async () => (${params.expression}))();`)
                : new Function(`return (async () => {\n${params.code}\n})();`);
        } catch (error) {
            // The extension's own default CSP can forbid constructing a
            // function. No page code ran, so the isolated fallback is safe.
            if (error.name === "EvalError" || /blocked by CSP/i.test(error.message)) return null;
            throw new Error(`evaluate failed: ${error && error.message ? error.message : error}`);
        }

        let results;
        try {
            results = await browser.scripting.executeScript({
                target: { tabId: Number(tabId), frameIds: [params.frameId ?? 0] },
                world: "MAIN",
                func,
            });
        } catch {
            return null;
        }

        const first = Array.isArray(results) ? results[0] : null;
        if (first && first.error) {
            throw new Error(`evaluate failed: ${first.error.message || first.error}`);
        }

        return {
            ok: true,
            result: first && first.result !== undefined ? first.result : null,
            world: "main",
        };
    }

    static async evaluate(tabId, params = {}) {
        if (params.expression == null && params.code == null) {
            throw new Error("evaluate: expression or code is required");
        }

        let tab = await getTab(tabId);

        // A navigation that was reported complete can still leave the tab on a
        // Fission placeholder for a moment; give it a short window to finish
        // instead of rejecting work the page is already able to run.
        if (tab.status !== "complete") {
            await waitForNavigation(Number(tabId), "", 5000);
            tab = await browser.tabs.get(Number(tabId)).catch(() => null);
            if (!tab) throw new Error(`evaluate: tab ${tabId} was closed while loading`);
        }

        if (tab.status !== "complete") {
            throw new Error(
                `evaluate: tab ${tabId} is still loading (status=${tab.status}); ` +
                "wait for it to finish or use browser_wait for a specific selector"
            );
        }

        if (isBlankUrl(tab.url)) {
            // A complete blank document is usually the placeholder in a
            // process swap; retry once before giving up.
            await sleep(150);
            tab = await browser.tabs.get(Number(tabId)).catch(() => null);

            if (!tab || isBlankUrl(tab.url)) {
                throw new Error(
                    `evaluate: tab ${tabId} has no loaded document (${tab ? tab.url || "about:blank" : "closed"}); ` +
                    "navigate to a page first"
                );
            }
        }

        // Prefer the MAIN-world harness: tabs.executeScript runs in the
        // isolated content-script world, where page globals and expando props
        // (window.editCourse, el.__reactProps$...) are invisible.
        try {
            return await AgentController.page(tabId, "evaluate", params);
        } catch (error) {
            const message = String(error && error.message ? error.message : error);

            // Only fall back when the code never ran: harness missing/older,
            // or the page CSP blocked Function()/eval in the MAIN world.
            const harnessUnavailable = /harness is not (?:reachable|available)|not reachable in tab|unknown agent action/i.test(message);
            const evalBlocked = /content security policy|unsafe-eval|blocked by csp|evalerror/i.test(message);

            if (!harnessUnavailable && !evalBlocked) throw error;
        }

        // A privileged MAIN-world injection bypasses the page CSP without
        // evaluating code through the page.  Prefer it over the isolated
        // content-script world, where page globals are invisible.
        const mainWorld = await AgentController.evaluateInMainWorldViaScripting(tabId, params);
        if (mainWorld) return mainWorld;

        let source;

        if (params.expression != null) {
            source = `(async function () { return (${params.expression}); })()`;
        } else {
            source = `(async function () {\n${params.code}\n})()`;
        }

        try {
            const results = await browser.tabs.executeScript(Number(tabId), {
                code: source,
                frameId: params.frameId ?? 0,
                runAt: "document_idle",
            });

            return {
                ok: true,
                result: results && results.length ? results[0] : null,
                world: "isolated",
            };
        } catch (error) {
            throw new Error(`evaluate failed: ${error.message}`);
        }
    }

    static async cookiesGet(tabId, params = {}) {
        const tab = await getTab(tabId);
        const url = params.url || tab.url;

        if (!url) throw new Error("cookies_get: this tab has no URL; pass an explicit url");

        const query = { url };
        if (params.name) query.name = params.name;
        if (params.domain) {
            delete query.url;
            query.domain = params.domain;
            if (params.name) query.name = params.name;
        }

        const cookies = await browser.cookies.getAll(query);

        return {
            ok: true,
            url,
            count: cookies.length,
            cookies: cookies.map(cookie => ({
                name: cookie.name,
                value: cookie.value,
                domain: cookie.domain,
                path: cookie.path,
                secure: cookie.secure,
                httpOnly: cookie.httpOnly,
                sameSite: cookie.sameSite,
                session: cookie.session,
                expirationDate: cookie.expirationDate,
                hostOnly: cookie.hostOnly,
            })),
        };
    }

    static async cookiesSet(tabId, params = {}) {
        if (!params.name) throw new Error("cookies_set: name is required");
        if (params.value == null) throw new Error("cookies_set: value is required");

        const tab = await getTab(tabId);
        const url = params.url || tab.url;
        if (!url) throw new Error("cookies_set: url is required for this tab");

        const details = {
            url,
            name: params.name,
            value: String(params.value),
        };

        for (const key of ["domain", "path", "secure", "httpOnly", "sameSite", "expirationDate", "storeId"]) {
            if (params[key] != null) details[key] = params[key];
        }

        const cookie = await browser.cookies.set(details);

        return {
            ok: !!cookie,
            cookie: cookie ? { name: cookie.name, domain: cookie.domain, path: cookie.path } : null,
        };
    }

    // ── Introspection helpers ────────────────────────────────────────────
    static revision(tabId) {
        const entry = revisions.get(Number(tabId));
        if (!entry) return null;
        return {
            revision: entry.revision,
            url: entry.url,
            title: entry.title,
            refs: entry.refs.length,
            at: entry.at,
        };
    }

    static invalidate(tabId) {
        revisions.delete(Number(tabId));
    }

    static clear(tabId) {
        const id = Number(tabId);

        revisions.delete(id);
        clearFrames(id);
        Network.clearTab(id);

        if (AgentController.boundTabId === id) {
            AgentController.clearBoundTab();
        }
    }
}

browser.tabs.onRemoved.addListener(tabId => AgentController.clear(tabId));

// Deliberately no browser.tabs.onActivated listener: the agent follows its
// bound tab, not the user.  An explicit tab_bind selects a different tab; the
// first command without a bound tab adopts whatever tab is active then.
