// ==UserScript==
// @name Reddit video downloader
// @description Add a download button to Reddit video and GIF players
// @version 1.0.0
// @match https://www.reddit.com/*
// @run-at document-end
// @grant none
// ==/UserScript==

(() => {
    const ATTR = "data-browser-use-reddit-download";
    const SVG_NS = "http://www.w3.org/2000/svg";
    const PLAYER_SELECTOR = "shreddit-player, shreddit-player-2";

    const observedRoots = new WeakSet();
    const retryCounts = new WeakMap();
    let scanScheduled = false;

    function svgEl(tag, attrs = {}) {
        const el = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) {
            el.setAttribute(k, String(v));
        }
        return el;
    }

    function makeIcon(state) {
        const svg = svgEl("svg", {
            viewBox: "0 0 20 20",
            width: "20",
            height: "20",
            fill: "none",
            "aria-hidden": "true",
        });

        if (state === "loading") {
            svg.appendChild(svgEl("circle", {
                cx: "10",
                cy: "10",
                r: "7",
                stroke: "currentColor",
                "stroke-width": "2",
                opacity: "0.25",
            }));
            const arc = svgEl("path", {
                d: "M10 3a7 7 0 0 1 7 7",
                stroke: "currentColor",
                "stroke-width": "2",
                "stroke-linecap": "round",
            });
            arc.appendChild(svgEl("animateTransform", {
                attributeName: "transform",
                type: "rotate",
                from: "0 10 10",
                to: "360 10 10",
                dur: "0.8s",
                repeatCount: "indefinite",
            }));
            svg.appendChild(arc);
            return svg;
        }

        if (state === "done") {
            svg.style.color = "#46d160";
            svg.appendChild(svgEl("path", {
                d: "M4.5 10.5l3.5 3.5 7.5-8",
                stroke: "currentColor",
                "stroke-width": "2.2",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
            }));
            return svg;
        }

        if (state === "error") {
            svg.style.color = "#ff4500";
            svg.appendChild(svgEl("path", {
                d: "M10 5.5v5.5m0 3.2v.3",
                stroke: "currentColor",
                "stroke-width": "2.2",
                "stroke-linecap": "round",
            }));
            svg.appendChild(svgEl("circle", {
                cx: "10",
                cy: "10",
                r: "8",
                stroke: "currentColor",
                "stroke-width": "1.8",
            }));
            return svg;
        }

        svg.appendChild(svgEl("path", {
            d: "M10 3v9.5m0 0-3.75-3.75M10 12.5l3.75-3.75M4 15.5h12",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
        }));
        return svg;
    }

    function setButtonState(button, state, label) {
        button.replaceChildren(makeIcon(state));
        button.title = label;
        button.setAttribute("aria-label", label);
    }

    function isDirectVideoUrl(url) {
        if (typeof url !== "string" || !url.startsWith("https://")) return false;
        try {
            const path = new URL(url).pathname.toLowerCase();
            return !path.endsWith(".m3u8") && !path.endsWith(".mpd");
        } catch {
            return false;
        }
    }

    function extFromUrl(url) {
        try {
            const parsed = new URL(url);
            const format = parsed.searchParams.get("format")?.toLowerCase();
            if (format === "mp4" || format === "webm" || format === "gif") return format;
            const path = parsed.pathname.toLowerCase();
            if (path.endsWith(".webm")) return "webm";
            if (path.endsWith(".gif")) return "gif";
        } catch {
            // Fall through to default mp4 extension.
        }
        return "mp4";
    }

    function extFromMime(mime, fallback) {
        if (mime === "video/webm") return "webm";
        if (mime === "image/gif") return "gif";
        if (mime === "video/mp4") return "mp4";
        return fallback;
    }

    function pickPackagedMediaUrl(player) {
        const raw = player.getAttribute("packaged-media-json");
        if (!raw) return null;
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            return null;
        }
        const perms = data?.playbackMp4s?.permutations;
        if (!Array.isArray(perms)) return null;

        const candidates = perms
            .map(item => item?.source)
            .filter(src => isDirectVideoUrl(src?.url));
        if (!candidates.length) return null;

        candidates.sort((a, b) => {
            const areaA = (a.dimensions?.height || 0) * (a.dimensions?.width || 0);
            const areaB = (b.dimensions?.height || 0) * (b.dimensions?.width || 0);
            if (areaB !== areaA) return areaB - areaA;
            const h264A = a.videoCodec === "H264" ? 1 : 0;
            const h264B = b.videoCodec === "H264" ? 1 : 0;
            if (h264B !== h264A) return h264B - h264A;
            return (b.bitrateBps || 0) - (a.bitrateBps || 0);
        });

        const url = candidates[0].url;
        return { url, ext: extFromUrl(url) };
    }

    async function resolveVideoSource(player) {
        const packaged = pickPackagedMediaUrl(player);
        if (packaged) return packaged;

        const attrSrc = player.getAttribute("src");
        if (isDirectVideoUrl(attrSrc)) {
            return { url: attrSrc, ext: extFromUrl(attrSrc) };
        }

        const video = player.shadowRoot?.querySelector("video");
        const videoSrc = video?.currentSrc || video?.getAttribute("src");
        if (isDirectVideoUrl(videoSrc)) {
            return { url: videoSrc, ext: extFromUrl(videoSrc) };
        }

        const post = player.closest("shreddit-post");
        const permalink = post?.getAttribute("permalink");
        if (permalink) {
            const jsonUrl = new URL(permalink.replace(/\/?$/, ".json"), location.origin).href;
            const resp = await fetch(jsonUrl);
            if (resp.ok) {
                const json = await resp.json();
                const postData = json?.[0]?.data?.children?.[0]?.data;
                const redditVideo =
                    postData?.secure_media?.reddit_video ||
                    postData?.media?.reddit_video ||
                    postData?.crosspost_parent_list?.[0]?.secure_media?.reddit_video ||
                    postData?.crosspost_parent_list?.[0]?.media?.reddit_video;
                if (isDirectVideoUrl(redditVideo?.fallback_url)) {
                    return { url: redditVideo.fallback_url, ext: extFromUrl(redditVideo.fallback_url) };
                }
            }
        }

        return null;
    }

    function buildFilename(player, ext) {
        const post = player.closest("shreddit-post");
        const rawTitle = (
            player.getAttribute("post-title") ||
            post?.getAttribute("post-title") ||
            document.title.replace(/\s*-\s*Reddit$/i, "") ||
            "reddit-video"
        ).trim();
        const rawId = player.getAttribute("post-id") || post?.getAttribute("id") || "";
        const shortId = rawId.replace(/^t3_/, "").replace(/[^a-z0-9_-]/gi, "");

        const cleanTitle = rawTitle
            .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 80)
            .replace(/[. ]+$/, "");

        const base = cleanTitle || "reddit-video";
        return shortId ? `${base} (${shortId}).${ext}` : `${base}.${ext}`;
    }

    async function fetchAsBlob(url, onProgress) {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
        const mime = resp.headers.get("content-type")?.split(";")[0]?.trim() || "";
        const total = Number(resp.headers.get("content-length")) || 0;

        if (!resp.body?.getReader) {
            const blob = await resp.blob();
            return { blob, mime };
        }

        const reader = resp.body.getReader();
        const chunks = [];
        let loaded = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.byteLength;
            if (total > 0) {
                onProgress(Math.min(100, Math.round((loaded / total) * 100)));
            }
        }
        return { blob: new Blob(chunks, { type: mime || "video/mp4" }), mime };
    }

    function triggerBlobDownload(blob, filename) {
        const blobUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = blobUrl;
        link.download = filename;
        link.style.display = "none";
        (document.body || document.documentElement).appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }

    async function handleDownload(button, player) {
        if (button.dataset.busy === "1") return;
        button.dataset.busy = "1";
        button.disabled = true;
        setButtonState(button, "loading", "Preparing download...");

        let resetDelay = 1800;
        try {
            const source = await resolveVideoSource(player);
            if (!source) throw new Error("No downloadable video URL found");

            const { blob, mime } = await fetchAsBlob(source.url, pct => {
                const label = `Downloading... ${pct}%`;
                button.title = label;
                button.setAttribute("aria-label", label);
            });
            const ext = extFromMime(mime, source.ext);
            triggerBlobDownload(blob, buildFilename(player, ext));
            setButtonState(button, "done", "Downloaded");
        } catch (error) {
            console.error("[Reddit video downloader]", error);
            setButtonState(button, "error", "Download failed");
            resetDelay = 2500;
        } finally {
            setTimeout(() => {
                delete button.dataset.busy;
                button.disabled = false;
                setButtonState(button, "idle", "Download video");
            }, resetDelay);
        }
    }

    function createDownloadButton(player, floating) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute(ATTR, "1");
        if (floating) {
            button.style.cssText = [
                "position: absolute",
                "bottom: 6px",
                "right: 44px",
                "width: 32px",
                "height: 32px",
                "padding: 0",
                "border-radius: 9999px",
                "border: 1px solid rgba(255, 255, 255, 0.25)",
                "background: rgba(0, 0, 0, 0.55)",
                "color: #ffffff",
                "display: inline-flex",
                "align-items: center",
                "justify-content: center",
                "cursor: pointer",
                "pointer-events: auto",
                "z-index: 2",
            ].join("; ");
        } else {
            button.className =
                "min-h-[42px] min-w-[42px] p-0 bg-transparent border-none transition-all pointer-events-auto enabled:cursor-pointer enabled:hover:scale-[1.2] disabled:opacity-60";
            button.style.cssText =
                "display: inline-flex; align-items: center; justify-content: center; color: #ffffff; flex-shrink: 0;";
        }

        setButtonState(button, "idle", "Download video");

        for (const eventName of ["pointerdown", "mousedown"]) {
            button.addEventListener(eventName, event => {
                event.stopPropagation();
            });
        }
        button.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            handleDownload(button, player);
        });
        return button;
    }

    function injectIntoUi(player, ui) {
        const sr = ui.shadowRoot;
        if (!sr) return false;
        if (sr.querySelector(`[${ATTR}="1"]`)) return true;

        const controls = sr.querySelector(".disappearing-controls");
        if (controls) {
            const button = createDownloadButton(player, false);
            const fullscreen = controls.querySelector(".fullscreen-button");
            if (fullscreen) {
                controls.insertBefore(button, fullscreen);
            } else {
                controls.appendChild(button);
            }
            return true;
        }

        if (ui.hasAttribute("gif")) {
            sr.appendChild(createDownloadButton(player, true));
            return true;
        }

        return false;
    }

    function observeRoot(root, callback) {
        if (!root || observedRoots.has(root)) return;
        observedRoots.add(root);
        const observer = new MutationObserver(callback);
        observer.observe(root, { childList: true, subtree: true });
    }

    function retryAttach(el, fn) {
        const count = retryCounts.get(el) || 0;
        if (count >= 20 || !el.isConnected) return;
        retryCounts.set(el, count + 1);
        requestAnimationFrame(fn);
    }

    function attachToPlayer(player) {
        if (!player.isConnected) return;
        if (!player.shadowRoot) {
            customElements.whenDefined(player.localName).then(() => {
                if (player.shadowRoot) attachToPlayer(player);
                else retryAttach(player, () => attachToPlayer(player));
            });
            return;
        }

        observeRoot(player.shadowRoot, () => attachToPlayer(player));
        const ui = player.shadowRoot.querySelector("shreddit-media-ui");
        if (!ui) return;

        if (!ui.shadowRoot) {
            customElements.whenDefined("shreddit-media-ui").then(() => {
                if (ui.shadowRoot) attachToPlayer(player);
                else retryAttach(ui, () => attachToPlayer(player));
            });
            return;
        }

        observeRoot(ui.shadowRoot, () => injectIntoUi(player, ui));
        injectIntoUi(player, ui);
    }

    function scanPlayers() {
        scanScheduled = false;
        for (const player of document.querySelectorAll(PLAYER_SELECTOR)) {
            attachToPlayer(player);
        }
    }

    function scheduleScan() {
        if (scanScheduled) return;
        scanScheduled = true;
        requestAnimationFrame(scanPlayers);
    }

    const rootObserver = new MutationObserver(scheduleScan);
    if (document.documentElement) {
        rootObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    window.addEventListener("pageshow", scheduleScan);
    window.addEventListener("popstate", scheduleScan);

    scanPlayers();
})();
