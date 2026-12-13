import assert from "node:assert/strict";
import { test } from "node:test";

// controller.js attaches tab listeners at import time, so a minimal browser
// stub must exist before the module is loaded.  Every function reads the
// global lazily, which lets each test install its own tab state.
const listeners = { onRemoved: [], onActivated: [] };

globalThis.browser = {
    tabs: {
        get: async () => {
            throw new Error("browser stub not installed for this test");
        },
        update: async () => {
            throw new Error("browser stub not installed for this test");
        },
        query: async () => [],
        sendMessage: async () => ({ ok: true }),
        onRemoved: { addListener: listener => listeners.onRemoved.push(listener) },
        onActivated: { addListener: listener => listeners.onActivated.push(listener) },
    },
    webNavigation: {
        onCompleted: { addListener() {}, removeListener() {} },
        onErrorOccurred: { addListener() {}, removeListener() {} },
    },
};

const { AgentController } = await import("../src/agent/background/controller.js");

function installTab(initial) {
    const state = { tab: { active: true, title: "", windowId: 1, ...initial }, updates: [] };
    const timers = [];

    state.later = (ms, fn) => {
        timers.push(setTimeout(fn, ms));
    };
    state.cleanup = () => {
        for (const timer of timers) clearTimeout(timer);
        timers.length = 0;
    };

    globalThis.browser.tabs.get = async id => {
        if (Number(id) !== Number(state.tab.id)) {
            throw new Error(`tab ${id} does not exist`);
        }
        return { ...state.tab };
    };
    globalThis.browser.tabs.query = async () => [{ ...state.tab }];
    globalThis.browser.tabs.update = async (id, props) => {
        state.updates.push({ id, ...props });
        if (props.active === true) state.tab.active = true;
        return { ...state.tab };
    };
    globalThis.browser.tabs.sendMessage = async () => ({ ok: true, result: 42 });

    return state;
}

test("navigate waits out a slow commit instead of reporting the previous URL", async (t) => {
    const state = installTab({ id: 1, url: "about:blank", status: "complete" });
    t.after(state.cleanup);

    const target = "https://www.amazon.com/dp/B09WWLMYBZ";

    globalThis.browser.tabs.update = async (id, props) => {
        if (props.url) {
            // The server takes ~1.8 s before the tab leaves the old document;
            // the 15-tick shortcut used to fire at 1.5 s and report the old
            // (blank) tab.  Fission then briefly shows about:blank/loading.
            state.later(1800, () => {
                state.tab.url = "about:blank";
                state.tab.status = "loading";
            });
            state.later(2600, () => {
                state.tab.url = target;
                state.tab.status = "complete";
                state.tab.title = "Product";
            });
        }
        return { ...state.tab };
    };

    const started = Date.now();
    const result = await AgentController.navigate(1, { url: target, timeoutMs: 8000 });

    assert.ok(Date.now() - started >= 2400, "should wait for the real commit");
    assert.equal(result.url, target);
    assert.equal(result.status, "complete");
    assert.equal(result.tabStatus, "complete");
    assert.equal(result.title, "Product");
});

test("evaluate waits for a loading tab instead of throwing immediately", async (t) => {
    const state = installTab({ id: 2, url: "https://example.test/", status: "loading" });
    t.after(state.cleanup);

    state.later(350, () => {
        state.tab.status = "complete";
    });

    const result = await AgentController.evaluate(2, { expression: "1 + 41" });
    assert.equal(result.result, 42);
});

test("evaluate still fails clearly on a blank document", async (t) => {
    const state = installTab({ id: 3, url: "about:blank", status: "complete" });
    t.after(state.cleanup);

    await assert.rejects(
        () => AgentController.evaluate(3, { expression: "1 + 1" }),
        /no loaded document/,
    );
});

test("snapshot does not activate the user's tab", async (t) => {
    const state = installTab({ id: 4, url: "https://example.test/", status: "complete", active: false });
    t.after(state.cleanup);

    globalThis.browser.tabs.sendMessage = async () => ({
        ok: true,
        html: "<p>x</p>",
        pendingFrames: 0,
    });

    await AgentController.page(4, "snapshot", {});

    assert.equal(
        state.updates.filter(update => update.active === true).length,
        0,
        "background-safe actions must not steal focus",
    );
});

test("click stays in the background unless focus is explicitly requested", async (t) => {
    const state = installTab({ id: 5, url: "https://example.test/", status: "complete", active: false });
    t.after(state.cleanup);

    globalThis.browser.tabs.sendMessage = async () => ({ ok: true });

    await AgentController.page(5, "click", { selector: "#go" });

    assert.equal(
        state.updates.filter(update => update.active === true).length,
        0,
        "an ordinary click must not yank the user's tab",
    );

    await AgentController.page(5, "click", { selector: "#go", focus: true });

    assert.ok(
        state.updates.some(update => update.active === true),
        "focus:true opts into bringing the tab forward",
    );
});

test("evaluate falls back when the harness is unavailable", async (t) => {
    const state = installTab({ id: 6, url: "https://example.test/", status: "complete" });
    t.after(state.cleanup);

    globalThis.browser.tabs.sendMessage = async () => {
        throw new Error("Agent harness is not available on example.test.");
    };
    globalThis.browser.tabs.executeScript = async () => [42];

    const result = await AgentController.evaluate(6, { expression: "1 + 41" });

    assert.equal(result.result, 42);
    assert.equal(result.world, "isolated");
});

test("the extension does not rebind the agent when the user switches tabs", () => {
    assert.equal(
        listeners.onActivated.length,
        0,
        "a manual tab switch must not redirect the agent's bound tab",
    );
});

test("the first implicit command locks onto the tab the agent started with", async (t) => {
    AgentController.clearBoundTab();

    const tabs = new Map([
        [9, { id: 9, active: true, url: "https://nine.test/", status: "complete", windowId: 1 }],
        [10, { id: 10, active: true, url: "https://ten.test/", status: "complete", windowId: 1 }],
    ]);

    globalThis.browser.tabs.get = async id => {
        const tab = tabs.get(Number(id));
        if (!tab) throw new Error(`tab ${id} does not exist`);
        return { ...tab };
    };
    globalThis.browser.tabs.query = async () => [{ ...tabs.get(9) }];

    t.after(() => AgentController.clearBoundTab());

    assert.equal(await AgentController.resolveTargetTabId(null), 9);
    assert.equal(AgentController.boundTabId, 9);

    // The user activates another tab.  The agent must stay on 9.
    tabs.get(9).active = false;
    globalThis.browser.tabs.query = async () => [{ ...tabs.get(10) }];

    assert.equal(
        await AgentController.resolveTargetTabId(null),
        9,
        "implicit commands must keep using the bound tab",
    );
});

test("an explicit tabId establishes the working tab", async (t) => {
    AgentController.clearBoundTab();

    const state = installTab({ id: 11, url: "https://eleven.test/", status: "complete" });
    t.after(() => {
        AgentController.clearBoundTab();
        state.cleanup();
    });

    assert.equal(await AgentController.resolveTargetTabId(11), 11);
    assert.equal(AgentController.boundTabId, 11);
});

test("evaluate uses a privileged MAIN-world injection when the harness is blocked", async (t) => {
    let seen = null;
    globalThis.browser.scripting = {
        executeScript: async details => {
            seen = details;
            return [{ result: 42 }];
        },
    };
    t.after(() => { delete globalThis.browser.scripting; });

    const result = await AgentController.evaluateInMainWorldViaScripting(1, {
        expression: "1 + 41",
    });

    assert.equal(result.world, "main");
    assert.equal(result.result, 42);
    assert.equal(seen.world, "MAIN");
    assert.equal(seen.target.tabId, 1);
    assert.equal(typeof seen.func, "function");
});

test("the MAIN-world injection reports user errors instead of retrying them", async (t) => {
    globalThis.browser.scripting = {
        executeScript: async () => [{ error: new Error("boom from the page") }],
    };
    t.after(() => { delete globalThis.browser.scripting; });

    await assert.rejects(
        () => AgentController.evaluateInMainWorldViaScripting(1, { expression: "1" }),
        /boom from the page/,
    );
});

test("the MAIN-world injection yields when the API is unavailable", async (t) => {
    globalThis.browser.scripting = {
        executeScript: async () => { throw new Error("world MAIN unsupported"); },
    };
    t.after(() => { delete globalThis.browser.scripting; });

    assert.equal(
        await AgentController.evaluateInMainWorldViaScripting(1, { expression: "1" }),
        null,
    );
});

test("a read-only background timeout retries once with the tab activated", async (t) => {
    const state = installTab({ id: 12, url: "https://example.test/", status: "complete", active: false });
    t.after(state.cleanup);

    let calls = 0;
    globalThis.browser.tabs.sendMessage = async () => {
        calls += 1;
        if (calls === 1) {
            throw new Error("Agent page request timed out after 120000ms (action=snapshot)");
        }
        return { ok: true, tree: "recovered" };
    };

    const result = await AgentController.page(12, "snapshot", {});

    assert.deepEqual(result, { ok: true, tree: "recovered" });
    assert.equal(calls, 2, "the action should be retried once");
    assert.ok(
        state.updates.some(update => update.active === true),
        "the fallback must activate the throttled tab",
    );
});

test("an interactive timeout is not silently re-run", async (t) => {
    const state = installTab({ id: 13, url: "https://example.test/", status: "complete", active: false });
    t.after(state.cleanup);

    let calls = 0;
    globalThis.browser.tabs.sendMessage = async () => {
        calls += 1;
        throw new Error("Agent page request timed out after 120000ms (action=click)");
    };

    await assert.rejects(
        () => AgentController.page(13, "click", { selector: "#go" }),
        /timed out/,
    );

    assert.equal(calls, 1, "a click must not be repeated after a timeout");
    assert.equal(
        state.updates.filter(update => update.active === true).length,
        0,
        "an interactive failure must not steal focus implicitly",
    );
});

test("click detects a delayed SPA history.pushState route change and clears snapshot revisions", async (t) => {
    const startUrl = "https://studentaid.gov/fafsa/review";
    const nextUrl = "https://studentaid.gov/fafsa/signature";
    const state = installTab({ id: 14, url: startUrl, status: "complete", active: true });
    t.after(state.cleanup);

    globalThis.browser.tabs.sendMessage = async (_id, msg) => {
        if (msg.action === "snapshot") {
            return { ok: true, tree: '- button "Provide Signature" [ref=e1]', refs: [], url: startUrl, title: "Review" };
        }
        // Simulate an XHR validation (~220ms) before the SPA calls history.pushState().
        state.later(220, () => {
            state.tab.url = nextUrl;
            state.tab.status = "complete";
        });
        return { ok: true, tag: "button", ref: "e1", role: "button", name: "Provide Signature" };
    };

    await AgentController.snapshot(14, {});
    assert.ok(AgentController.revision(14), "snapshot revision should be recorded before click");

    const result = await AgentController.page(14, "click", { selector: "@e1" });

    assert.equal(result.navigated, true);
    assert.equal(result.navigationStatus, "complete");
    assert.equal(result.navigatedUrl, nextUrl);
    assert.equal(AgentController.revision(14), null, "outgoing document revision must be invalidated");
});

test("batch close deduplicates, skips stale tabs and clears the binding", async () => {
    const removed = [];
    browser.tabs.query = async () => [{ id: 2 }, { id: 3 }, { id: 4 }];
    browser.tabs.remove = async ids => removed.push(ids);
    AgentController.setBoundTab(3);
    const close = tabIds => AgentController.execute(0, { action: "tab_close", tabIds });
    assert.deepEqual(await close([2, 3, 9, 2]), {
        ok: true, closed: [2, 3], failed: [{ id: 9, error: "tab does not exist" }],
    });
    assert.equal(AgentController.boundTabId, null);
    assert.equal((await close([9])).ok, false);
    for (const ids of [[], [0], ["2"], null]) await assert.rejects(close(ids), /tabIds/);
    assert.deepEqual(removed, [[2, 3]]);
});
