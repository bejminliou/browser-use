// agent/background/screenshot.js — viewport / region captures with optional
// Set-of-Mark annotations (port of screenshot.rs).
//
// Firefox has both `tabs.captureTab(tabId)` and `tabs.captureVisibleTab()`.
// captureTab renders the requested tab's content (best effort) even when it is
// in the background, so screenshots no longer need to activate the tab and
// steal the user's focus.  captureVisibleTab remains as a fallback for builds
// without captureTab or when captureTab rejects.
//
// Both APIs accept `rect: { x, y, width, height }` in document CSS pixels, so
// selector and region captures do not need image stitching.  When the browser
// rejects the rect, the capture is retried without it and the region is
// cropped inside the page with a canvas.

const DEFAULT_TIMEOUT = 15000;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function sendAgent(tabId, action, params = {}, timeoutMs = DEFAULT_TIMEOUT) {
    return browser.tabs.sendMessage(tabId, {
        target: "agent-page",
        action,
        params,
        timeoutMs,
    });
}

function intRect(rect) {
    if (!rect) return null;

    // Keep x/y signed.  pageToViewportRect() deliberately produces negative
    // coordinates for elements above/left of the viewport, and clamping them
    // to zero made an off-screen region look like it started at the origin.
    return {
        x: Math.round(Number(rect.x) || 0),
        y: Math.round(Number(rect.y) || 0),
        width: Math.max(1, Math.round(Number(rect.width) || 0)),
        height: Math.max(1, Math.round(Number(rect.height) || 0)),
    };
}

// tabs.captureVisibleTab expects `rect` in CSS pixels relative to the
// document, not the viewport.  Clamp to the page box.
function clampToPage(rect, page) {
    if (!rect) return null;

    const x = clamp(rect.x, 0, Math.max(0, page.width - 1));
    const y = clamp(rect.y, 0, Math.max(0, page.height - 1));

    return intRect({
        x,
        y,
        width: Math.min(rect.width, page.width - x),
        height: Math.min(rect.height, page.height - y),
    });
}

function pageToViewportRect(rect, page) {
    return intRect({
        x: rect.x - page.scrollX,
        y: rect.y - page.scrollY,
        width: rect.width,
        height: rect.height,
    });
}

// Returns true when the tab had to be activated for the fallback capture.
async function ensureActive(tab) {
    if (tab.active) return false;

    await browser.tabs.update(tab.id, { active: true });
    // Give Firefox a beat to paint the newly active tab.
    await sleep(150);
    return true;
}

function rectOptions(options, rect) {
    return rect ? { ...options, rect } : options;
}

// Firefox renders an offscreen tab through WindowGlobalParent.drawSnapshot(),
// so captureTab does not need `tab.active`.  Any failure (discarded tab,
// unsupported rect, older build) returns null so the caller can fall back.
async function captureWithTab(tab, rect, options) {
    if (typeof browser.tabs.captureTab !== "function") return null;

    try {
        if (rect) {
            try {
                return {
                    dataUrl: await browser.tabs.captureTab(tab.id, rectOptions(options, rect)),
                    usedRect: true,
                };
            } catch {
                // The rect was rejected; retry the visible viewport without it.
                return {
                    dataUrl: await browser.tabs.captureTab(tab.id, options),
                    usedRect: false,
                };
            }
        }

        return {
            dataUrl: await browser.tabs.captureTab(tab.id, options),
            usedRect: false,
        };
    } catch {
        return null;
    }
}

async function capture(tab, rect, format, quality) {
    const options = { format, quality };

    const offscreen = await captureWithTab(tab, rect, options);
    if (offscreen) return { ...offscreen, activated: false };

    // Fallback: captureVisibleTab can only see the active tab.
    const activated = await ensureActive(tab);

    if (rect) {
        try {
            return {
                dataUrl: await browser.tabs.captureVisibleTab(tab.windowId, rectOptions(options, rect)),
                usedRect: true,
                activated,
            };
        } catch (rectError) {
            // Older builds or an invalid region: retry the full viewport.
            try {
                return {
                    dataUrl: await browser.tabs.captureVisibleTab(tab.windowId, options),
                    usedRect: false,
                    activated,
                };
            } catch {
                throw rectError;
            }
        }
    }

    return {
        dataUrl: await browser.tabs.captureVisibleTab(tab.windowId, options),
        usedRect: false,
        activated,
    };
}

export async function takeScreenshot(tabId, options = {}) {
    const tab = await browser.tabs.get(tabId);

    const annotate = options.annotate === true;
    const selector = options.selector ?? null;
    const fullPage = options.fullPage === true;
    const format = options.format === "jpeg" || options.format === "jpg" ? "jpeg" : "png";
    const quality = format === "jpeg"
        ? clamp(Math.round(Number(options.quality) || 80), 1, 100)
        : undefined;

    // captureTab works on background tabs; only the captureVisibleTab
    // fallback may activate the tab.
    let annotations = null;
    let rect = null;
    let notes = [];

    try {
        const page = await sendAgent(tabId, "get_page_rect", {});

        if (annotate) {
            const rendered = await sendAgent(tabId, "render_annotations", { selector });
            annotations = rendered.annotations || [];

            if (rendered.targetRect) {
                rect = intRect({
                    x: rendered.targetRect.x + (rendered.scrollX || 0),
                    y: rendered.targetRect.y + (rendered.scrollY || 0),
                    width: rendered.targetRect.width,
                    height: rendered.targetRect.height,
                });
            } else if (fullPage) {
                rect = intRect({ x: 0, y: 0, width: page.width, height: page.height });
            }
        } else if (selector) {
            const target = await sendAgent(tabId, "get_element_rect", { selector });
            rect = intRect(target.pageRect || target.rect);
        } else if (fullPage) {
            rect = intRect({ x: 0, y: 0, width: page.width, height: page.height });
        }

        if (rect) {
            const clamped = clampToPage(rect, page);
            if (clamped.width !== rect.width || clamped.height !== rect.height) {
                notes.push("requested region extended past the document and was clamped");
            }
            rect = clamped;
        }

        if (annotate) {
            // Let the overlay paint before capture.
            try {
                await sendAgent(tabId, "next_frame", {});
            } catch {
                // Ignore frame failures.
            }
            await sleep(80);
        }

        const { dataUrl, usedRect, activated } = await capture(tab, rect, format, quality);
        if (activated) {
            notes.push("captureTab could not capture the background tab; activated it for captureVisibleTab");
        }
        let finalDataUrl = dataUrl;

        // Origin of the final image in page (document) CSS pixels.  The
        // annotation overlay is drawn in page coordinates, so cropped and
        // viewport captures must subtract this to line up with image pixels.
        let imageOrigin = { x: page.scrollX || 0, y: page.scrollY || 0 };

        if (rect && usedRect) {
            imageOrigin = { x: rect.x, y: rect.y };
        } else if (rect) {
            // Native rect capture unavailable: crop the full viewport in-page.
            const viewportRect = pageToViewportRect(rect, page);
            const insideViewport = viewportRect.x >= 0 && viewportRect.y >= 0 &&
                viewportRect.x + viewportRect.width <= page.viewportWidth &&
                viewportRect.y + viewportRect.height <= page.viewportHeight;

            if (insideViewport) {
                try {
                    const cropped = await sendAgent(tabId, "crop_image", { dataUrl, rect: viewportRect }, 20000);
                    if (cropped && cropped.dataUrl) {
                        finalDataUrl = cropped.dataUrl;
                        imageOrigin = { x: rect.x, y: rect.y };
                        notes.push("rect capture was emulated with a canvas crop");
                    }
                } catch (error) {
                    notes.push(`region crop failed: ${error.message}`);
                }
            } else {
                notes.push("requested region is outside the visible viewport; capture is uncropped");
            }
        }

        const base64 = String(finalDataUrl).includes(",")
            ? String(finalDataUrl).slice(String(finalDataUrl).indexOf(",") + 1)
            : String(finalDataUrl);

        const adjustedAnnotations = (annotations || []).map(annotation => ({
            ...annotation,
            x: annotation.x - imageOrigin.x,
            y: annotation.y - imageOrigin.y,
        }));

        return {
            ok: true,
            tabId,
            windowId: tab.windowId,
            dataUrl: finalDataUrl,
            base64,
            format,
            annotate,
            annotations: adjustedAnnotations,
            rect,
            usage: {
                // Viewport captures have no rect; report the viewport size so
                // callers do not have to treat width/height as optional.
                width: rect ? rect.width : page.viewportWidth,
                height: rect ? rect.height : page.viewportHeight,
                fullPage,
                selector,
                imageOrigin,
            },
            notes,
        };
    } finally {
        if (annotate) {
            try {
                await sendAgent(tabId, "clear_annotations", {}, 5000);
            } catch {
                // Best effort cleanup.
            }
        }
    }
}
