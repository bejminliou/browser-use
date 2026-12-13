const AGENT_PAGE_TIMEOUT = 120000;
const pendingAgentRequests = new Map();
let agentSequence = 0;
let pageHarnessVersion = null;
const harnessReadyWaiters = [];

function nextAgentRequestId() {
    agentSequence += 1;
    return `${Date.now().toString(36)}-${agentSequence.toString(36)}`;
}

function markHarnessReady(version) {
    pageHarnessVersion = version || null;
    while (harnessReadyWaiters.length) {
        const resolve = harnessReadyWaiters.shift();
        resolve(true);
    }
}

function waitForHarnessReady(timeoutMs = 1500) {
    if (pageHarnessVersion) return Promise.resolve(true);

    return new Promise(resolve => {
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };

        const timer = setTimeout(() => finish(false), timeoutMs);
        harnessReadyWaiters.push(() => finish(true));
    });
}

async function requestAgentPage(message) {
    const action = message.action ?? message.command ?? message.method;
    const params = message.params ?? message.args ?? {};
    const id = message.id || nextAgentRequestId();
    const timeoutMs = Number(message.timeoutMs) || AGENT_PAGE_TIMEOUT;

    if (!action) throw new Error('agent-page request is missing an action');

    // Declarative MAIN injection normally runs before the first request.
    // Ask the background to reinject only into this content script's frame.
    if (!pageHarnessVersion && !await waitForHarnessReady(150)) {
        await browser.runtime.sendMessage({ type: 'install-harness' });
        if (!await waitForHarnessReady()) throw new Error('Browser Use harness is not available on this page');
    }

    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingAgentRequests.delete(id);
            reject(new Error(`Agent page request timed out after ${timeoutMs}ms (action=${action})`));
        }, timeoutMs);

        pendingAgentRequests.set(id, { resolve, reject, timer });

        try {
            window.postMessage({ origin: 'browser-use-agent-req', id, action, params }, '*');
        } catch (error) {
            clearTimeout(timer);
            pendingAgentRequests.delete(id);
            reject(error);
        }
    });
}

function settleAgentPageResponse(data) {
    const pending = pendingAgentRequests.get(data.id);
    if (!pending) return;

    pendingAgentRequests.delete(data.id);
    clearTimeout(pending.timer);

    if (data.ok) pending.resolve(data.data);
    else pending.reject(new Error(data.error || 'Agent page request failed'));
}

function rejectPendingAgentRequests(reason) {
    for (const [id, pending] of pendingAgentRequests) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
        pendingAgentRequests.delete(id);
    }
}

// page (MAIN world) <-> content script
window.addEventListener('message', (event) => {
    // `source` is the page window in Firefox; some environments report null.
    if (event.source && event.source !== window) return;

    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.origin === 'browser-use-agent-res' && data.id != null) {
        settleAgentPageResponse(data);
        return;
    }

    if (data.origin === 'browser-use-agent-ready') {
        markHarnessReady(data.version);
        return;
    }
});

window.addEventListener('pagehide', () => rejectPendingAgentRequests('Page navigated before the agent request finished'));

browser.runtime.onMessage.addListener((message) => {
    // Agent RPC: return a Promise so the sender's sendMessage resolves with
    // the page result directly.
    if (message && message.target === 'agent-page') {
        return requestAgentPage(message).then(result => {
            if (message.action !== 'frame_children') return result;
            const frames = [];
            for (const { path, ...frame } of result.frames) {
                try {
                    const child = path.reduce((parent, index) => parent.frames[index], window);
                    const frameId = browser.runtime.getFrameId(child);
                    if (frameId > 0) frames.push({ ...frame, frameId });
                } catch { /* detached during discovery */ }
            }
            return { frames };
        });
    }

});
