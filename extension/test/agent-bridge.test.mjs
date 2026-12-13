import assert from "node:assert/strict";
import { test } from "node:test";

// controller.js registers a tabs.onRemoved listener at import time; bridge.js
// imports it for status/binding.  Nothing else touches browser at import.
globalThis.browser = {
    tabs: {
        onRemoved: { addListener() {} },
        onActivated: { addListener() {} },
    },
};

const { BrowserUseBridge } = await import("../src/agent/background/bridge.js");

function resetBridge() {
    BrowserUseBridge.clearReconnect();
    BrowserUseBridge.started = true;
    BrowserUseBridge.paused = false;
    BrowserUseBridge.lastReplacedAt = 0;
    BrowserUseBridge.replacedWarningShown = true; // keep the test output quiet
    BrowserUseBridge.warningShown = true;
    BrowserUseBridge.config = {
        enabled: true,
        url: "ws://127.0.0.1:19455",
        secret: "test-secret",
    };
}

test("a 4002 replacement retries once, then yields", () => {
    resetBridge();

    // A reloaded background racing its predecessor: retry after the loser
    // has had time to disappear.
    BrowserUseBridge.onClose({ code: 4002, reason: "Replaced by a newer extension connection" });

    assert.equal(BrowserUseBridge.paused, false);
    assert.notEqual(BrowserUseBridge.reconnectTimer, null);
    assert.ok(BrowserUseBridge.lastReplacedAt > 0);

    // A second replacement inside the cooldown means another live instance
    // owns the hub.  Do not start a ping-pong; stay idle.
    BrowserUseBridge.onClose({ code: 4002, reason: "Replaced by a newer extension connection" });

    assert.equal(BrowserUseBridge.paused, true);
    assert.match(BrowserUseBridge.lastError, /Another browser instance/);

    BrowserUseBridge.clearReconnect();
});

test("a 4001 auth rejection pauses without a retry", () => {
    resetBridge();

    BrowserUseBridge.onClose({ code: 4001, reason: "Unauthorized" });

    assert.equal(BrowserUseBridge.paused, true);
    assert.equal(BrowserUseBridge.reconnectTimer, null);
    assert.match(BrowserUseBridge.lastError, /Handshake rejected/);
});

test("a normal disconnect keeps the ordinary reconnect backoff", () => {
    resetBridge();

    BrowserUseBridge.onClose({ code: 1006, reason: "" });

    assert.equal(BrowserUseBridge.paused, false);
    assert.notEqual(BrowserUseBridge.reconnectTimer, null);

    BrowserUseBridge.clearReconnect();
});

test("installer pairing is time limited, loopback only and persisted before connection", async t => {
    const writes = [];
    const pairing = { port: 21001, secret: "fixture", expires: Date.now() - 1, url: "wss://example.org" };
    browser.storage = {
        managed: { get: async () => ({ pairing }) },
        local: { set: async value => writes.push(value) },
    };
    t.after(() => { delete browser.storage; });
    await BrowserUseBridge.importPairing();
    pairing.expires += 60000;
    pairing.port = 65536;
    await BrowserUseBridge.importPairing();
    pairing.port = 21001;
    await BrowserUseBridge.importPairing();
    assert.deepEqual(writes, [{ browser_use_bridge: {
        enabled: true, url: "ws://127.0.0.1:21001", secret: "fixture",
    } }]);
});
