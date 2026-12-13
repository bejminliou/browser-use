import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Exercise only the reviewed repository definitions against synthetic DOMs.
function evaluate(file, href, document) {
  const path = new URL(`../../site-tools/${file}.json`, import.meta.url);
  const [tool] = JSON.parse(readFileSync(path, 'utf8')).tools;
  return new Function('document', 'location', tool.output.code)(document, new URL(href));
}

test('watch rejects a stale player and reads the current position without seeking', () => {
  const player = {currentTime: 42.9};
  const root = {
    getAttribute: key => key === 'video-id' && 'current',
    querySelector: key => key === 'video' ? player : {innerText: ' Title '},
  };
  const watch = id => evaluate('www.youtube.com/watch', 'https://www.youtube.com/watch?v=' + id, {querySelector: () => root});
  assert.throws(() => watch('previous'), /Video changed/);
  assert.equal(watch('current').positionSeconds, 42);
  assert.equal(watch('current').title, 'Title');
  assert.equal(player.currentTime, 42.9);
});

test('search skips hidden cards, duplicates and external URLs, stripping tracking', () => {
  const card = (href, visible = true) => ({
    getClientRects: () => visible ? [{}] : [],
    querySelector: () => ({href, textContent: ' Example '}),
  });
  const link = 'https://www.youtube.com/watch?v=123';
  const results = evaluate('www.youtube.com/search', 'https://www.youtube.com/results?q=a', {
    querySelectorAll: () => [card(link), card(link+'&extra=yes'), card(link+'4', false), card('https://example.org/watch?v=1234')],
  });
  assert.deepEqual(results, [{title:'Example', channel:'Example', url:link}]);
});

test('GitHub only returns the overview README, even if an issue contains Markdown', () => {
  const read = path => evaluate('github.com/readme', 'https://github.com/org/project' + path, {
    querySelector: key => key.startsWith('meta') ? {content:'org/project'} : {innerText:' README '},
  });
  assert.equal(read('/'), 'README');
  assert.throws(() => read('/issues/1'), /overview/);
});

test('youtube ask reads only the latest question, answer and follow-ups', () => {
  const mkNode = (parent, {text = '', query = {}} = {}) => ({
    parentElement: parent,
    nextElementSibling: null,
    innerText: text,
    querySelector: sel => query[sel] || null,
    querySelectorAll: sel => query[sel] || [],
  });
  const contents = {parentElement: null};
  const turn1Wrap = mkNode(contents);
  const turn1 = mkNode(turn1Wrap, {text: 'First question?'});
  const ans1Wrap = mkNode(contents, {
    query: {'you-chat-item-view-model markdown-div': {innerText: 'Old answer'}},
  });
  const turn2Wrap = mkNode(contents);
  const turn2 = mkNode(turn2Wrap, {text: ' Second question? '});
  const ans2Wrap = mkNode(contents, {
    query: {'you-chat-item-view-model markdown-div': {innerText: ' New answer (0:10) '}},
  });
  const chipsWrap = mkNode(contents, {
    query: {'you-chat-chips-data button': [{innerText: ' Follow up 1 '}, {textContent: 'Follow up 2'}]},
  });
  turn1Wrap.nextElementSibling = ans1Wrap;
  ans1Wrap.nextElementSibling = turn2Wrap;
  turn2Wrap.nextElementSibling = ans2Wrap;
  ans2Wrap.nextElementSibling = chipsWrap;

  const panel = {
    querySelector: sel => sel.includes('#contents') ? contents : null,
    querySelectorAll: sel => sel === 'yt-chat-user-turn-view-model' ? [turn1, turn2] : [],
  };
  contents.querySelectorAll = panel.querySelectorAll;

  const ask = (id, withPanel = true) => evaluate('www.youtube.com/ask', 'https://www.youtube.com/watch?v=' + id, {
    querySelector: () => ({
      getAttribute: k => k === 'video-id' && 'current',
      querySelector: s => {
        if (s.includes('PAyouchat')) return withPanel ? panel : null;
        if (s.includes('h1')) return {innerText: ' Demo Video '};
        return null;
      },
    }),
  });

  assert.throws(() => ask('stale'), /Video changed/);
  assert.throws(() => ask('current', false), /not open/);
  assert.deepEqual(ask('current'), {
    url: 'https://www.youtube.com/watch?v=current',
    title: 'Demo Video',
    question: 'Second question?',
    answer: 'New answer (0:10)',
    followUps: ['Follow up 1', 'Follow up 2'],
  });
});

test('youtube transcript supports modern and legacy panels and rejects missing segments', () => {
  const modernSeg = (ts, text) => ({
    querySelector: sel => sel.includes('Timestamp') ? {innerText: ts} : {innerText: text},
  });
  const legacySeg = (ts, text) => ({
    querySelector: sel => sel.includes('timestamp') ? {textContent: ts} : {textContent: text},
  });
  const modernPanel = {
    getAttribute: () => null,
    querySelector: s => s === 'transcript-segment-view-model' ? {} : null,
    querySelectorAll: s => s === 'transcript-segment-view-model'
      ? [modernSeg('0:00', 'Hello'), modernSeg('0:05', 'World')]
      : [],
  };
  const legacyPanel = {
    getAttribute: k => k === 'target-id' ? 'engagement-panel-searchable-transcript' : null,
    querySelector: s => s === 'ytd-transcript-segment-renderer' ? {} : null,
    querySelectorAll: s => s === 'ytd-transcript-segment-renderer'
      ? [legacySeg('0:01', 'Legacy line')]
      : [],
  };

  const run = (id, panels) => evaluate('www.youtube.com/transcript', 'https://www.youtube.com/watch?v=' + id, {
    querySelector: () => ({
      getAttribute: k => k === 'video-id' && 'current',
      querySelector: s => s.includes('h1') ? {innerText: ' Talk '} : null,
      querySelectorAll: () => panels,
    }),
  });

  assert.throws(() => run('stale', [modernPanel]), /Video changed/);
  assert.throws(() => run('current', []), /No transcript segments/);
  assert.deepEqual(run('current', [modernPanel]), {
    url: 'https://www.youtube.com/watch?v=current',
    title: 'Talk',
    segmentCount: 2,
    transcript: '[0:00] Hello\n[0:05] World',
  });
  assert.deepEqual(run('current', [legacyPanel]), {
    url: 'https://www.youtube.com/watch?v=current',
    title: 'Talk',
    segmentCount: 1,
    transcript: '[0:01] Legacy line',
  });
});
