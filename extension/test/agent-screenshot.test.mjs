import assert from "node:assert/strict";
import { test } from "node:test";

const PAGE = {
    ok: true,
    width: 800,
    height: 600,
    viewportWidth: 800,
    viewportHeight: 600,
    scrollX: 0,
    scrollY: 0,
};

let captureTabCalls = [];
let visibleCalls = [];
let updateCalls = [];
let captureTabImpl = async () => "data:image/jpeg;base64,T0ZGU0NSRUVO";

globalThis.browser = {
    tabs: {
        get: async tabId => ({ id: tabId, windowId: 1, active: false }),
        update: async (id, props) => {
            updateCalls.push({ id, props });
            return { id, windowId: 1, active: props.active === true };
        },
        sendMessage: async (tabId, message) => {
            if (message.action === "get_page_rect") return PAGE;
            throw new Error(`unexpected agent action: ${message.action}`);
        },
        captureTab: async (tabId, options) => {
            captureTabCalls.push({ tabId, options });
            return await captureTabImpl(tabId, options);
        },
        captureVisibleTab: async (windowId, options) => {
            visibleCalls.push({ windowId, options });
            return "data:image/jpeg;base64,VklTSUJMRQ==";
        },
    },
};

const { takeScreenshot } = await import("../src/agent/background/screenshot.js");

function reset() {
    captureTabCalls = [];
    visibleCalls = [];
    updateCalls = [];
    captureTabImpl = async () => "data:image/jpeg;base64,T0ZGU0NSRUVO";
}

test("a background screenshot uses captureTab without activating the tab", async () => {
    reset();

    const result = await takeScreenshot(7, { annotate: false, format: "jpeg" });

    assert.equal(captureTabCalls.length, 1);
    assert.equal(captureTabCalls[0].tabId, 7);
    assert.equal(updateCalls.length, 0, "the user's tab must stay active");
    assert.equal(visibleCalls.length, 0);
    assert.equal(result.dataUrl, "data:image/jpeg;base64,T0ZGU0NSRUVO");
    assert.equal(result.usage.width, 800);
    assert.equal(result.usage.height, 600);
});

test("captureVisibleTab is only a fallback and reports the activation", async () => {
    reset();
    captureTabImpl = async () => {
        throw new Error("captureTab unavailable for this tab");
    };

    const result = await takeScreenshot(7, { annotate: false, format: "jpeg" });

    assert.equal(captureTabCalls.length, 1);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].props, { active: true });
    assert.equal(visibleCalls.length, 1);
    assert.equal(result.dataUrl, "data:image/jpeg;base64,VklTSUJMRQ==");
    assert.ok(
        result.notes.some(note => /activated/.test(note)),
        "the result must explain that the tab was activated",
    );
});

test("captureTab is preferred for annotated captures too", async () => {
    reset();

    globalThis.browser.tabs.sendMessage = async (tabId, message) => {
        if (message.action === "get_page_rect") return PAGE;
        if (message.action === "render_annotations") {
            return { ok: true, annotations: [], scrollX: 0, scrollY: 0, targetRect: null };
        }
        if (message.action === "next_frame") return { ok: true };
        if (message.action === "clear_annotations") return { ok: true };
        throw new Error(`unexpected agent action: ${message.action}`);
    };

    const result = await takeScreenshot(7, { annotate: true, format: "jpeg" });

    assert.equal(captureTabCalls.length, 1);
    assert.equal(updateCalls.length, 0);
    assert.equal(visibleCalls.length, 0);
    assert.equal(result.annotate, true);
});
