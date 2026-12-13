// agent/background/bridge.js — localhost WebSocket bridge to an external
// MCP / CLI daemon (browser-mcp, Claude Code, Codex, OpenCode, menu bar app).
//
// The persistent MV2 background page owns one WebSocket to
// ws://127.0.0.1:19455.  The daemon authenticates with a shared secret and
// forwards commands straight into AgentController.execute().
//
// Configuration lives in browser.storage.local under `orange_bridge`:
//
//   { enabled: true, url: 'ws://127.0.0.1:19455', secret: '<token>' }
//
// From about:debugging -> Inspect (background console):
//
//   await OrangeBridge.setSecret('<token>')   // persists + reconnects
//   OrangeBridge.status()
//   OrangeBridge.reconnect()
//
// Zero dependencies: uses the WebSocket global provided by the platform.

import { AgentController } from "./controller.js";

const STORAGE_KEY = "orange_bridge";
const PROTOCOL_VERSION = "3.0.0";
const CLIENT_NAME = "gecko-orange";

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

export class OrangeBridge {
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
        if (OrangeBridge.started) return OrangeBridge.status();

        OrangeBridge.started = true;
        OrangeBridge.lastReplacedAt = 0;

        try {
            browser.storage.onChanged.addListener(OrangeBridge.onStorageChanged);
        } catch (error) {
            OrangeBridge.lastError = `storage listener unavailable: ${error.message}`;
        }

        await OrangeBridge.loadConfig();

        OrangeBridge.debug("start", {
            url: OrangeBridge.config.url,
            enabled: OrangeBridge.config.enabled,
            hasSecret: !!OrangeBridge.config.secret,
        });

        if (OrangeBridge.config.enabled) OrangeBridge.connect();

        return OrangeBridge.status();
    }

    static stop() {
        OrangeBridge.started = false;

        try {
            browser.storage.onChanged.removeListener(OrangeBridge.onStorageChanged);
        } catch {
            // Ignore.
        }

        OrangeBridge.clearReconnect();
        OrangeBridge.paused = false;
        OrangeBridge.shutdownSocket();

        OrangeBridge.debug("stopped");
        return OrangeBridge.status();
    }

    static async reconnect() {
        OrangeBridge.clearReconnect();
        OrangeBridge.paused = false;
        OrangeBridge.warningShown = false;
        OrangeBridge.replacedWarningShown = false;
        OrangeBridge.lastReplacedAt = 0;
        OrangeBridge.attempts = 0;

        if (!OrangeBridge.started) {
            await OrangeBridge.start();
            return OrangeBridge.status();
        }

        await OrangeBridge.loadConfig();
        OrangeBridge.shutdownSocket();

        OrangeBridge.debug("reconnect requested");
        if (OrangeBridge.config.enabled) OrangeBridge.connect();

        return OrangeBridge.status();
    }

    static async loadConfig() {
        try {
            const stored = await browser.storage.local.get(STORAGE_KEY);
            OrangeBridge.config = normalizeConfig(stored ? stored[STORAGE_KEY] : null);
        } catch (error) {
            OrangeBridge.lastError = `storage read failed: ${error.message}`;
            OrangeBridge.config = { ...DEFAULT_CONFIG };
        }

        return OrangeBridge.config;
    }

    // ── Config helpers ───────────────────────────────────────────────────

    static async setSecret(secret) {
        if (typeof secret !== "string" || !secret.length) {
            throw new Error("OrangeBridge.setSecret: secret must be a non-empty string");
        }

        const next = { ...OrangeBridge.config, secret };

        // Apply locally before writing so the storage-change listener can
        // recognize our own write and not reconnect twice.
        OrangeBridge.config = next;
        OrangeBridge.warningShown = false;
        OrangeBridge.paused = false;

        await browser.storage.local.set({ [STORAGE_KEY]: next });
        await OrangeBridge.reconnect();

        return OrangeBridge.status();
    }

    static status() {
        return {
            started: OrangeBridge.started,
            enabled: OrangeBridge.config.enabled,
            url: OrangeBridge.config.url,
            hasSecret: !!OrangeBridge.config.secret,
            connected: OrangeBridge.connected,
            handshaken: OrangeBridge.handshaken,
            paused: OrangeBridge.paused,
            attempts: OrangeBridge.attempts,
            reconnectPending: OrangeBridge.reconnectTimer != null,
            lastError: OrangeBridge.lastError,
            lastClose: OrangeBridge.lastClose,
            connectedAt: OrangeBridge.connectedAt,
            boundTabId: AgentController.boundTabId,
        };
    }

    // ── Connection ───────────────────────────────────────────────────────

    static connect() {
        if (!OrangeBridge.started || OrangeBridge.paused) return;
        if (!OrangeBridge.config.enabled) return;

        const current = OrangeBridge.socket;
        if (current && current.readyState === 0) return;
        if (current && current.readyState === WS_OPEN) return;

        const Socket = globalThis.WebSocket;
        if (typeof Socket !== "function") {
            OrangeBridge.lastError = "WebSocket is unavailable in this context";
            OrangeBridge.scheduleReconnect();
            return;
        }

        const generation = ++OrangeBridge.generation;
        let socket;

        try {
            socket = new Socket(OrangeBridge.config.url);
        } catch (error) {
            OrangeBridge.lastError = `invalid bridge url: ${error.message}`;
            OrangeBridge.debug("connect failed", OrangeBridge.lastError);
            OrangeBridge.scheduleReconnect();
            return;
        }

        OrangeBridge.socket = socket;
        OrangeBridge.connected = false;
        OrangeBridge.handshaken = false;

        socket.onopen = () => {
            if (generation !== OrangeBridge.generation) return;

            OrangeBridge.connected = true;

            OrangeBridge.send({
                type: "hello",
                secret: OrangeBridge.config.secret,
                client: CLIENT_NAME,
                version: PROTOCOL_VERSION,
                userAgent: userAgent(),
            });

            OrangeBridge.debug("socket open, hello sent", { url: OrangeBridge.config.url });
        };

        socket.onmessage = event => {
            if (generation !== OrangeBridge.generation) return;

            OrangeBridge.onMessage(event.data).catch(error => {
                OrangeBridge.debug("message handler failed", error && error.message ? error.message : error);
            });
        };

        socket.onerror = () => {
            if (generation !== OrangeBridge.generation) return;
            OrangeBridge.lastError = "websocket error";
        };

        socket.onclose = event => {
            if (generation !== OrangeBridge.generation) return;
            OrangeBridge.onClose(event);
        };
    }

    static shutdownSocket() {
        OrangeBridge.generation += 1;

        const socket = OrangeBridge.socket;
        OrangeBridge.socket = null;
        OrangeBridge.connected = false;
        OrangeBridge.handshaken = false;

        if (!socket) return;

        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;

        try {
            socket.close(1000, "orange-bridge-restart");
        } catch {
            // Socket may already be closing/closed.
        }
    }

    static onClose(event = {}) {
        const code = Number(event.code) || 0;

        OrangeBridge.socket = null;
        OrangeBridge.connected = false;
        OrangeBridge.handshaken = false;
        OrangeBridge.lastClose = {
            code,
            reason: typeof event.reason === "string" ? event.reason : "",
            at: Date.now(),
        };

        if (code === AUTH_REJECTED_CODE) {
            OrangeBridge.paused = true;
            OrangeBridge.lastError = "Handshake rejected (invalid secret)";

            if (!OrangeBridge.warningShown) {
                OrangeBridge.warningShown = true;
                console.warn(
                    '[OrangeBridge] Handshake rejected (invalid secret). Run ' +
                    'OrangeBridge.setSecret("<token>") in the background console.'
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
            const canRetry = now - OrangeBridge.lastReplacedAt > REPLACED_COOLDOWN_MS;

            if (canRetry) {
                OrangeBridge.lastReplacedAt = now;
                OrangeBridge.paused = false;
                OrangeBridge.lastError = "Another browser instance took the hub; retrying shortly";
                OrangeBridge.debug("replaced by a newer connection; retrying", {
                    inMs: REPLACED_RETRY_MS,
                });
                OrangeBridge.scheduleReconnect(REPLACED_RETRY_MS);
                return;
            }

            OrangeBridge.paused = true;
            OrangeBridge.lastError = "Another browser instance is connected to the hub";

            if (!OrangeBridge.replacedWarningShown) {
                OrangeBridge.replacedWarningShown = true;
                console.warn(
                    '[OrangeBridge] Another browser instance owns the browser-use hub; ' +
                    'this instance stays idle. Reload the extension or call ' +
                    'OrangeBridge.reconnect() to take over.'
                );
            }

            return;
        }

        OrangeBridge.debug("socket closed", { code, reason: OrangeBridge.lastClose.reason });
        OrangeBridge.scheduleReconnect();
    }

    static scheduleReconnect(delay) {
        if (!OrangeBridge.started || OrangeBridge.paused) return;
        if (!OrangeBridge.config.enabled) return;
        if (OrangeBridge.reconnectTimer != null) return;

        const wait = delay == null ? OrangeBridge.nextBackoff() : delay;

        OrangeBridge.debug("reconnect scheduled", { inMs: wait, attempts: OrangeBridge.attempts });

        OrangeBridge.reconnectTimer = setTimeout(() => {
            OrangeBridge.reconnectTimer = null;
            OrangeBridge.connect();
        }, wait);
    }

    static nextBackoff() {
        const attempt = OrangeBridge.attempts;
        OrangeBridge.attempts = Math.min(attempt + 1, BACKOFF_MS.length);

        if (attempt < BACKOFF_MS.length) return BACKOFF_MS[attempt];
        return MAX_BACKOFF_MS;
    }

    static clearReconnect() {
        if (OrangeBridge.reconnectTimer == null) return;

        clearTimeout(OrangeBridge.reconnectTimer);
        OrangeBridge.reconnectTimer = null;
    }

    // ── Wire protocol ────────────────────────────────────────────────────

    static async onMessage(raw) {
        if (typeof raw !== "string") return;

        let message;
        try {
            message = JSON.parse(raw);
        } catch {
            OrangeBridge.debug("ignored non-JSON message");
            return;
        }

        if (!message || typeof message !== "object") return;

        switch (message.type) {
            case "hello_ok": {
                OrangeBridge.handshaken = true;
                OrangeBridge.connected = true;
                OrangeBridge.attempts = 0;
                OrangeBridge.lastError = null;
                OrangeBridge.connectedAt = Date.now();

                OrangeBridge.debug("handshake accepted", { url: OrangeBridge.config.url });
                return;
            }

            case "ping":
                OrangeBridge.send({ type: "pong", ts: Date.now() });
                return;

            case "cmd":
                if (!OrangeBridge.handshaken) {
                    OrangeBridge.debug("ignored cmd before handshake");
                    return;
                }

                await OrangeBridge.handleCommand(message);
                return;

            default:
                OrangeBridge.debug("ignored message", { type: message.type || null });
        }
    }

    static async handleCommand(message) {
        const id = message.id ?? null;

        if (!message.cmd || typeof message.cmd !== "object" || Array.isArray(message.cmd)) {
            OrangeBridge.send({
                type: "res",
                id,
                ok: false,
                error: "cmd must be an object",
            });
            return;
        }

        try {
            const result = await AgentController.execute(message.tabId ?? null, message.cmd);

            const sent = OrangeBridge.send({
                type: "res",
                id,
                ok: true,
                result: result === undefined ? null : result,
            });

            if (!sent && OrangeBridge.isConnected()) {
                OrangeBridge.send({
                    type: "res",
                    id,
                    ok: false,
                    error: "result could not be serialized for the bridge",
                });
            }
        } catch (error) {
            OrangeBridge.send({
                type: "res",
                id,
                ok: false,
                error: error && error.message ? error.message : String(error),
            });
        }
    }

    static send(payload) {
        const socket = OrangeBridge.socket;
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
        return OrangeBridge.connected &&
            OrangeBridge.handshaken &&
            !!OrangeBridge.socket &&
            OrangeBridge.socket.readyState === WS_OPEN;
    }

    // ── Events (palette forwarding) ──────────────────────────────────────

    static sendEvent(event, data = {}) {
        if (!OrangeBridge.isConnected()) return false;
        return OrangeBridge.send({ ...data, type: "event", event });
    }

    static emitPaletteMessage(text, tabId = null) {
        return OrangeBridge.sendEvent("palette_message", {
            text: String(text ?? ""),
            tabId: tabId ?? null,
        });
    }

    // ── Storage changes ──────────────────────────────────────────────────

    static async onStorageChanged(changes, areaName) {
        if (areaName !== "local" || !changes || !changes[STORAGE_KEY]) return;

        const next = normalizeConfig(changes[STORAGE_KEY].newValue);

        // setSecret() applies the config before writing; ignore our own echo.
        if (configKey(next) === configKey(OrangeBridge.config)) return;

        OrangeBridge.config = next;
        OrangeBridge.paused = false;
        OrangeBridge.warningShown = false;
        OrangeBridge.replacedWarningShown = false;
        OrangeBridge.lastReplacedAt = 0;
        OrangeBridge.attempts = 0;
        OrangeBridge.clearReconnect();
        OrangeBridge.shutdownSocket();

        OrangeBridge.debug("config changed, reconnecting", {
            url: next.url,
            enabled: next.enabled,
            hasSecret: !!next.secret,
        });

        if (next.enabled) OrangeBridge.connect();
    }

    // ── Logging ──────────────────────────────────────────────────────────

    static debug(...args) {
        try {
            console.debug("[OrangeBridge]", ...args);
        } catch {
            // Logging must never break the bridge.
        }
    }
}
