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
