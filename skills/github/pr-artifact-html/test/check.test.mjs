import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HARD_LIMIT, SOFT_LIMIT, checkHtml } from '../scripts/lib/check.mjs';

const codes = (list) => list.map((x) => x.code);
const errorsOf = (html) => codes(checkHtml(html).errors);
const warningsOf = (html) => codes(checkHtml(html).warnings);

// build が作る形の bundle
function bundle(js) {
  return `<script type="text/plain" data-pa-bundle data-pa-name="a.js">\n${Buffer.from(js).toString('base64')}\n</script>`;
}

test('問題のない HTML は ok', () => {
  const res = checkHtml('<style>p{color:red}</style><p>x</p>');
  assert.deepEqual(res, { ok: true, bytes: 35, errors: [], warnings: [], notes: [] });
});

test('実行される <script> は error、非実行 type は許可', () => {
  for (const s of ['<script>x()</script>', '<script type="module">x()</script>', '<script type="text/javascript">x()</script>', '<SCRIPT TYPE="application/javascript">x()</SCRIPT>']) {
    assert.deepEqual(errorsOf(s), ['executable_script'], s);
  }
  assert.deepEqual(errorsOf('<script type="application/json">{"a":"<a target=_blank href=//x.test>"}</script>'), []);
  assert.deepEqual(errorsOf('<script type="text/plain">fetch(1)</script>'), []);
});

test('error に行番号が付く', () => {
  assert.equal(checkHtml('<p>\n</p>\n<script>x</script>').errors[0].line, 3);
});

test('script の src: 外部と blob: / data: は error', () => {
  assert.deepEqual(errorsOf('<script src="https://cdn.test/x.js"></script>'), ['external_resource', 'executable_script']);
  assert.deepEqual(errorsOf('<script type="text/plain" src="blob:abc"></script>'), ['blocked_script_src']);
  assert.deepEqual(errorsOf('<script type="text/plain" src="data:text/javascript,1"></script>'), ['blocked_script_src']);
});

test('コメント中のタグは無視する', () => {
  assert.deepEqual(checkHtml('<!-- <script>x</script> <a target="_blank"> -->').errors, []);
});

test('<pre> / <code> の中のエスケープ済みテキストは誤検知しない', () => {
  const html = '<pre><code>&lt;script src="https://x.test/a.js"&gt;&lt;/script&gt; fetch(url) url(https://x.test/a.png) @import "x.css"</code></pre>';
  const res = checkHtml(html);
  assert.deepEqual([res.errors, res.warnings], [[], []]);
});

test('外部リソース（src / srcset / poster / link / CSS url）は error', () => {
  assert.deepEqual(errorsOf('<img src="https://x.test/a.png">'), ['external_resource']);
  assert.deepEqual(errorsOf('<img src="//x.test/a.png">'), ['external_resource']);
  assert.deepEqual(errorsOf('<img srcset="data:image/png;base64,AA== 1x, https://x.test/a.png 2x">'), ['external_resource']);
  assert.deepEqual(errorsOf('<video poster="http://x.test/a.png"></video>'), ['external_resource']);
  assert.deepEqual(errorsOf('<link rel="stylesheet" href="https://x.test/a.css">'), ['external_resource']);
  assert.deepEqual(errorsOf('<link rel="preload" href="https://x.test/a.woff2">'), ['external_resource']);
  assert.deepEqual(errorsOf('<link rel="icon" href="https://x.test/favicon.ico">'), ['external_resource']);
  assert.deepEqual(errorsOf('<link rel="stylesheet" href="local.css">'), ['external_resource']);
  assert.deepEqual(errorsOf('<style>body{background:url("https://x.test/a.png")}</style>'), ['external_resource']);
  assert.deepEqual(errorsOf('<div style="background:url(//x.test/a.png)"></div>'), ['external_resource']);
});

test('data URI の画像は許可', () => {
  assert.deepEqual(errorsOf('<img src="data:image/png;base64,AA=="><style>a{background:url(data:image/png;base64,AA==)}</style>'), []);
});

test('data URI の srcset はカンマを含んでも warning にしない', () => {
  assert.deepEqual(warningsOf('<img srcset="data:image/png;base64,AA== 1x, data:image/png;base64,BB== 2x">'), []);
  assert.deepEqual(warningsOf('<img srcset="data:image/png;base64,AA== 1x,a.png 2x">'), ['local_resource']);
});

test('文字参照を含む style 属性・srcset もデコードして判定する', () => {
  assert.deepEqual(errorsOf('<div style="background:url(&quot;https://x.test/a.png&quot;)"></div>'), ['external_resource']);
  assert.deepEqual(warningsOf('<div style="background:url(&#39;a.png&#39;)"></div>'), ['local_resource']);
  assert.deepEqual(errorsOf('<img srcset="a.png?x=1&amp;y=2 1x, https://x.test/b.png 2x">'), ['external_resource']);
});

test('ローカル参照は warning', () => {
  assert.deepEqual(warningsOf('<img src="a.png">'), ['local_resource']);
  assert.deepEqual(warningsOf('<style>a{background:url(a.png)}</style>'), ['local_resource']);
});

test('@import は error', () => {
  assert.deepEqual(errorsOf('<style>@import url("x.css");</style>'), ['css_import']);
});

test('iframe src は error', () => {
  assert.deepEqual(errorsOf('<iframe src="https://x.test/"></iframe>'), ['iframe_src']);
  assert.deepEqual(errorsOf('<iframe srcdoc="<p>x</p>"></iframe>'), []);
});

test('target 属性の付いた a / form / base は error、外部への素の <a href> は許可', () => {
  assert.deepEqual(errorsOf('<a href="https://x.test/" target="_blank">x</a>'), ['link_target']);
  assert.deepEqual(errorsOf('<form action="x" target="_top"></form>'), ['link_target']);
  assert.deepEqual(errorsOf('<base target="_parent">'), ['link_target']);
  assert.deepEqual(errorsOf('<a href="https://x.test/">x</a><a href="#sec">y</a>'), []);
  assert.deepEqual(errorsOf('<a href="#" data-target="x">x</a>'), []);
});

test('サイズの上限は error、目安超えは warning', () => {
  assert.deepEqual(errorsOf('a'.repeat(HARD_LIMIT + 1)), ['too_large']);
  assert.deepEqual(warningsOf('a'.repeat(SOFT_LIMIT + 1)), ['large']);
  assert.deepEqual(warningsOf('a'.repeat(SOFT_LIMIT)), []);
});

test('イベント属性の JS: ネットワーク・ストレージ API は warning', () => {
  assert.deepEqual(warningsOf('<button onclick="fetch(\'/x\')">x</button>'), ['network_api']);
  assert.deepEqual(warningsOf('<button onclick="localStorage.setItem(1,2)">x</button>'), ['storage_api']);
  assert.deepEqual(warningsOf('<button onclick="prefetch(1)">x</button>'), []);
});

test('bundle をデコードした中身も検査する', () => {
  const cases = {
    'fetch("/x")': ['network_api'],
    'new XMLHttpRequest()': ['network_api'],
    'new WebSocket(u)': ['network_api'],
    'new EventSource(u)': ['network_api'],
    'sessionStorage.x': ['storage_api'],
    'document.cookie': ['storage_api'],
    'indexedDB.open(1)': ['storage_api'],
    'render(); const s = "日本語";': [],
  };
  for (const [js, want] of Object.entries(cases)) assert.deepEqual(warningsOf(bundle(js)), want, js);
});

test('壊れた bundle は error', () => {
  assert.deepEqual(errorsOf('<script type="text/plain" data-pa-bundle>%%%</script>'), ['invalid_bundle']);
});

test('DOMContentLoaded / load 待ちは readyState の分岐がなければ warning', () => {
  assert.deepEqual(warningsOf(bundle("document.addEventListener('DOMContentLoaded', run)")), ['waits_for_load']);
  assert.deepEqual(warningsOf(bundle('window.onload = run')), ['waits_for_load']);
  assert.deepEqual(warningsOf(bundle("addEventListener('load', run)")), ['waits_for_load']);
  assert.deepEqual(warningsOf(bundle("window.addEventListener(\"load\", run)")), ['waits_for_load']);
  assert.deepEqual(
    warningsOf(bundle("if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();")),
    [],
  );
  // 画像の load 待ちは対象外
  assert.deepEqual(warningsOf(bundle("img.addEventListener('load', f); img.onload = f;")), []);
});

test('title / meta viewport / link は notes に出す', () => {
  const res = checkHtml('<head><title>x</title><meta name="viewport" content="width=device-width"><link rel="canonical" href="x"></head>');
  assert.deepEqual(res.errors, []);
  assert.deepEqual(codes(res.notes), ['ignored_head', 'ignored_head', 'ignored_head']);
  assert.equal(res.ok, true);
});

test('invalid_json: 生の </script> を含む JSON は error（行番号つき）', () => {
  const res = checkHtml('<p>x</p>\n<script type="application/json" id="data">[{"name":"二行目 </script>"}]</script>');
  assert.deepEqual(codes(res.errors), ['invalid_json']);
  assert.equal(res.errors[0].line, 2);
  assert.match(res.errors[0].message, /u003c/);
  assert.match(res.errors[0].message, /<!--/);
});

test('invalid_json: 壊れた JSON、空、+json の type も error', () => {
  assert.deepEqual(errorsOf('<script type="application/json">{a:1}</script>'), ['invalid_json']);
  assert.deepEqual(errorsOf('<script type="application/json">  \n</script>'), ['invalid_json']);
  assert.deepEqual(errorsOf('<script type="application/ld+json">{"a":</script>'), ['invalid_json']);
});

test('invalid_json: エスケープ済みの </script> や正常な JSON は ok', () => {
  assert.deepEqual(errorsOf('<script type="application/json">[{"name":"二行目 \\u003c/script>"}]</script>'), []);
  assert.deepEqual(errorsOf('<script type="application/json" id="d">{"a":[1,2,"x"]}</script>'), []);
  assert.deepEqual(errorsOf('<script type="application/ld+json">{"@type":"Thing"}</script>'), []);
  // JSON 以外の非実行 type は検査しない
  assert.deepEqual(errorsOf('<script type="text/plain">not json</script>'), []);
});

test('属性値の中の <!-- や <script はコメント・raw text の開始とみなさない', () => {
  assert.deepEqual(errorsOf('<a title="<!--" href="#">x</a><script>alert(1)</script>'), ['executable_script']);
  assert.deepEqual(errorsOf('<img alt="<script>" src="data:,"><img src="https://example.com/a.png">'), ['external_resource']);
  assert.deepEqual(errorsOf('<a title="<!--" href="#">x</a><a href="#" target="_blank">y</a>'), ['link_target']);
});

test('属性値に > を含んでも後続のタグを走査できる', () => {
  assert.deepEqual(errorsOf('<div data-x="a>b"><img src="https://example.com/a.png"></div>'), ['external_resource']);
  assert.deepEqual(errorsOf('<script data-x="a>b">alert(1)</script>'), ['executable_script']);
});
