import assert from 'node:assert/strict';
import { test } from 'node:test';

let onCommit;
globalThis.browser = {
    webNavigation: { onCommitted: { addListener(fn) { onCommit = fn; } } },
    tabs: { onRemoved: { addListener() {} } },
};
const { AgentController: agent } = await import('../src/agent/background/controller.js');
const { resolveRef, clearFrames, globalRef } = await import('../src/agent/background/frames.js');

const tabId = 12;
const iframe = '- Iframe [ref=e1, cross-origin]';
const top = { frameId: 0, parentFrameId: -1, url: 'https://parent.example' };
const child = { frameId: 8, parentFrameId: 0, ref: 'e1', url: 'https://child.example' };
const nested = { frameId: 9, parentFrameId: 8, ref: 'e1', url: 'https://nested.example' };

function fixture(handler) {
    clearFrames(tabId);
    agent.invalidate(tabId);
    const documents = [top, child, nested];
    const calls = [];
    browser.webNavigation.getAllFrames = async () => documents;
    browser.tabs.get = async () => ({ id: tabId, status: 'complete', url: top.url, title: 'Parent', active: true });
    browser.tabs.sendMessage = async (id, { action, params }, { frameId }) => {
        assert.equal(id, tabId);
        calls.push([frameId, action, params]);
        if (action === 'frame_children') return { frames: documents.filter(f => f.parentFrameId === frameId) };
        return handler(frameId, action, params, documents);
    };
    return { calls, documents };
}

test('snapshot stitches nested documents, keeps quoted refs literal, scopes and diffs globally', async () => {
    let label = 'Save [ref=e1]';
    fixture((id, action, params) => {
        assert.equal(action, 'snapshot');
        const button = '- button "' + label + '" [ref=e1]';
        return {
            tree: id === 9 ? button : iframe,
            refs: [{ ref: 'e1', name: id === 9 ? label : '', role: id === 9 ? 'button' : 'Iframe' }],
            selector: params.selector,
            url: 'https://nested.example',
        };
    });
    const full = await agent.snapshot(tabId);
    assert.match(full.tree, /frameId=8\]\n  - Iframe \[ref=e2, cross-origin, frameId=9\]\n    - button "Save \[ref=e1\]" \[ref=e3\]/);
    assert.deepEqual(full.refs.map(r => r.ref), ['e1', 'e2', 'e3']);
    assert.equal((await agent.snapshot(tabId, { delta: true })).kind, 'unchanged');
    label = 'Submit';
    assert.match((await agent.diffSnapshot(tabId)).diff, /Submit/);
    const scoped = await agent.snapshot(tabId, { selector: '@e2' });
    assert.equal(scoped.selector, '@e2');
    assert.equal(scoped.url, top.url);
    assert.match(scoped.tree, /^- Iframe \[ref=e2.*\n  - button "Submit" \[ref=e3\]/);
    assert.equal((await agent.snapshot(tabId, { selector: '@e3' })).tree, '- button "Submit" [ref=e3]');
});

test('sibling frames with identical URLs remain distinct, bounded and stable across commits', async () => {
    const { documents } = fixture(id => ({
        tree: id ? '- link "X" [ref=e1]\n' + 'x'.repeat(300) :
            iframe + '\n' + iframe.replace('e1', 'e2') + '\n- button "Next" [ref=e3]',
        refs: id ? [{ ref: 'e1' }] : [{ ref: 'e1' }, { ref: 'e2' }, { ref: 'e3' }],
    }));
    documents[2] = { ...child, ref: 'e2', frameId: 9 };
    const result = await agent.snapshot(tabId, { maxChars: 200 });
    assert.ok(result.tree.length <= 200);
    assert.match(result.tree, /button "Next"/);
    assert.equal(resolveRef(tabId, '@e4').frameId, 8);
    assert.equal(resolveRef(tabId, '@e5').frameId, 9);
    onCommit({ tabId, frameId: 8 });
    assert.throws(() => resolveRef(tabId, '@e4'), /Unknown ref/);
    await agent.snapshot(tabId);
    assert.equal(resolveRef(tabId, '@e6').frameId, 8);
    documents.pop();
    await agent.snapshot(tabId);
    assert.throws(() => resolveRef(tabId, '@e5'), /Unknown ref/);
    onCommit({ tabId, frameId: 0 });
    assert.throws(() => resolveRef(tabId, '@e6'), /Unknown ref/);
});

test('locate aggregates matches and wait rediscovers new children, requiring all to agree for hidden', async () => {
    const { documents } = fixture((id, action, params, frames) => {
        if (action === 'locate') {
            if (!id) throw new Error('locate(role) found no matching elements');
            return { matches: id === 8 ? 2 : 1, ref: 'e1' };
        }
        if (frames.length === 1) frames.push(child);
        if (!id === (params.state === 'hidden')) return { ok: true };
        throw new Error('wait() timed out after 0ms');
    });
    const result = await agent.page(tabId, 'locate', { role: 'button' });
    assert.equal(result.matches, 3);
    assert.equal(resolveRef(tabId, result.ref).frameId, 8);
    documents.length = 1;
    const params = { selector: 'button', timeoutMs: 500 };
    assert.equal((await agent.page(tabId, 'wait', params)).frameId, 8);
    await assert.rejects(agent.page(tabId, 'wait', { ...params, timeoutMs: 1, state: 'hidden' }), /after 1ms/);
});

test('actions scroll down and check blockers back up before dispatch, translating the returned ref', async () => {
    let blocked = true;
    const { calls } = fixture((id, action, params) => {
        if (action === 'frame_point') return { x: 1, y: 2 };
        if (action === 'frame_hit') {
            if (id === 0 && blocked) throw new Error('Blocked by overlay');
            return { x: params.x + 10, y: params.y + 20 };
        }
        if (action === 'fill') return { ok: true, ref: 'e41' };
        return {};
    });
    const selector = '@' + globalRef(tabId, 9, 'e41');
    await assert.rejects(agent.page(tabId, 'fill', { selector }), /Blocked by overlay/);
    assert.ok(!calls.some(c => c[1] === 'fill'));
    calls.length = 0;
    blocked = false;
    const result = await agent.page(tabId, 'fill', { selector, value: 'ok' });
    assert.equal(result.ref, 'e1');
    assert.deepEqual(calls.slice(-6), [
        [0, 'frame_scroll', { selector: '@e1' }],
        [8, 'frame_scroll', { selector: '@e1' }],
        [9, 'frame_point', { selector: '@e41' }],
        [8, 'frame_hit', { selector: '@e1', x: 1, y: 2 }],
        [0, 'frame_hit', { selector: '@e1', x: 11, y: 22 }],
        [9, 'fill', { selector: '@e41', value: 'ok' }],
    ]);
});

test('submit tearing down a modal succeeds without replaying the click', async () => {
    const { calls } = fixture((id, action, params, documents) => {
        if (action === 'click') {
            documents.pop();
            throw new Error('Page navigated before the agent request finished');
        }
        return { x: 5, y: 5 };
    });
    const selector = '@' + globalRef(tabId, 9, 'e17');
    const result = await agent.page(tabId, 'click', { selector });
    assert.equal(result.navigationStatus, 'frame-removed');
    assert.equal(calls.filter(c => c[1] === 'click').length, 1);
    assert.throws(() => resolveRef(tabId, selector), /Unknown ref/);
});

test('evaluate targets the same child in harness and both fallback worlds', async t => {
    fixture((id, action) => {
        assert.equal(id, 8);
        assert.equal(action, 'evaluate');
        throw new Error('blocked by CSP');
    });
    const targets = [];
    browser.scripting = { executeScript: async ({ target }) => { targets.push(...target.frameIds); throw new Error('unsupported'); } };
    browser.tabs.executeScript = async (id, details) => { targets.push(details.frameId); return [42]; };
    t.after(() => { delete browser.scripting; delete browser.tabs.executeScript; });
    const result = await agent.evaluate(tabId, { frameId: 8, expression: '42' });
    assert.equal(result.result, 42);
    assert.deepEqual(targets, [8, 8]);
});

test('wait for a known ref to disappear succeeds only when its document really disappeared', async () => {
    let remove = false;
    fixture((id, action, params, documents) => {
        assert.equal(action, 'wait');
        assert.equal(id, 9);
        assert.equal(params.selector, '@e7');
        if (remove) documents.pop();
        throw new Error('Message port closed');
    });
    const selector = '@' + globalRef(tabId, 9, 'e7');
    const params = { selector, state: 'detached' };
    await assert.rejects(agent.page(tabId, 'wait', params), /Message port closed/);
    remove = true;
    const result = await agent.page(tabId, 'wait', params);
    assert.equal(result.state, 'detached');
    assert.equal(result.ok, true);
    assert.throws(() => resolveRef(tabId, selector), /Unknown ref/);
});
