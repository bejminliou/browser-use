import { BrowserUseBridge } from "../agent/background/bridge.js";

window.BrowserUseBridge = BrowserUseBridge;
BrowserUseBridge.start().catch(error => console.error("Browser Use failed to start", error));

browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== "install-harness" || !sender.tab) return;
    return browser.scripting.executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
        world: "MAIN",
        files: ["scripts/hooks/spoof.js", "agent/page/harness.js"],
    }).then(() => true);
});
