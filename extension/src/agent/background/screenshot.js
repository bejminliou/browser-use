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

import { discoverFrames, globalRef, resolveRef, sendFrame } from "./frames.js";

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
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

function intersect(rect, clip) {
    const x = Math.max(rect.x, clip.x);
    const y = Math.max(rect.y, clip.y);
    const width = Math.min(rect.x + rect.width, clip.x + clip.width) - x;
    const height = Math.min(rect.y + rect.height, clip.y + clip.height) - y;
    return width > 0 && height > 0 ? { ...rect, x, y, width, height } : null;
}

// Each child viewport starts inside its parent's iframe border. Clip before
// the next translation so hidden parts never reappear in an ancestor.
function project(rect, frameId, frames, page) {
    while (frameId !== 0) {
        const frame = frames.get(frameId);
        if (!frame?.rect) return null;
        rect = intersect({
            ...rect, x: rect.x + frame.rect.x, y: rect.y + frame.rect.y,
        }, frame.rect);
        if (!rect) return null;
        frameId = frame.parentFrameId;
    }
    return { ...rect, x: rect.x + page.scrollX, y: rect.y + page.scrollY };
}

async function renderFrames(tabId, frames, page, owner, painted, notes) {
    const annotations = [];
    async function render(frameId, selector) {
        painted.add(frameId);
        let rendered = await sendFrame(tabId, frameId, "render_annotations", { selector });
        const labels = Object.fromEntries((rendered.annotations || []).map(({ ref }) =>
            [ref, globalRef(tabId, frameId, ref)]));
        // Newly encountered refs can collide with those of another frame.
        // Redraw only when the numbers painted by the harness differ.
        if (Object.keys(labels).some(ref => labels[ref] !== ref)) {
            rendered = await sendFrame(tabId, frameId, "render_annotations", { selector, labels });
        }
        for (const mark of rendered.annotations || []) {
            const ref = labels[mark.ref];
            if (!ref) continue;
            const projected = project({
                ...mark, ref, label: ref.slice(1),
                x: mark.x - (rendered.scrollX || 0), y: mark.y - (rendered.scrollY || 0),
            }, frameId, frames, page);
            if (projected) annotations.push(projected);
        }

        const children = [...frames.values()].filter(child =>
            child.parentFrameId === frameId &&
            (!selector || rendered.frames?.some(item => item.ref === child.ref)));
        await Promise.all(children.map(async child => {
            try {
                await render(child.frameId, null);
            } catch {
                notes.push(`could not annotate frame ${child.frameId}`);
            }
        }));
        return rendered.targetRect;
    }
    const target = await render(owner.frameId, owner.selector);
    return { annotations, target };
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
    const notes = [];
    const painted = new Set();

    try {
        const page = await sendFrame(tabId, 0, "get_page_rect");
        if (annotate || selector) {
            const frames = new Map((await discoverFrames(tabId)).map(f => [f.frameId, f]));
            const owner = selector ? resolveRef(tabId, selector) : { frameId: 0, selector: null };
            let target;
            if (annotate) {
                ({ annotations, target } = await renderFrames(tabId, frames, page, owner, painted, notes));
            } else {
                target = (await sendFrame(tabId, owner.frameId, "get_element_rect", { selector: owner.selector })).rect;
            }
            if (selector) {
                rect = target && intRect(project(target, owner.frameId, frames, page));
                if (!rect) throw new Error("Screenshot target is outside its visible frame");
            }
        }
        if (!rect && fullPage) {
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
            // Let all overlays paint, tolerating frames removed mid-capture.
            await Promise.allSettled([...painted].map(id => sendFrame(tabId, id, "next_frame")));
            await sleep(80);
        }

        const { dataUrl, usedRect, activated } = await capture(tab, rect, format, quality);
        if (activated) {
            notes.push("captureTab could not capture the background tab; activated it for captureVisibleTab");
        }
        let finalDataUrl = dataUrl;
        let croppedToRect = usedRect;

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
                    const cropped = await sendFrame(tabId, 0, "crop_image", { dataUrl, rect: viewportRect }, 20000);
                    if (cropped && cropped.dataUrl) {
                        finalDataUrl = cropped.dataUrl;
                        croppedToRect = true;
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

        const bounds = rect && croppedToRect
            ? rect
            : { ...imageOrigin, width: page.viewportWidth, height: page.viewportHeight };
        const adjustedAnnotations = (annotations || [])
            .map(mark => intersect(mark, bounds))
            .filter(Boolean)
            .map(annotation => ({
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
                width: bounds.width,
                height: bounds.height,
                fullPage,
                selector,
                imageOrigin,
            },
            notes,
        };
    } finally {
        await Promise.allSettled([...painted].map(id => sendFrame(tabId, id, "clear_annotations", {}, 5000)));
    }
}
