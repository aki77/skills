import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blobUrl, hunkDigest, hunkIdString, pathAnchor } from '../scripts/lib/diff.mjs';
import {
  DEFAULT_LIMITS,
  dataLine,
  extractStoryData,
  measure,
  parseMarker,
  proseHtml,
  renderHtml,
  RenderSizeError,
} from '../scripts/lib/render.mjs';
import { escapeHtml } from '../scripts/lib/escape.mjs';
import { findPaths, linkPathsHtml } from '../scripts/lib/paths.mjs';
import { validateStory } from '../scripts/lib/story.mjs';
import { prepFrom, validStory } from './helpers.mjs';

function setup(mutate = () => {}, prepExtra = {}) {
  const prep = prepFrom('basic.diff', prepExtra);
  const story = validStory();
  mutate(story);
  const res = validateStory(story, prep);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  return { prep, story: res.story };
}

// 図は検証の後に差し込み、story.mjs の図の検証に依存しないようにする
function withoutDiagrams(story) {
  story.prologue.diagram = null;
  for (const c of story.chapters) c.diagram = null;
  return story;
}

test('マーカー行で始まり、隠しデータ行で終わる自己完結の HTML', () => {
  const { prep, story } = setup();
  const { html, stats } = renderHtml(prep, story);
  assert.ok(html.startsWith(`<!-- pr-story:v1 head=${prep.head} fingerprint=${prep.fingerprint} -->\n<!DOCTYPE html>\n`));
  assert.deepEqual(parseMarker(html), { head: prep.head, fingerprint: prep.fingerprint });
  // 隠しデータは story に hunk_digests（全 hunk の ID → 中身のハッシュ）を足したもの
  const data = extractStoryData(html);
  const { hunk_digests: digests, ...rest } = data;
  assert.deepEqual(rest, story);
  assert.deepEqual(digests, Object.fromEntries(prep.hunks.map((h) => [hunkIdString(h.file_path, h.old_start), hunkDigest(h)])));
  assert.equal(Object.keys(digests).length, prep.hunks.length);
  assert.ok('(Gemfile.lock, 1)' in digests, 'ロックファイルの hunk も含める');
  assert.ok(html.endsWith(`</html>\n${dataLine({ ...story, hunk_digests: digests })}\n`));
  assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  assert.ok(html.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(!/<script|<link|<img|src=|@import|url\(http/i.test(html), 'JS と外部リソースを使わない');
  assert.equal(stats.data, 'full');
  assert.deepEqual(stats.reductions, []);
});

test('構成順、目次のページ内アンカー、最初の章だけ開く', () => {
  const { prep, story } = setup();
  const html = renderHtml(prep, withoutDiagrams(story)).html;
  const order = [
    '対象コミット',
    '<h1>サンプルの変更</h1>',
    '<p>複数のファイルを変更する。</p>',
    '<h2>なぜ</h2>',
    '<h2>主な変更</h2>',
    '<h2>注意して見る点</h2>',
    '<h2>章の目次</h2>',
    '<summary>影響範囲</summary>',
    '<summary>用語集</summary>',
    '<details id="ch1" class="chapter" open>\n<summary><span class="num">第1章</span>本体の変更 <span class="count">（3 hunk）</span></summary>',
    '<details id="ch2" class="chapter">\n<summary><span class="num">第2章</span>ライブラリ',
    '<details id="support" class="support">\n<summary>補助的な変更 <span class="count">（2 hunk、ファイル 3 件）</span></summary>',
    '<!-- pr-story-data:',
  ];
  let pos = -1;
  for (const s of order) {
    const i = html.lastIndexOf(s);
    assert.ok(i > pos, `順序が違う: ${s}`);
    pos = i;
  }
  assert.equal((html.match(/<details[^>]* open>/g) ?? []).length, 1);
  assert.ok(html.includes('<li><a href="#ch1">本体の変更</a> <span class="count">（3 hunk）</span></li>'));
  assert.ok(html.includes('<a href="#support">補助的な変更</a>'));
  assert.ok(!/href="#[^"]*" target=/.test(html), 'ページ内アンカーには target を付けない');
  assert.ok(html.includes(`<a href="https://github.com/octo/demo/pull/7/files#${pathAnchor('lib/pure_new.rb')}"><code>lib/pure_new.rb</code></a> リネームのみ`));
  assert.ok(html.includes('<dt>課題</dt><dd>課題</dd>'));
});

test('外部リンクには target を付けない（描画枠では素のリンクだけが移れる）', () => {
  const { prep, story } = setup((s) => {
    s.prologue.impact = ['app/multi.rb'];
  });
  const html = renderHtml(prep, story).html;
  const anchors = html.match(/<a [^>]*>/g);
  const external = anchors.filter((a) => a.includes('href="https://'));
  assert.ok(external.length > 5);
  for (const a of external) assert.ok(!a.includes('target='), a);
  assert.ok(html.includes(`<a href="https://github.com/octo/demo/pull/7/commits/${prep.head}"><code>aaaaaaa</code></a>`));
});

test('diff は旧・新の行番号付きの表で、追加・削除・文脈を色分けする', () => {
  const { prep, story } = setup();
  const html = renderHtml(prep, story).html;
  assert.ok(html.includes('<tr class="hh"><td class="ln"></td><td class="ln"></td><td class="code">@@ -47,7 +47,7 @@ line 46</td></tr>'));
  assert.ok(html.includes('<tr class="ctx"><td class="ln" data-n="47"></td><td class="ln" data-n="47"></td><td class="code"> line 47</td></tr>'));
  assert.ok(html.includes('<tr class="del"><td class="ln" data-n="50"></td><td class="ln"></td><td class="code">-line 50</td></tr>'));
  assert.ok(html.includes('<tr class="add"><td class="ln"></td><td class="ln" data-n="50"></td><td class="code">+line fifty</td></tr>'));
  assert.ok(html.includes('<tr class="ctx"><td class="ln" data-n="51"></td><td class="ln" data-n="51"></td><td class="code"> line 51</td></tr>'));
  // 新規ファイル（-0,0）は新側だけ 1 から数える
  assert.ok(html.includes('<tr class="add"><td class="ln"></td><td class="ln" data-n="1"></td><td class="code">+brand new</td></tr>'));
  // "\ No newline at end of file" は行番号を進めない
  assert.ok(html.includes('<tr class="ctx"><td class="ln" data-n="4"></td><td class="ln" data-n="5"></td><td class="code"> end</td></tr>'));
  assert.ok(html.includes('<tr class="meta"><td class="ln"></td><td class="ln"></td><td class="code">\\ No newline at end of file</td></tr>'));
});

test('hunk リンクは R<new_start>、削除のみは L<old_start>', () => {
  const { prep, story } = setup();
  const html = renderHtml(prep, story).html;
  assert.ok(html.includes(`/pull/7/files#${pathAnchor('app/multi.rb')}R47"><code>app/multi.rb</code> <span class="hunk-line">47 行目</span></a>`));
  assert.ok(html.includes(`/pull/7/files#${pathAnchor('lib/old.rb')}L1"><code>lib/old.rb</code> <span class="hunk-line">旧 1 行目</span></a>`));
});

test('信頼できない文字列はすべてエスケープする（散文・見出し・用語・パス・diff）', () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  const { prep, story } = setup((s) => {
    s.prologue.title = '<script>alert(1)</script>';
    s.prologue.overview = '"><img src=x onerror=alert(1)> と <!-- 隠す --> と @octocat';
    s.prologue.glossary = [{ term: `<b>"t"</b>`, description: `it's <i>x</i>` }];
    s.chapters[0].title = '<b>@team</b>';
  });
  const html = renderHtml(prep, story).html;
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<b>'));
  assert.ok(!html.includes('<!-- 隠す'));
  assert.ok(html.includes('<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1>'));
  assert.ok(html.includes('<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>'));
  assert.ok(html.includes('<p>&quot;&gt;&lt;img src=x onerror=alert(1)&gt; と &lt;!-- 隠す --&gt; と @octocat</p>'));
  assert.ok(html.includes('<dt>&lt;b&gt;&quot;t&quot;&lt;/b&gt;</dt>\n<dd>it&#39;s &lt;i&gt;x&lt;/i&gt;</dd>'));
  assert.ok(html.includes('<span class="num">第1章</span>&lt;b&gt;@team&lt;/b&gt;'));
  // diff 本文中のコメント記号やマーカーもエスケープされ、隠しデータとして拾われない
  assert.ok(html.includes('<td class="code">+&lt;!-- pr-story-data:H4sIAAAA --&gt;</td>'));
  assert.equal(html.match(/<!--/g).length, 2, 'HTML コメントはマーカーと隠しデータの 2 つだけ');
});

test('散文は段落と改行、コードフェンスは <pre>、インラインコードは <code> にする', () => {
  const html = proseHtml('1 行目\n2 行目 `x < y`\n\n次の段落\n```\n<b>app/x.rb</b>\n```\n最後', () => 'U');
  assert.equal(
    html,
    [
      '<p>1 行目<br>\n2 行目 <code>x &lt; y</code></p>',
      '<p>次の段落</p>',
      '<pre class="code"><code>&lt;b&gt;app/x.rb&lt;/b&gt;</code></pre>',
      '<p>最後</p>',
    ].join('\n'),
  );
  assert.equal(proseHtml('**太字** と [リンク](https://e.test/)', null), '<p>**太字** と [リンク](https://e.test/)</p>', '他の Markdown は文字のまま');
});

test('60 行を超える hunk は先頭 60 行だけ埋め込む', () => {
  const body = Array.from({ length: 70 }, (_, i) => `+l${i}`).join('\n') + '\n';
  const prep = prepFrom('basic.diff');
  const h = prep.hunks.find((x) => x.file_path === 'app/new.rb');
  h.body = body;
  const res = validateStory(validStory(), prep);
  const html = renderHtml(prep, res.story).html;
  assert.ok(html.includes('<td class="ln" data-n="60"></td><td class="code">+l59</td>'));
  assert.ok(!html.includes('+l60'));
  assert.ok(html.includes('（残り 10 行はリンク先で確認）'));
});

test('既定の隠しデータの上限は大きい PR の完全形と hunk_digests が収まる', () => {
  assert.equal(DEFAULT_LIMITS.data, 100_000);
  assert.ok(DEFAULT_LIMITS.data < DEFAULT_LIMITS.total);
});

test('隠しデータは末尾行からだけ抽出する', () => {
  const story = { chapters: [{ id: 'a', title: 't', hunk_refs: [] }] };
  const body = `x\n${dataLine(story)}\n\n`;
  assert.deepEqual(extractStoryData(body), story);
  assert.deepEqual(extractStoryData(body.replace(/\n/g, '\r\n')), story);
  assert.equal(extractStoryData(`${dataLine(story)}\n本文が後に続く`), null);
  assert.equal(extractStoryData('<!-- pr-story-data:!!!! -->'), null);
});

test('隠しデータを外したとき、diff 本文中のデータ文字列を拾わない', () => {
  const { prep, story } = setup();
  assert.ok(renderHtml(prep, story).html.includes('+&lt;!-- pr-story-data:H4sIAAAA --&gt;'));
  // 全部の hunk をリンクのみにし、隠しデータも外した大きさをちょうど上限にする
  let floor;
  assert.throws(() => renderHtml(prep, story, { total: 100 }), (e) => (floor = e.stats.bytes) > 0);
  const { html, stats } = renderHtml(prep, story, { total: floor });
  assert.equal(stats.data, 'omitted');
  assert.equal(extractStoryData(html), null);
  assert.ok(html.endsWith('</html>\n'));
});

test('サイズ超過時は段階的に縮小する', () => {
  const { prep, story } = setup();
  const base = renderHtml(prep, story);

  // 1. 隠しデータが上限を超えたら章の id・title・hunk_refs だけにする
  const small = renderHtml(prep, story, { data: 10 });
  assert.equal(small.stats.data, 'minimal');
  assert.deepEqual(Object.keys(extractStoryData(small.html)), ['chapters', 'hunk_digests']);
  assert.deepEqual(extractStoryData(small.html).hunk_digests, extractStoryData(base.html).hunk_digests);
  assert.deepEqual(Object.keys(extractStoryData(small.html).chapters[0]), ['id', 'title', 'hunk_refs']);

  // 2. 大きい hunk から順にリンクのみへ落とす
  const linked = renderHtml(prep, story, { total: base.stats.bytes - 50 });
  assert.deepEqual(linked.stats.reductions, ['link_only']);
  assert.equal(linked.stats.link_only_hunks, 1);
  assert.ok(linked.stats.bytes <= base.stats.bytes - 50);
  assert.ok(linked.html.includes('（diff の埋め込みは省略。リンク先で確認）'));

  // 3. それでも超えたら隠しデータを外す。まだ超えるならエラー
  assert.throws(
    () => renderHtml(prep, story, { total: 100 }),
    (e) => e instanceof RenderSizeError && e.stats.data === 'omitted' && e.stats.link_only_hunks === 6,
  );
});

test('stats はバイト数で測る', () => {
  const { prep, story } = setup();
  const { html, stats } = renderHtml(prep, story);
  assert.equal(stats.bytes, Buffer.byteLength(html));
  assert.equal(measure('あ'), 3);
  assert.equal(stats.limit, DEFAULT_LIMITS.total);
});

test('図があれば <figure class="diagram"> にインライン SVG を置き、なければ何も出さない', () => {
  const { prep, story } = setup();
  withoutDiagrams(story);
  assert.ok(!renderHtml(prep, story).html.includes('<figure'));
  story.prologue.diagram = { direction: 'LR', nodes: [{ id: 'a', label: '<入力>' }, { id: 'b', label: '出力' }], edges: [{ from: 'a', to: 'b', label: '' }] };
  story.chapters[1].diagram = { direction: 'TB', nodes: [{ id: 'x', label: 'X' }], edges: [] };
  const html = renderHtml(prep, story).html;
  assert.equal((html.match(/<figure class="diagram"><svg /g) ?? []).length, 2);
  assert.ok(!html.includes('<入力>'));
  assert.ok(html.indexOf('<figure') < html.indexOf('id="ch1"'), '全体の図は章より前');
  assert.ok(html.lastIndexOf('<figure') > html.indexOf('id="ch2"'), '章の図は章の中');
});

const TREE = ['app/multi.rb', 'app/components/x.rb', 'app/x.rb', 'docs/設計.md'];
const fileLink = (path) => `https://github.com/octo/demo/pull/7/files#${pathAnchor(path)}`;
const blobLink = (path) => `https://github.com/octo/demo/blob/${'a'.repeat(40)}/${path}`;
const a = (url, label) => `<a href="${url}">${label}</a>`;

test('散文のパスは PR 内なら Files タブ、PR 外でツリーにあれば blob URL へリンクし、どちらにもなければそのまま', () => {
  const { prep, story } = setup((s) => {
    s.prologue.impact = ['app/multi.rb を呼ぶ app/components/x.rb と app/missing.rb'];
    s.prologue.risks = ['`app/x.rb` の `pre_reservation_acceptable?` と `docs/設計.md`'];
    s.chapters[0].summary = 'app/new.rbを変える。';
  });
  const html = renderHtml(prep, story, {}, { tree: { paths: TREE } }).html;
  assert.ok(html.includes(`<li>${a(fileLink('app/multi.rb'), 'app/multi.rb')} を呼ぶ ${a(blobLink('app/components/x.rb'), 'app/components/x.rb')} と app/missing.rb</li>`));
  assert.ok(
    html.includes(
      `<li>${a(blobLink('app/x.rb'), '<code>app/x.rb</code>')} の <code>pre_reservation_acceptable?</code> と ${a(blobLink('docs/%E8%A8%AD%E8%A8%88.md'), '<code>docs/設計.md</code>')}</li>`,
    ),
  );
  assert.ok(html.includes(`<p>${a(fileLink('app/new.rb'), 'app/new.rb')}を変える。</p>`), '日本語に続くパスと文末の句点');
});

test('ツリーがなければ PR 外のパスはリンクにしない', () => {
  const { prep, story } = setup((s) => {
    s.prologue.impact = ['app/components/x.rb'];
  });
  const html = renderHtml(prep, story).html;
  assert.ok(html.includes('<li>app/components/x.rb</li>'));
});

test('URL、パスでないコード、コードフェンス内、見出し類のパスは変えない', () => {
  const urlFor = (p) => `U(${p})`;
  const link = (p, label = p) => `<a href="U(${p})">${label}</a>`;
  assert.equal(
    linkPathsHtml('https://example.com/app/x.rb と `user.save` と `a b/c.rb` と lib/a.rb:10 と @scope/pkg/index.js', urlFor),
    `https://example.com/app/x.rb と <code>user.save</code> と <code>a b/c.rb</code> と ${link('lib/a.rb')}:10 と @scope/pkg/index.js`,
  );
  assert.equal(linkPathsHtml('Gemfile と user.rb と /etc/hosts.conf と v1.2/3.4', urlFor), 'Gemfile と user.rb と /etc/hosts.conf と v1.2/3.4');
  assert.equal(linkPathsHtml('<https://e.test/a/b.rb> と "app/x.rb"', urlFor), `&lt;https://e.test/a/b.rb&gt; と &quot;${link('app/x.rb')}&quot;`);
  assert.equal(linkPathsHtml('a & b/c.rb', urlFor), `a &amp; ${link('b/c.rb')}`);
  assert.equal(linkPathsHtml('app/x.rb', null), 'app/x.rb', 'urlFor がなければリンクにしない');

  const { prep, story } = setup((s) => {
    s.prologue.title = 'app/multi.rb の変更';
    s.chapters[0].title = 'app/multi.rb の整理';
    s.prologue.glossary = [{ term: 'app/multi.rb', description: '本体は app/multi.rb' }];
  });
  const html = renderHtml(prep, story, {}, { tree: { paths: TREE } }).html;
  assert.ok(html.includes('<h1>app/multi.rb の変更</h1>'));
  assert.ok(html.includes('<span class="num">第1章</span>app/multi.rb の整理 '));
  assert.ok(html.includes(`<dt>app/multi.rb</dt>\n<dd>本体は ${a(fileLink('app/multi.rb'), 'app/multi.rb')}</dd>`));
});

test('リンク化されるパスは findPaths の結果と一致する（エスケープの影響を受けない）', () => {
  const lines = [
    'a & b/c.rb と "app/x.rb" と \'lib/y.rb\'',
    '<https://e.test/a/b.rb> と <app/z.rb>',
    '`app/code.rb` と `not a/path.rb` と `x` と [app/md.rb](app/link.rb)',
    '@scope/pkg/x.js と foo@bar/baz.rb と app/end.rb。',
    '&amp;/x.rb と a&lt;b/c.rb',
  ];
  for (const line of lines) {
    const linked = [];
    linkPathsHtml(line, (p) => {
      linked.push(p);
      return 'U';
    });
    assert.deepEqual([...new Set(linked)], findPaths(line), line);
  }
});

test('findPaths はリンク化の対象になるパスだけを重複なく返す', () => {
  assert.deepEqual(findPaths('app/a.rb と `app/b.rb` と app/a.rb と https://x.test/c/d.rb\n```\napp/e.rb\n```'), ['app/a.rb', 'app/b.rb']);
});

test('blobUrl はパスをセグメント単位でエンコードする', () => {
  assert.equal(blobUrl('https://github.com/octo/demo/pull/7', 'abc', 'docs/日本語 #1.md'), 'https://github.com/octo/demo/blob/abc/docs/%E6%97%A5%E6%9C%AC%E8%AA%9E%20%231.md');
});
