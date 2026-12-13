import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { clearFrames, globalRef, resolveRef } from '../src/agent/background/frames.js';
import { readUrl } from '../src/agent/background/read.js';
import { takeScreenshot } from '../src/agent/background/screenshot.js';

const page = {
    width: 1000, height: 1000, viewportWidth: 500, viewportHeight: 500,
    scrollX: 10, scrollY: 20,
};

const tree = [
    { frameId: 0, parentFrameId: -1 },
    { frameId: 4, parentFrameId: 0, ref: 'e2', rect: { x: 50, y: 60, width: 100, height: 100 } },
    { frameId: 9, parentFrameId: 4, ref: 'e2', rect: { x: -5, y: 20, width: 100, height: 50 } },
    { frameId: 8, parentFrameId: 0, ref: 'e3', rect: { x: 100, y: 200, width: 100, height: 50 } },
];

function mock(handler, captureTab = async () => 'data:image/png;base64,YQ==') {
    clearFrames(1);
    globalThis.browser = {
        webNavigation: { getAllFrames: async () => tree },
        tabs: {
            get: async () => ({ id: 1, windowId: 2, active: false }),
            captureTab,
            sendMessage: async (tabId, { action, params }, { frameId }) => {
                assert.equal(tabId, 1);
                if (action === 'get_page_rect') {
                    assert.equal(frameId, 0);
                    return page;
                }
                if (action === 'frame_children') {
                    return { frames: tree.filter(f => f.parentFrameId === frameId) };
                }
                return handler(frameId, action, params);
            },
        },
    };
}

test('reader expands nested placeholders in order, tolerating a disappearing sibling', async () => {
    mock((id, action) => {
        assert.equal(action, 'read_dom');
        if (id === 0) return { html: '<p>start</p><!--agent-frame:e2--><!--agent-frame:e3--><p>end</p>' };
        if (id === 4) return { html: '<p>child</p><!--agent-frame:e2-->' };
        if (id === 9) return { html: '<p>inner</p>', truncated: true };
        throw new Error('Frame gone');
    });
    const result = await readUrl(null, 1);
    assert.equal(result.markdown.replace(/\s+/g, ' '), 'start child inner end');
    assert.equal(result.truncated, true);
});

test('overlays use global refs, clip nested frames, and clean up every painted document', async () => {
    const cleared = [], painted = [], labels = {};
    mock((id, action, params) => {
        if (action === 'clear_annotations') return cleared.push(id);
        if (action === 'next_frame') return painted.push(id);
        assert.equal(action, 'render_annotations');
        labels[id] = params.labels?.e1 || 'e1';
        return {
            annotations: [{ ref: 'e1', x: 10, y: 20, width: 40, height: 60 }],
            scrollX: 10, scrollY: 20,
        };
    });
    const result = await takeScreenshot(1, { annotate: true });
    assert.deepEqual(painted.sort(), [0, 4, 8, 9]);
    assert.deepEqual(cleared.sort(), painted);
    assert.equal(result.annotations.length, 4);
    for (const mark of result.annotations) {
        const { frameId, selector } = resolveRef(1, '@' + mark.ref);
        assert.equal(selector, '@e1');
        assert.equal(labels[frameId], mark.ref);
        if (frameId === 9) {
            assert.deepEqual([mark.x, mark.y, mark.width, mark.height], [50, 80, 35, 50]);
        }
    }
});

test('a child selector crops to its visible area in top document coordinates', async () => {
    mock((id, action, params) => {
        assert.equal(id, 9);
        assert.equal(action, 'get_element_rect');
        assert.equal(params.selector, '@e77');
        return { rect: { x: 0, y: 0, width: 40, height: 60 } };
    });
    const selector = '@' + globalRef(1, 9, 'e77');
    const result = await takeScreenshot(1, { selector });
    assert.deepEqual(result.rect, { x: 60, y: 100, width: 35, height: 50 });
});

test('scoped captures only paint descendant frames and clean up on failure', async () => {
    const cleared = [];
    mock((id, action) => {
        if (action === 'clear_annotations') return cleared.push(id);
        return { frames: [{ ref: 'e2' }], targetRect: { x: 0, y: 0, width: 100, height: 100 } };
    }, async () => { throw new Error('capture unavailable'); });
    await assert.rejects(takeScreenshot(1, { annotate: true, selector: '#scope' }));
    assert.deepEqual(cleared.sort(), [0, 4, 9]);
});

test('the MAIN reader marks visible cross-origin slots and resolves links in their own document', () => {
    const source = readFileSync(new URL('../src/agent/page/harness.js', import.meta.url), 'utf8');
    const reader = source.slice(source.indexOf('const READ_SKIP_TAGS'), source.indexOf('function scrollIntoViewForHitTest'));
    const node = (localName, extra) => ({
        nodeType: 1, localName, childNodes: [], attributes: [], getAttribute: () => null,
        hasAttribute: () => false, ...extra,
    });
    const documentElement = node('body', { childNodes: [
        node('iframe', { visible: false }),
        { ...node('iframe', { visible: true }), get contentDocument() { throw new Error('Cross-origin'); } },
        node('a', { attributes: [{ name: 'href', value: 'a' }], baseURI: 'https://child.test/docs/' }),
    ] });
    const serialize = new Function(
        'document', 'location', 'frameStatus', 'ensureRef', 'isFrameVisible',
        reader + '\nreturn serializeReadDom;',
    )({ documentElement }, {}, () => ({}), () => 'e7', frame => frame.visible);
    assert.equal(serialize().html, '<body><!--agent-frame:e7--><a href="https://child.test/docs/a"></a></body>');
});
