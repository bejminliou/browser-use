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

const { OrangeBridge } = await import("../src/agent/background/bridge.js");

function resetBridge() {
    OrangeBridge.clearReconnect();
    OrangeBridge.started = true;
    OrangeBridge.paused = false;
    OrangeBridge.lastReplacedAt = 0;
    OrangeBridge.replacedWarningShown = true; // keep the test output quiet
    OrangeBridge.warningShown = true;
    OrangeBridge.config = {
        enabled: true,
        url: "ws://127.0.0.1:19455",
        secret: "test-secret",
    };
}

test("a 4002 replacement retries once, then yields", () => {
    resetBridge();

    // A reloaded background racing its predecessor: retry after the loser
    // has had time to disappear.
    OrangeBridge.onClose({ code: 4002, reason: "Replaced by a newer extension connection" });

    assert.equal(OrangeBridge.paused, false);
    assert.notEqual(OrangeBridge.reconnectTimer, null);
    assert.ok(OrangeBridge.lastReplacedAt > 0);

    // A second replacement inside the cooldown means another live instance
    // owns the hub.  Do not start a ping-pong; stay idle.
    OrangeBridge.onClose({ code: 4002, reason: "Replaced by a newer extension connection" });

    assert.equal(OrangeBridge.paused, true);
    assert.match(OrangeBridge.lastError, /Another browser instance/);

    OrangeBridge.clearReconnect();
});

test("a 4001 auth rejection pauses without a retry", () => {
    resetBridge();

    OrangeBridge.onClose({ code: 4001, reason: "Unauthorized" });

    assert.equal(OrangeBridge.paused, true);
    assert.equal(OrangeBridge.reconnectTimer, null);
    assert.match(OrangeBridge.lastError, /Handshake rejected/);
});

test("a normal disconnect keeps the ordinary reconnect backoff", () => {
    resetBridge();

    OrangeBridge.onClose({ code: 1006, reason: "" });

    assert.equal(OrangeBridge.paused, false);
    assert.notEqual(OrangeBridge.reconnectTimer, null);

    OrangeBridge.clearReconnect();
});
