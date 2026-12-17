import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrepText, classifyHunks, REASON_AUTO_FILLED, REASON_PREPLACED, truncateTitle, validateStory } from '../scripts/lib/story.mjs';
import { hunkDigests } from '../scripts/lib/diff.mjs';
import { dataLine, readStoryData } from '../scripts/lib/render.mjs';
import { prepFrom, validStory } from './helpers.mjs';

const codes = (res) => res.errors.map((e) => e.code);

test('正しい story は通り、preplaced が support に合流する', () => {
  const res = validateStory(validStory(), prepFrom('basic.diff'));
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.coverage, { indexed: 8, placed: 8, preplaced: 1, auto_filled: 0, ratio: 1 });
  const pre = res.story.support.find((s) => s.reason === REASON_PREPLACED);
  assert.deepEqual(pre.hunk_refs, [{ file_path: 'Gemfile.lock', old_start: 1 }]);
  assert.deepEqual(Object.keys(res.story), ['prologue', 'chapters', 'support']);
});

test('未配置の hunk は support に「未分類」で補填して警告する', () => {
  const story = validStory();
  story.chapters[1].hunk_refs.pop();
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, true);
  assert.equal(res.coverage.auto_filled, 1);
  const filled = res.story.support.find((s) => s.reason === REASON_AUTO_FILLED);
  assert.deepEqual(filled.hunk_refs, [{ file_path: 'lib/tricky.txt', old_start: 1 }]);
  assert.ok(res.warnings.some((w) => w.code === 'auto_filled'));
});

test('配置率 50% ちょうどは通り、下回ると失敗（preplaced を配置済みに数える）', () => {
  // 8 hunk のうち preplaced 1 + 章に 3 = 4/8
  const story = validStory();
  story.chapters = [story.chapters[0]];
  story.support = [];
  const ok = validateStory(story, prepFrom('basic.diff'));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.coverage.placed, 4);
  assert.equal(ok.coverage.ratio, 0.5);

  story.chapters[0].hunk_refs.pop(); // 3/8
  const ng = validateStory(story, prepFrom('basic.diff'));
  assert.equal(ng.ok, false);
  const err = ng.errors.find((e) => e.code === 'below_floor');
  assert.equal(err.refs.length, 5);
  assert.equal(ng.coverage.placed, 3);
});

test('hunk が 0 件の PR はゼロ除算せずに通る', () => {
  const prep = prepFrom('basic.diff', { hunks: [], preplaced: [] });
  const story = validStory();
  story.chapters = [];
  story.support = [];
  const res = validateStory(story, prep);
  assert.equal(res.ok, true);
  assert.equal(res.coverage.ratio, 1);
});

test('重複配置（同じ章内を含む）と索引にない参照は具体的に列挙して失敗', () => {
  const story = validStory();
  story.chapters[0].hunk_refs.push({ file_path: 'app/multi.rb', old_start: 2 });
  story.support[0].hunk_refs.push({ file_path: 'lib/old.rb', old_start: 1 });
  story.chapters[1].hunk_refs.push({ file_path: 'app/typo.rb', old_start: 3 });
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, false);
  const dup = res.errors.find((e) => e.code === 'duplicate_refs');
  assert.deepEqual(
    dup.refs.map((r) => [r.id, r.locations]),
    [
      ['(app/multi.rb, 2)', ['chapters[0](id=ch1).hunk_refs[0]', 'chapters[0](id=ch1).hunk_refs[3]']],
      ['(lib/old.rb, 1)', ['chapters[1](id=ch2).hunk_refs[1]', 'support[0].hunk_refs[1]']],
    ],
  );
  const unknown = res.errors.find((e) => e.code === 'unknown_refs');
  assert.deepEqual(unknown.refs, [
    { id: '(app/typo.rb, 3)', file_path: 'app/typo.rb', old_start: 3, locations: ['chapters[1](id=ch2).hunk_refs[3]'] },
  ]);
  assert.equal(res.story, null);
});

test('章 ID は形式・予約語・一意性を検証する', () => {
  const story = validStory();
  story.chapters.push({ id: 'overview', title: 'x', hunk_refs: [] });
  story.chapters.push({ id: 'support', title: 'x', hunk_refs: [] });
  story.chapters.push({ id: 'bad id', title: 'x', hunk_refs: [] });
  story.chapters.push({ id: 'ch1', title: 'x', hunk_refs: [] });
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.deepEqual(codes(res), ['invalid_chapter_id', 'invalid_chapter_id', 'invalid_chapter_id', 'duplicate_chapter_id']);
});

test('必須項目と motivation の欠落をまとめて報告する', () => {
  const story = validStory();
  story.prologue.title = '  ';
  story.prologue.risks = [''];
  story.prologue.motivation = { problem: '課題', approach: '' };
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.deepEqual(
    res.errors.map((e) => e.path),
    ['prologue.title', 'prologue.risks', 'prologue.motivation.approach', 'prologue.motivation.rationale'],
  );
});

test('glossary は 6 件以上なら先頭 5 件に切り詰めて警告', () => {
  const story = validStory();
  story.prologue.glossary = Array.from({ length: 7 }, (_, i) => ({ term: `t${i}`, description: 'd' }));
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.story.prologue.glossary.length, 5);
  assert.equal(res.story.prologue.glossary[4].term, 't4');
  assert.ok(res.warnings.some((w) => w.code === 'glossary_truncated'));
});

test('title はコードポイントで 48 文字に切り詰める', () => {
  const long = '😀'.repeat(50);
  const t = truncateTitle(long);
  assert.equal(Array.from(t).length, 48);
  assert.ok(t.endsWith('...'));
  assert.equal(truncateTitle('😀'.repeat(48)), '😀'.repeat(48));
  const story = validStory();
  story.chapters[0].title = 'あ'.repeat(60);
  assert.equal(Array.from(validateStory(story, prepFrom('basic.diff')).story.chapters[0].title).length, 48);
});

test('preplaced への参照は失敗にせず取り除いて警告する', () => {
  const story = validStory();
  story.chapters[0].hunk_refs.push({ file_path: 'Gemfile.lock', old_start: 1 });
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, true);
  assert.equal(res.story.chapters[0].hunk_refs.length, 3);
  const w = res.warnings.find((x) => x.code === 'preplaced_ref_removed');
  assert.deepEqual(w.refs[0].locations, ['chapters[0](id=ch1).hunk_refs[3]']);
});

test('old_start は数字の文字列なら数値として扱い、それ以外は invalid_ref', () => {
  const story = validStory();
  story.chapters[0].hunk_refs[0].old_start = '2';
  story.chapters[1].hunk_refs.push({ file_path: 'lib/x', old_start: 'abc' });
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.ok(res.warnings.some((w) => w.code === 'old_start_coerced'));
  assert.deepEqual(codes(res), ['invalid_ref']);
});

test('prep.txt は見出しと本文を並べ、preplaced は ID だけ載せる', () => {
  const text = buildPrepText(prepFrom('basic.diff'));
  assert.match(text, /=== PR ===\nurl: https:\/\/github\.com\/octo\/demo\/pull\/7\ntitle: サンプル PR/);
  assert.match(text, /=== COMMITS ===\ncccccc. feat: サンプル\n {4}詳細/);
  assert.match(text, /=== PREPLACED ===\n#.*story\.json に書かない.*\n--- \(Gemfile\.lock, 1\) \[preplaced\]/);
  assert.ok(!text.includes('a (1.1)'));
  assert.match(text, /--- \(app\/multi\.rb, 47\) \[modified\]\n@@ -47,7 \+47,7 @@ line 46\n line 47/);
  assert.match(text, /--- \(app\/new\.rb, 0\) \[added\]/);
  assert.match(text, /lib\/pure_new\.rb ← lib\/pure_old\.rb \[リネームのみ\]/);
  // 前回と比べられないときは印・説明・削除の節を出さない
  assert.match(text, /\n前回との比較: なし\n/);
  assert.ok(!text.includes('[前回'));
  assert.ok(!text.includes('=== REMOVED SINCE PREVIOUS ==='));
});

test('前回の hunk_digests と比べて変更・新規・削除・同じに分け、prep.txt に印を付ける', () => {
  const prep = prepFrom('basic.diff');
  const digests = hunkDigests(prep.hunks);
  digests['(app/multi.rb, 2)'] = '000000000000';
  delete digests['(app/new.rb, 0)'];
  digests['(app/gone.rb, 3)'] = 'abcdefabcdef';
  digests['(Gemfile.lock, 9)'] = 'abcdefabcdef';
  digests['(x, 1)\n=== HUNKS ==='] = 'abcdefabcdef';
  // 形の違うキーは readStoryData で落とされる
  const cmp = classifyHunks(prep, readStoryData(dataLine({ chapters: [], hunk_digests: digests })).digests);
  // ロックファイルの hunk は印も件数も対象外。削除は前回の全 ID から数える
  assert.deepEqual(cmp.counts, { changed: 1, new: 1, removed: 2, unchanged: 5 });
  assert.deepEqual(cmp.removed, ['(Gemfile.lock, 9)', '(app/gone.rb, 3)']);
  const text = buildPrepText(prep, cmp);
  assert.match(text, /\n前回との比較: 変更 1 \/ 新規 1 \/ 削除 2 \/ 同じ 5\n/);
  assert.match(text, /=== HUNKS ===\n#.*\n# 見出しの \[前回から変更\]/);
  assert.match(text, /\n--- \(app\/multi\.rb, 2\) \[modified\] \[前回から変更\]\n@@ -2,7/);
  assert.match(text, /\n--- \(app\/new\.rb, 0\) \[added\] \[前回なし\]\n/);
  assert.match(text, /\n--- \(app\/multi\.rb, 47\) \[modified\]\n/);
  assert.match(text, /\n--- \(Gemfile\.lock, 1\) \[preplaced\]\n/);
  assert.match(text, /=== REMOVED SINCE PREVIOUS ===\n#.*\n--- \(Gemfile\.lock, 9\)\n--- \(app\/gone\.rb, 3\)\n\n=== HUNKS ===/);
  assert.equal(text.match(/^--- .*\[前回/gm).length, 2);
  assert.equal(text.match(/=== HUNKS ===/g).length, 1, '形の違うキーは載せない');

  // digests がない・形が違うときは比べない（推測しない）
  assert.equal(classifyHunks(prep, undefined), null);
  assert.equal(classifyHunks(prep, null), null);
  assert.equal(readStoryData(dataLine({ chapters: [], hunk_digests: ['x'] })).digests, null);
  assert.equal(readStoryData(dataLine({ chapters: [] })).digests, null);
  assert.deepEqual(readStoryData(dataLine({ chapters: [], hunk_digests: { '(a, 1)': 1 } })).digests, {});
  assert.deepEqual(readStoryData(dataLine(['x'])), { story: ['x'], digests: null });
  assert.deepEqual(readStoryData('本文のみ'), { story: null, digests: null });
  // 全部同じなら印も削除の節も出ない
  const same = classifyHunks(prep, hunkDigests(prep.hunks));
  assert.deepEqual(same.counts, { changed: 0, new: 0, removed: 0, unchanged: 7 });
  const sameText = buildPrepText(prep, same);
  assert.ok(!/^--- .*\[前回/m.test(sameText));
  assert.ok(!sameText.includes('=== REMOVED SINCE PREVIOUS ==='));
  assert.match(sameText, /\n# 見出しの \[前回から変更\]/);
});

test('リンクにならないパスは unlinked_paths の警告にし、失敗にはしない', () => {
  const story = validStory();
  story.prologue.impact = ['app/multi.rb と app/missing.rb と lib/exists.rb'];
  story.chapters[0].title = 'app/title_only.rb';
  story.chapters[0].summary = 'app/missing.rb を参照';
  const res = validateStory(story, prepFrom('basic.diff'), { tree: { paths: ['lib/exists.rb'] } });
  assert.equal(res.ok, true);
  const w = res.warnings.find((x) => x.code === 'unlinked_paths');
  assert.deepEqual(w.paths, [{ path: 'app/missing.rb', locations: ['prologue.impact[0]', 'chapters(id=ch1).summary'] }]);
  assert.ok(!validateStory(validStory(), prepFrom('basic.diff')).warnings.some((x) => x.code === 'unlinked_paths'));
});

test('図: 正規化し、省略・null・空文字列は null にする', () => {
  const story = validStory();
  story.prologue.diagram = {
    direction: ' TB ',
    nodes: [{ id: ' a ', label: ' 入力 ' }, { id: 'b', label: 'out' }],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a', label: null }],
  };
  story.chapters[0].diagram = '';
  delete story.chapters[1].diagram;
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.story.prologue.diagram, {
    direction: 'TB',
    nodes: [{ id: 'a', label: '入力' }, { id: 'b', label: 'out' }],
    edges: [{ from: 'a', to: 'b', label: '' }, { from: 'b', to: 'a', label: '' }],
  });
  assert.equal(res.story.chapters[0].diagram, null);
  assert.equal(res.story.chapters[1].diagram, null);

  const s2 = validStory();
  s2.prologue.diagram = null;
  assert.equal(validateStory(s2, prepFrom('basic.diff')).story.prologue.diagram, null);
});

test('invalid_diagram: 形の誤りを path 付きでまとめて報告する', () => {
  const story = validStory();
  story.prologue.diagram = {
    direction: 'TD',
    nodes: [
      { id: 'a', label: 'x' },
      { id: 'a', label: 'dup' },
      { id: 'b c', label: 'y' },
      { id: 'd', label: '' },
      { id: 'e', label: 'あ'.repeat(41) },
    ],
    edges: [{ from: 'a', to: 'zzz', label: '' }, { from: 'a', to: 'e', label: 'x'.repeat(21) }, 'a-->e'],
  };
  story.chapters[1].diagram = 'flowchart LR\n  A --> B';
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, false);
  const paths = res.errors.filter((e) => e.code === 'invalid_diagram').map((e) => e.path);
  assert.deepEqual(paths, [
    'prologue.diagram.direction',
    'prologue.diagram.nodes[1].id',
    'prologue.diagram.nodes[2].id',
    'prologue.diagram.nodes[3].label',
    'prologue.diagram.nodes[4].label',
    'prologue.diagram.edges[0].to',
    'prologue.diagram.edges[1].label',
    'prologue.diagram.edges[2]',
    'chapters[1](id=ch2).diagram',
  ]);
});

test('invalid_diagram: ノードは 1〜12 個、境界値の長さは通る', () => {
  const make = (n) => ({ direction: 'LR', nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: `ノード${i}` })), edges: [] });
  for (const [n, ok] of [[0, false], [1, true], [12, true], [13, false]]) {
    const story = validStory();
    story.prologue.diagram = make(n);
    const res = validateStory(story, prepFrom('basic.diff'));
    assert.equal(res.ok, ok, `${n} 個: ${JSON.stringify(res.errors)}`);
    if (!ok) assert.deepEqual(res.errors.map((e) => e.path), ['prologue.diagram.nodes']);
  }
  const story = validStory();
  story.prologue.diagram = {
    direction: 'LR',
    nodes: [{ id: 'A-1_b', label: 'あ'.repeat(40) }, { id: 'z', label: 'z' }],
    edges: [{ from: 'A-1_b', to: 'z', label: 'い'.repeat(20) }],
  };
  assert.equal(validateStory(story, prepFrom('basic.diff')).ok, true);
  story.prologue.diagram.nodes = 'a';
  story.prologue.diagram.edges = [];
  assert.deepEqual(codes(validateStory(story, prepFrom('basic.diff'))), ['invalid_diagram']);
});

test('図のラベル中のパスは unlinked_paths の対象にしない', () => {
  const story = validStory();
  story.prologue.diagram = { direction: 'LR', nodes: [{ id: 'a', label: 'app/missing.rb' }], edges: [] };
  const res = validateStory(story, prepFrom('basic.diff'));
  assert.equal(res.ok, true);
  assert.ok(!res.warnings.some((w) => w.code === 'unlinked_paths'));
});
