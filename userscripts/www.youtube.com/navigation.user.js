// ==UserScript==
// @name YouTube navigation readiness
// @match https://www.youtube.com/*
// @run-at document-start
// @grant none
// ==/UserScript==

// A YouTube SPA transition can leave the previous video's controls in the
// document after the URL changes. Signal the transition without collecting
// page content, URLs, account information or video IDs.
(() => {
    "use strict";
    if (window !== window.top || location.origin !== "https://www.youtube.com") return;

    let revision = 0;
    let phase = document.readyState === "loading" ? "loading" : "ready";
    function publish() {
        const root = document.documentElement;
        if (!root) return;
        root.dataset.browserUseYoutubeRevision = String(revision);
        root.dataset.browserUseYoutubeNavigation = phase;
    }
    function ready() {
        phase = "ready";
        publish();
    }

    window.addEventListener("yt-navigate-start", () => {
        revision += 1;
        phase = "loading";
        publish();
    }, true);
    window.addEventListener("yt-navigate-finish", ready, true);
    window.addEventListener("pageshow", event => {
        if (event.persisted) ready();
    });
    document.addEventListener("DOMContentLoaded", () => {
        // Only fall back for the initial document. It may already have
        // started a second navigation by the time the parser finishes.
        if (revision === 0) ready();
        else publish();
    }, { once: true });
    publish();
})();
