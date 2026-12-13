// A parent harness already walks its same-origin documents. Only cross-origin
// boundaries start new ref namespaces. Never recycle a tab ref when a child
// navigates, even if Firefox reuses its frameId and the harness restarts at e1.
const tabs = new Map();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function state(tabId) {
    if (!tabs.has(tabId)) tabs.set(tabId, { next: 1, refs: new Map(), documents: new Map() });
    return tabs.get(tabId);
}

function documentRefs(tabId, frameId) {
    const { documents } = state(tabId);
    if (!documents.has(frameId)) documents.set(frameId, new Map());
    return documents.get(frameId);
}

export function clearFrames(tabId) {
    tabs.delete(tabId);
}

function invalidate(tabId, frameId) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    if (!frameId) {
        tab.documents.clear();
        tab.refs.clear();
        return;
    }
    for (const ref of tab.documents.get(frameId)?.values() || []) tab.refs.delete(ref);
    tab.documents.delete(frameId);
}

globalThis.browser?.webNavigation?.onCommitted?.addListener(({ tabId, frameId }) => invalidate(tabId, frameId));

export function globalRef(tabId, frameId, localRef) {
    if (!localRef) return localRef;
    const refs = documentRefs(tabId, frameId);
    if (!refs.has(localRef)) {
        const tab = state(tabId);
        const ref = 'e' + tab.next++;
        refs.set(localRef, ref);
        tab.refs.set(ref, { frameId, selector: '@' + localRef });
    }
    return refs.get(localRef);
}

function parseRef(selector) {
    return /^(?:@|ref=)?(e\d+)$/i.exec(String(selector).trim())?.[1].toLowerCase();
}

export function resolveRef(tabId, selector) {
    const ref = parseRef(selector);
    if (!ref) return { frameId: 0, selector };
    const target = tabs.get(tabId)?.refs.get(ref);
    if (!target) throw new Error('Unknown ref @' + ref + '. Run snapshot again after navigation.');
    return target;
}

export function sendFrame(tabId, frameId, action, params = {}, timeoutMs = 15000) {
    return browser.tabs.sendMessage(tabId, { target: 'agent-page', action, params, timeoutMs }, { frameId });
}

async function inventory(tabId) {
    if (!browser.webNavigation?.getAllFrames) return null;
    const frames = await browser.webNavigation.getAllFrames({ tabId }).catch(() => null);
    if (!frames) return null;
    const index = new Map(frames.map(frame => [frame.frameId, frame]));
    for (const id of tabs.get(tabId)?.documents.keys() || []) {
        if (id && !index.has(id)) invalidate(tabId, id);
    }
    return index;
}

// Use the browser's window-to-frame identity, never URL equality. The parent
// may skip several same-origin levels, but must be an actual ancestor.
export async function discoverFrames(tabId) {
    const frames = [{ frameId: 0, parentFrameId: -1 }];
    const index = await inventory(tabId);
    if (!index || index.size < 2) return frames;
    const parents = new Set([...index.values()].map(frame => frame.parentFrameId));
    const seen = new Set([0]);
    let level = frames.slice();
    while (level.length) {
        const groups = await Promise.all(level.map(async ({ frameId }) => {
            if (!parents.has(frameId)) return [];
            const reply = await sendFrame(tabId, frameId, 'frame_children', {}, 2000).catch(() => null);
            return (reply?.frames || []).map(child => ({ ...child, parentFrameId: frameId }));
        }));
        level = [];
        for (const child of groups.flat()) {
            const id = child.frameId;
            if (seen.has(id) || !index.has(id)) continue;
            let ancestor = index.get(id).parentFrameId;
            while (ancestor > 0 && ancestor !== child.parentFrameId) ancestor = index.get(ancestor)?.parentFrameId;
            if (ancestor !== child.parentFrameId) continue;
            seen.add(id);
            level.push(child);
            frames.push(child);
        }
    }
    return frames;
}

// A local snapshot has quoted names that may themselves mention "[ref=e1]".
// Only translate the generated attribute in the first, unquoted group.
const attribute = /^(\s*- \S+(?: "(?:\\.|[^"\\])*")? \[[^\]]*?\bref=)(e\d+)\b/;

async function stitchedSnapshot(tabId, frameId, params, timeoutMs) {
    const documents = new Map();
    const take = async (id, options) => {
        const refs = documentRefs(tabId, id);
        const result = await sendFrame(tabId, id, 'snapshot', options, timeoutMs);
        if (tabs.get(tabId)?.documents.get(id) !== refs) throw new Error('Page navigated before the agent request finished');
        documents.set(id, refs);
        return result;
    };
    const root = await take(frameId, params);
    if (typeof root?.tree !== 'string') return root;

    const frames = await discoverFrames(tabId);
    const children = new Map();
    for (const frame of frames.slice(1)) children.set(frame.parentFrameId + ':' + frame.ref, frame);
    const refs = [];
    const removed = [];
    let collapsed = 0;
    const budget = Number(params.maxChars) || Infinity;
    const render = async (id, snapshot, indent, remaining) => {
        // A sibling or a discovery request could have outlived this
        // document. Never install its local refs in the replacement.
        if (tabs.get(tabId)?.documents.get(id) !== documents.get(id)) {
            if (id === frameId) throw new Error('Page navigated before the agent request finished');
            return '';
        }
        collapsed += snapshot.landmarksCollapsed || 0;
        const map = local => globalRef(tabId, id, local);
        // Preserve refs even when the harness collapsed a landmark.
        for (const entry of snapshot.refs || []) refs.push({ ...entry, ref: map(entry.ref) });
        for (const local of snapshot.removedRefs || []) removed.push(map(local));
        const lines = snapshot.tree.split('\n').map(line => {
            const local = attribute.exec(line)?.[2];
            const child = children.get(id + ':' + local);
            const ref = map(local);
            let text = indent + (ref ? line.replace(attribute, (_, prefix) => prefix + ref) : line);
            if (child) text = text.replace('cross-origin]', 'cross-origin, frameId=' + child.frameId + ']');
            return { text, child };
        });

        // Reserve the main document before sharing spare space between
        // embedded documents. An early ad cannot displace later controls.
        const base = lines.reduce((n, line) => n + line.text.length + 1, -1);
        const spare = remaining - base;
        const share = Math.floor(spare / Math.max(1, lines.filter(line => line.child).length));
        if (share > 0) {
            await Promise.all(lines.map(async line => {
                if (!line.child) return;
                const options = { ...params, selector: null, maxChars: Number.isFinite(share) ? share : null };
                // A sandboxed or disappearing frame leaves its placeholder.
                line.snapshot = await take(line.child.frameId, options).catch(() => null);
            }));
        }
        const output = [];
        let length = -1;
        for (const line of lines) {
            if (length + line.text.length + 1 > remaining) {
                const note = indent + '[truncated: use a scoped snapshot]';
                if (length + note.length + 1 <= remaining) output.push(note);
                break;
            }
            output.push(line.text);
            length += line.text.length + 1;
            if (line.snapshot?.tree) {
                const prefix = /^\s*/.exec(line.text)[0] + '  ';
                const tree = await render(line.child.frameId, line.snapshot, prefix, share - 1);
                if (tree) {
                    output.push(tree);
                    length += tree.length + 1;
                }
            }
        }
        return output.join('\n');
    };
    const tree = await render(frameId, root, '', budget);
    if (frameId) {
        const tab = await browser.tabs.get(tabId);
        root.url = tab.url;
        root.title = tab.title;
    }
    if (!root.refs && frames.length === 1 && tree === root.tree) return root;
    return { ...root, tree, refs, removedRefs: removed, landmarksCollapsed: collapsed, count: refs.length };
}

async function search(tabId, action, params, timeoutMs) {
    const start = Date.now();
    const timeout = Math.max(0, Number(params.timeout ?? params.timeoutMs ?? 10000) || 0);
    const gone = ['hidden', 'detached'].includes(params.state);
    // Poll condition waits across a fresh inventory to include frames that
    // appear while waiting. "Gone" requires agreement from all visible frames.
    do {
        const frames = await discoverFrames(tabId);
        const responses = await Promise.allSettled(frames.map(async ({ frameId }) => {
            const options = action === 'wait' ? { ...params, timeout: 0, timeoutMs: 0 } : params;
            const refs = documentRefs(tabId, frameId);
            const result = await sendFrame(tabId, frameId, action, options, timeoutMs);
            if (tabs.get(tabId)?.documents.get(frameId) !== refs) throw new Error('Page navigated before the agent request finished');
            if (action === 'wait') return { ...result, frameId };
            return { ...result, frameId, ref: globalRef(tabId, frameId, result.ref) };
        }));
        const hits = responses.filter(r => r.status === 'fulfilled').map(r => r.value);
        if (action === 'locate') {
            if (!hits.length) throw responses[0].reason;
            return { ...hits[0], matches: hits.reduce((sum, hit) => sum + hit.matches, 0) };
        }
        const misses = responses.filter(r => r.status === 'rejected' && /wait\(\) timed out/.test(r.reason.message));
        if (responses[0].status === 'rejected' && !misses.includes(responses[0])) throw responses[0].reason;
        if (gone ? !misses.length : hits.length) return { ...hits[0], waited: Date.now() - start };
        const remaining = timeout - (Date.now() - start);
        if (remaining <= 0) throw new Error(misses[0].reason.message.replace('after 0ms', 'after ' + timeout + 'ms'));
        await pause(Math.min(100, remaining));
    } while (true);
}

async function prepareAction(tabId, frameId, params) {
    const frames = await discoverFrames(tabId);
    const ancestors = [];
    for (let id = frameId; id;) {
        const frame = frames.find(f => f.frameId === id);
        if (!frame) throw new Error('Target frame is hidden or gone. Run snapshot again.');
        ancestors.push(frame);
        id = frame.parentFrameId;
    }
    for (const frame of ancestors.slice().reverse()) {
        await sendFrame(tabId, frame.parentFrameId, 'frame_scroll', { selector: '@' + frame.ref });
    }
    if (!params.selector || params.force) return;
    let point = await sendFrame(tabId, frameId, 'frame_point', { selector: params.selector });
    for (const frame of ancestors) {
        point = await sendFrame(tabId, frame.parentFrameId, 'frame_hit', {
            selector: '@' + frame.ref, x: point.x, y: point.y,
        });
    }
}

const interactions = new Set(['click', 'dblclick', 'contextmenu', 'hover', 'fill', 'type',
    'press', 'select', 'check', 'uncheck', 'focus']);

export function frameRoute(tabId, action, params, timeoutMs) {
    const target = params.selector ?? params.ref ?? params.target;
    const resolved = resolveRef(tabId, target);
    const scoped = !!parseRef(target);
    const frameId = scoped ? resolved.frameId : params.frameId ?? 0;
    if (!Number.isSafeInteger(frameId) || frameId < 0) throw new Error('Invalid frameId');
    const options = scoped ? { ...params, selector: resolved.selector } : params;
    const refs = documentRefs(tabId, frameId);
    const stale = () => tabs.get(tabId)?.documents.get(frameId) !== refs;
    let dispatched = false;
    let before;

    async function send() {
        if (scoped && stale()) throw new Error('Stale ref. Run snapshot again.');
        if (action === 'snapshot') {
            const result = await stitchedSnapshot(tabId, frameId, options, timeoutMs);
            return scoped ? { ...result, selector: params.selector } : result;
        }
        if (!scoped && frameId === 0 && (action === 'locate' ||
            (action === 'wait' && (params.selector != null || params.text != null)))) {
            return search(tabId, action, params, timeoutMs);
        }
        if (frameId && interactions.has(action)) {
            await prepareAction(tabId, frameId, options);
            before = (await inventory(tabId))?.get(frameId);
            if (!before || stale()) throw new Error('Target frame changed. Run snapshot again.');
        }
        dispatched = true;
        let result;
        const started = Date.now();
        try {
            result = await sendFrame(tabId, frameId, action, options, timeoutMs);
        } catch (error) {
            // A scoped disappearance wait loses its message port if the
            // entire frame goes away. Confirm teardown before reporting it.
            if (frameId && action === 'wait' && ['hidden', 'detached'].includes(params.state)) {
                await inventory(tabId);
                if (stale()) return { ok: true, state: params.state, waited: Date.now() - started };
            }
            throw error;
        }
        if (!result?.ref) return result;
        if (stale()) return { ...result, ref: null };
        return { ...result, ref: globalRef(tabId, frameId, result.ref) };
    }

    // Enter and clicks can destroy a modal or replace only a subdocument.
    // Check the owning frame after the usual top-level navigation grace
    // period. Never replay the interaction in a replacement document.
    async function navigation() {
        if (!frameId || !dispatched || !before) return null;
        const index = await inventory(tabId);
        if (!index) return null;
        const frame = index.get(frameId);
        if (!frame) return { navigated: true, navigationStatus: 'frame-removed' };
        if (!stale() && frame.url === before.url) return null;
        const deadline = Date.now() + 5000;
        let navigationStatus = 'loading';
        do {
            const ping = await sendFrame(tabId, frameId, 'ping', {}, 500).catch(() => null);
            if (ping?.ready) {
                navigationStatus = 'complete';
                break;
            }
            await pause(100);
        } while (Date.now() < deadline);
        return { navigated: true, navigationStatus, navigatedUrl: frame.url };
    }
    return { frameId, send, navigation };
}
