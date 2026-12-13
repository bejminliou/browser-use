// agent/background/bridge.js — localhost WebSocket bridge to an external
// MCP / CLI daemon (browser-mcp, Claude Code, Codex, OpenCode, menu bar app).
//
// The persistent MV2 background page owns one WebSocket to
// ws://127.0.0.1:19455.  The daemon authenticates with a shared secret and
// forwards commands straight into AgentController.execute().
//
// Configuration lives in browser.storage.local under `browser_use_bridge`:
//
//   { enabled: true, url: 'ws://127.0.0.1:19455', secret: '<token>' }
//
// From about:debugging -> Inspect (background console):
//
//   await BrowserUseBridge.setSecret('<token>')   // persists + reconnects
//   BrowserUseBridge.status()
//   BrowserUseBridge.reconnect()
//
// Zero dependencies: uses the WebSocket global provided by the platform.

import { AgentController } from "./controller.js";

const STORAGE_KEY = "browser_use_bridge";
const PROTOCOL_VERSION = "3.0.0";
const CLIENT_NAME = "browser-use";

const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    url: "ws://127.0.0.1:19455",
    secret: "",
});

// Reconnect delays: 500ms -> 1000ms -> 2000ms -> 2500ms (capped).  A daemon
// started after the extension is picked up within ~2 seconds.
const BACKOFF_MS = [500, 1000, 2000];
const MAX_BACKOFF_MS = 2500;

const AUTH_REJECTED_CODE = 4001;
const REPLACED_BY_NEWER_CODE = 4002;
const WS_OPEN = 1;

// A reloaded background can briefly race the previous one for the hub.  Retry
// once after the loser has had time to disappear; if the replacement happens
// again inside the cooldown, another live instance owns the hub, so stay idle
// rather than starting a reconnect ping-pong.
const REPLACED_RETRY_MS = 10000;
const REPLACED_COOLDOWN_MS = 60000;

function normalizeConfig(value) {
    const source = value && typeof value === "object" ? value : {};

    return {
        enabled: source.enabled !== false,
        url: typeof source.url === "string" && source.url.trim()
            ? source.url.trim()
            : DEFAULT_CONFIG.url,
        secret: typeof source.secret === "string" ? source.secret : DEFAULT_CONFIG.secret,
    };
}

function configKey(config) {
    return `${config.enabled}\n${config.url}\n${config.secret}`;
}

function userAgent() {
    try {
        return typeof navigator !== "undefined" && navigator.userAgent
            ? navigator.userAgent
            : "";
    } catch {
        return "";
    }
}

export class BrowserUseBridge {
    static started = false;
    static config = { ...DEFAULT_CONFIG };

    static socket = null;
    static connected = false;
    static handshaken = false;

    // Set after a 4001 close.  No reconnect until storage changes or
    // reconnect() is called explicitly.
    static paused = false;

    static attempts = 0;
    static reconnectTimer = null;
    static generation = 0;
    static warningShown = false;
    static replacedWarningShown = false;
    static lastReplacedAt = 0;

    static lastError = null;
    static lastClose = null;
    static connectedAt = null;

    // ── Lifecycle ────────────────────────────────────────────────────────

    static async start() {
        if (BrowserUseBridge.started) return BrowserUseBridge.status();

        BrowserUseBridge.started = true;
        BrowserUseBridge.lastReplacedAt = 0;

        try {
            browser.storage.onChanged.addListener(BrowserUseBridge.onStorageChanged);
        } catch (error) {
            BrowserUseBridge.lastError = `storage listener unavailable: ${error.message}`;
        }

        await BrowserUseBridge.importPairing();
        await BrowserUseBridge.loadConfig();

        BrowserUseBridge.debug("start", {
            url: BrowserUseBridge.config.url,
            enabled: BrowserUseBridge.config.enabled,
            hasSecret: !!BrowserUseBridge.config.secret,
        });

        if (BrowserUseBridge.config.enabled) BrowserUseBridge.connect();

        return BrowserUseBridge.status();
    }

    static stop() {
        BrowserUseBridge.started = false;

        try {
            browser.storage.onChanged.removeListener(BrowserUseBridge.onStorageChanged);
        } catch {
            // Ignore.
        }

        BrowserUseBridge.clearReconnect();
        BrowserUseBridge.paused = false;
        BrowserUseBridge.shutdownSocket();

        BrowserUseBridge.debug("stopped");
        return BrowserUseBridge.status();
    }

    static async reconnect() {
        BrowserUseBridge.clearReconnect();
        BrowserUseBridge.paused = false;
        BrowserUseBridge.warningShown = false;
        BrowserUseBridge.replacedWarningShown = false;
        BrowserUseBridge.lastReplacedAt = 0;
        BrowserUseBridge.attempts = 0;

        if (!BrowserUseBridge.started) {
            await BrowserUseBridge.start();
            return BrowserUseBridge.status();
        }

        await BrowserUseBridge.loadConfig();
        BrowserUseBridge.shutdownSocket();

        BrowserUseBridge.debug("reconnect requested");
        if (BrowserUseBridge.config.enabled) BrowserUseBridge.connect();

        return BrowserUseBridge.status();
    }

    // The macOS installer briefly provides an extension-specific managed
    // manifest. Persist only loopback pairings, never an arbitrary endpoint.
    static async importPairing() {
        let pairing;
        try {
            pairing = (await browser.storage.managed.get("pairing")).pairing;
        } catch {
            return; // Normal startup without a managed manifest.
        }
        if (!pairing || typeof pairing.secret !== "string" || !pairing.secret ||
            !Number.isInteger(pairing.port) || pairing.port < 1 || pairing.port > 65535 ||
            !Number.isSafeInteger(pairing.expires) || pairing.expires <= Date.now()) return;
        BrowserUseBridge.config = normalizeConfig({
            url: `ws://127.0.0.1:${pairing.port}`,
            secret: pairing.secret,
        });
        await browser.storage.local.set({ [STORAGE_KEY]: BrowserUseBridge.config });
    }

    static async loadConfig() {
        try {
            const stored = await browser.storage.local.get(STORAGE_KEY);
            BrowserUseBridge.config = normalizeConfig(stored ? stored[STORAGE_KEY] : null);
        } catch (error) {
            BrowserUseBridge.lastError = `storage read failed: ${error.message}`;
            BrowserUseBridge.config = { ...DEFAULT_CONFIG };
        }

        return BrowserUseBridge.config;
    }

    // ── Config helpers ───────────────────────────────────────────────────

    static async setSecret(secret) {
        if (typeof secret !== "string" || !secret.length) {
            throw new Error("BrowserUseBridge.setSecret: secret must be a non-empty string");
        }

        const next = { ...BrowserUseBridge.config, secret };

        // Apply locally before writing so the storage-change listener can
        // recognize our own write and not reconnect twice.
        BrowserUseBridge.config = next;
        BrowserUseBridge.warningShown = false;
        BrowserUseBridge.paused = false;

        await browser.storage.local.set({ [STORAGE_KEY]: next });
        await BrowserUseBridge.reconnect();

        return BrowserUseBridge.status();
    }

    static status() {
        return {
            started: BrowserUseBridge.started,
            enabled: BrowserUseBridge.config.enabled,
            url: BrowserUseBridge.config.url,
            hasSecret: !!BrowserUseBridge.config.secret,
            connected: BrowserUseBridge.connected,
            handshaken: BrowserUseBridge.handshaken,
            paused: BrowserUseBridge.paused,
            attempts: BrowserUseBridge.attempts,
            reconnectPending: BrowserUseBridge.reconnectTimer != null,
            lastError: BrowserUseBridge.lastError,
            lastClose: BrowserUseBridge.lastClose,
            connectedAt: BrowserUseBridge.connectedAt,
            boundTabId: AgentController.boundTabId,
        };
    }

    // ── Connection ───────────────────────────────────────────────────────

    static connect() {
        if (!BrowserUseBridge.started || BrowserUseBridge.paused) return;
        if (!BrowserUseBridge.config.enabled) return;

        const current = BrowserUseBridge.socket;
        if (current && current.readyState === 0) return;
        if (current && current.readyState === WS_OPEN) return;

        const Socket = globalThis.WebSocket;
        if (typeof Socket !== "function") {
            BrowserUseBridge.lastError = "WebSocket is unavailable in this context";
            BrowserUseBridge.scheduleReconnect();
            return;
        }

        const generation = ++BrowserUseBridge.generation;
        let socket;

        try {
            socket = new Socket(BrowserUseBridge.config.url);
        } catch (error) {
            BrowserUseBridge.lastError = `invalid bridge url: ${error.message}`;
            BrowserUseBridge.debug("connect failed", BrowserUseBridge.lastError);
            BrowserUseBridge.scheduleReconnect();
            return;
        }

        BrowserUseBridge.socket = socket;
        BrowserUseBridge.connected = false;
        BrowserUseBridge.handshaken = false;

        socket.onopen = () => {
            if (generation !== BrowserUseBridge.generation) return;

            BrowserUseBridge.connected = true;

            BrowserUseBridge.send({
                type: "hello",
                secret: BrowserUseBridge.config.secret,
                client: CLIENT_NAME,
                version: PROTOCOL_VERSION,
                userAgent: userAgent(),
            });

            BrowserUseBridge.debug("socket open, hello sent", { url: BrowserUseBridge.config.url });
        };

        socket.onmessage = event => {
            if (generation !== BrowserUseBridge.generation) return;

            BrowserUseBridge.onMessage(event.data).catch(error => {
                BrowserUseBridge.debug("message handler failed", error && error.message ? error.message : error);
            });
        };

        socket.onerror = () => {
            if (generation !== BrowserUseBridge.generation) return;
            BrowserUseBridge.lastError = "websocket error";
        };

        socket.onclose = event => {
            if (generation !== BrowserUseBridge.generation) return;
            BrowserUseBridge.onClose(event);
        };
    }

    static shutdownSocket() {
        BrowserUseBridge.generation += 1;

        const socket = BrowserUseBridge.socket;
        BrowserUseBridge.socket = null;
        BrowserUseBridge.connected = false;
        BrowserUseBridge.handshaken = false;

        if (!socket) return;

        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;

        try {
            socket.close(1000, "browser-use-bridge-restart");
        } catch {
            // Socket may already be closing/closed.
        }
    }

    static onClose(event = {}) {
        const code = Number(event.code) || 0;

        BrowserUseBridge.socket = null;
        BrowserUseBridge.connected = false;
        BrowserUseBridge.handshaken = false;
        BrowserUseBridge.lastClose = {
            code,
            reason: typeof event.reason === "string" ? event.reason : "",
            at: Date.now(),
        };

        if (code === AUTH_REJECTED_CODE) {
            BrowserUseBridge.paused = true;
            BrowserUseBridge.lastError = "Handshake rejected (invalid secret)";

            if (!BrowserUseBridge.warningShown) {
                BrowserUseBridge.warningShown = true;
                console.warn(
                    '[BrowserUseBridge] Handshake rejected (invalid secret). Run ' +
                    'BrowserUseBridge.setSecret("<token>") in the background console.'
                );
            }

            return;
        }

        // The hub keeps only one extension connection and tells the loser to
        // go away.  Retrying immediately would kick the winner, which kicks us
        // back, and so on.  Allow one delayed retry (a reloaded background
        // racing its predecessor), then yield if replaced again.
        if (code === REPLACED_BY_NEWER_CODE) {
            const now = Date.now();
            const canRetry = now - BrowserUseBridge.lastReplacedAt > REPLACED_COOLDOWN_MS;

            if (canRetry) {
                BrowserUseBridge.lastReplacedAt = now;
                BrowserUseBridge.paused = false;
                BrowserUseBridge.lastError = "Another browser instance took the hub; retrying shortly";
                BrowserUseBridge.debug("replaced by a newer connection; retrying", {
                    inMs: REPLACED_RETRY_MS,
                });
                BrowserUseBridge.scheduleReconnect(REPLACED_RETRY_MS);
                return;
            }

            BrowserUseBridge.paused = true;
            BrowserUseBridge.lastError = "Another browser instance is connected to the hub";

            if (!BrowserUseBridge.replacedWarningShown) {
                BrowserUseBridge.replacedWarningShown = true;
                console.warn(
                    '[BrowserUseBridge] Another browser instance owns the browser-use hub; ' +
                    'this instance stays idle. Reload the extension or call ' +
                    'BrowserUseBridge.reconnect() to take over.'
                );
            }

            return;
        }

        BrowserUseBridge.debug("socket closed", { code, reason: BrowserUseBridge.lastClose.reason });
        BrowserUseBridge.scheduleReconnect();
    }

    static scheduleReconnect(delay) {
        if (!BrowserUseBridge.started || BrowserUseBridge.paused) return;
        if (!BrowserUseBridge.config.enabled) return;
        if (BrowserUseBridge.reconnectTimer != null) return;

        const wait = delay == null ? BrowserUseBridge.nextBackoff() : delay;

        BrowserUseBridge.debug("reconnect scheduled", { inMs: wait, attempts: BrowserUseBridge.attempts });

        BrowserUseBridge.reconnectTimer = setTimeout(() => {
            BrowserUseBridge.reconnectTimer = null;
            BrowserUseBridge.connect();
        }, wait);
    }

    static nextBackoff() {
        const attempt = BrowserUseBridge.attempts;
        BrowserUseBridge.attempts = Math.min(attempt + 1, BACKOFF_MS.length);

        if (attempt < BACKOFF_MS.length) return BACKOFF_MS[attempt];
        return MAX_BACKOFF_MS;
    }

    static clearReconnect() {
        if (BrowserUseBridge.reconnectTimer == null) return;

        clearTimeout(BrowserUseBridge.reconnectTimer);
        BrowserUseBridge.reconnectTimer = null;
    }

    // ── Wire protocol ────────────────────────────────────────────────────

    static async onMessage(raw) {
        if (typeof raw !== "string") return;

        let message;
        try {
            message = JSON.parse(raw);
        } catch {
            BrowserUseBridge.debug("ignored non-JSON message");
            return;
        }

        if (!message || typeof message !== "object") return;

        switch (message.type) {
            case "hello_ok": {
                BrowserUseBridge.handshaken = true;
                BrowserUseBridge.connected = true;
                BrowserUseBridge.attempts = 0;
                BrowserUseBridge.lastError = null;
                BrowserUseBridge.connectedAt = Date.now();

                BrowserUseBridge.debug("handshake accepted", { url: BrowserUseBridge.config.url });
                return;
            }

            case "ping":
                BrowserUseBridge.send({ type: "pong", ts: Date.now() });
                return;

            case "cmd":
                if (!BrowserUseBridge.handshaken) {
                    BrowserUseBridge.debug("ignored cmd before handshake");
                    return;
                }

                await BrowserUseBridge.handleCommand(message);
                return;

            default:
                BrowserUseBridge.debug("ignored message", { type: message.type || null });
        }
    }

    static async handleCommand(message) {
        const id = message.id ?? null;

        if (!message.cmd || typeof message.cmd !== "object" || Array.isArray(message.cmd)) {
            BrowserUseBridge.send({
                type: "res",
                id,
                ok: false,
                error: "cmd must be an object",
            });
            return;
        }

        try {
            const result = await AgentController.execute(message.tabId ?? null, message.cmd);

            const sent = BrowserUseBridge.send({
                type: "res",
                id,
                ok: true,
                result: result === undefined ? null : result,
            });

            if (!sent && BrowserUseBridge.isConnected()) {
                BrowserUseBridge.send({
                    type: "res",
                    id,
                    ok: false,
                    error: "result could not be serialized for the bridge",
                });
            }
        } catch (error) {
            BrowserUseBridge.send({
                type: "res",
                id,
                ok: false,
                error: error && error.message ? error.message : String(error),
            });
        }
    }

    static send(payload) {
        const socket = BrowserUseBridge.socket;
        if (!socket || socket.readyState !== WS_OPEN) return false;

        let text;
        try {
            text = JSON.stringify(payload);
        } catch {
            return false;
        }

        try {
            socket.send(text);
            return true;
        } catch {
            return false;
        }
    }

    static isConnected() {
        return BrowserUseBridge.connected &&
            BrowserUseBridge.handshaken &&
            !!BrowserUseBridge.socket &&
            BrowserUseBridge.socket.readyState === WS_OPEN;
    }

    // ── Storage changes ──────────────────────────────────────────────────

    static async onStorageChanged(changes, areaName) {
        if (areaName !== "local" || !changes || !changes[STORAGE_KEY]) return;

        const next = normalizeConfig(changes[STORAGE_KEY].newValue);

        // setSecret() applies the config before writing; ignore our own echo.
        if (configKey(next) === configKey(BrowserUseBridge.config)) return;

        BrowserUseBridge.config = next;
        BrowserUseBridge.paused = false;
        BrowserUseBridge.warningShown = false;
        BrowserUseBridge.replacedWarningShown = false;
        BrowserUseBridge.lastReplacedAt = 0;
        BrowserUseBridge.attempts = 0;
        BrowserUseBridge.clearReconnect();
        BrowserUseBridge.shutdownSocket();

        BrowserUseBridge.debug("config changed, reconnecting", {
            url: next.url,
            enabled: next.enabled,
            hasSecret: !!next.secret,
        });

        if (next.enabled) BrowserUseBridge.connect();
    }

    // ── Logging ──────────────────────────────────────────────────────────

    static debug(...args) {
        try {
            console.debug("[BrowserUseBridge]", ...args);
        } catch {
            // Logging must never break the bridge.
        }
    }
}
