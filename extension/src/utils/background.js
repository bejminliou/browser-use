import { BrowserUseBridge } from "../agent/background/bridge.js";

window.BrowserUseBridge = BrowserUseBridge;
BrowserUseBridge.start().catch(error => console.error("Browser Use failed to start", error));
