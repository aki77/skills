import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BuildError, LOADER_JS, build, inlineAssets } from '../scripts/lib/build.mjs';
import { scan } from '../scripts/lib/html.mjs';
import { PNG_1PX, runLoader, workdir } from './helpers.mjs';

const PAGE = '<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><h1>t</h1></body></html>\n';

test('ローダーの属性値に " & < > を含まない', () => {
  assert.doesNotMatch(LOADER_JS, /["&<>]/);
});

test('JS を base64 で埋め込み、ローダーが UTF-8 のまま指定順に実行する', () => {
  const dir = workdir({
    'in.html': PAGE,
    'a.js': "log('一つ目 ✓ </script> <!--');\n",
    'b.js': "log('二つ目');\n",
  });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js'), join(dir, 'b.js')], outPath: join(dir, 'out.html') });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.deepEqual(res.bundles.map((b) => b.file), [join(dir, 'a.js'), join(dir, 'b.js')]);
  const html = readFileSync(res.out, 'utf8');
  // 生の JS は出力に現れない
  assert.doesNotMatch(html, /一つ目/);
  // </body> の直前に入る
  assert.ok(html.indexOf('data-pa-loader') < html.indexOf('</body>'));
  assert.ok(html.indexOf('data-pa-bundle') > html.indexOf('<h1>'));
  const run = runLoader(html);
  assert.equal(run.loaders, 1);
  assert.deepEqual(run.log, ['一つ目 ✓ </script> <!--', '二つ目']);
  // 実行時エラーは画面の先頭に出す
  run.listeners.error({ message: 'boom' });
  assert.deepEqual(run.shown, ['[pr-artifact-html] boom']);
});

test('ローダーは 2 回呼ばれても 1 回しか実行しない', () => {
  const dir = workdir({ 'in.html': PAGE, 'a.js': "log('x');" });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  assert.deepEqual(runLoader(readFileSync(res.out, 'utf8')).log, ['x']);
});

// vm は構文エラーを同期で投げるので try/catch に入る。ブラウザでは差し込んだ script の構文エラーは window の error に行く
test('一つの bundle が壊れても残りは実行する', () => {
  const dir = workdir({ 'in.html': PAGE, 'a.js': 'log(', 'b.js': "log('b');" });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js'), join(dir, 'b.js')], outPath: join(dir, 'out.html') });
  const run = runLoader(readFileSync(res.out, 'utf8'));
  assert.ok(run.log.includes('b'));
  assert.equal(run.log[0][0], 'console.error');
});

test('</body> がなければ末尾に足す', () => {
  const dir = workdir({ 'in.html': '<p>x</p>', 'a.js': "log('x');" });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  const html = readFileSync(res.out, 'utf8');
  assert.ok(html.startsWith('<p>x</p>\n<script'));
  assert.deepEqual(runLoader(html).log, ['x']);
});

test('JS がなければローダーを入れない', () => {
  const dir = workdir({ 'in.html': PAGE });
  const res = build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') });
  assert.equal(readFileSync(res.out, 'utf8'), PAGE);
  assert.deepEqual(res.bundles, []);
});

test('ローカル画像（img src / srcset / CSS url）を data URI にする', () => {
  const dir = workdir({ 'a.png': PNG_1PX, 'b c.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  const html = [
    '<img src="a.png?v=1" alt="">',
    '<img srcset="a.png 1x, b%20c.svg 2x">',
    '<div style="background:url(\'a.png\')"></div>',
    '<style>.x{background:url(b%20c.svg)} .y{background:url(data:image/png;base64,AA==)} .z{background:url(https://example.com/x.png)}</style>',
    '<img src="https://example.com/x.png"><img src="#frag"><a href="a.png">link</a>',
  ].join('\n');
  const { html: out, inlined } = inlineAssets(html, dir);
  const png = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
  assert.ok(out.includes(`<img src="${png}" alt="">`));
  assert.match(out, /srcset="data:image\/png;base64,[^ ]+ 1x, data:image\/svg\+xml;base64,[^ ]+ 2x"/);
  assert.ok(out.includes(`url('${png}')`));
  assert.match(out, /\.x\{background:url\(data:image\/svg\+xml;base64,/);
  // data: / 外部 / # / <a href> は触らない
  assert.ok(out.includes('url(data:image/png;base64,AA==)'));
  assert.ok(out.includes('https://example.com/x.png"'));
  assert.ok(out.includes('<a href="a.png">'));
  assert.deepEqual(inlined.map((x) => x.ref).sort(), ['a.png?v=1', 'b%20c.svg']);
});

test('<pre> 内のテキストやコメント中の参照は置き換えない', () => {
  const dir = workdir({ 'a.png': PNG_1PX });
  const html = '<!-- <img src="missing.png"> --><pre>&lt;img src="missing.png"&gt;</pre><img src="a.png">';
  const { html: out } = inlineAssets(html, dir);
  assert.ok(out.startsWith('<!-- <img src="missing.png"> --><pre>&lt;img src="missing.png"&gt;</pre><img src="data:image/png'));
});

test('見つからない画像はエラーで、出力を書かない', () => {
  const dir = workdir({ 'in.html': '<img src="nope.png">' });
  assert.throws(() => build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') }), (e) => e instanceof BuildError && e.code === 'missing_asset');
  assert.equal(existsSync(join(dir, 'out.html')), false);
});

test('build 済みの HTML はもう一度 build できない', () => {
  const dir = workdir({ 'in.html': PAGE, 'a.js': "log('x');" });
  build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  assert.throws(() => build({ htmlPath: join(dir, 'out.html'), outPath: join(dir, 'out2.html') }), (e) => e.code === 'already_built');
});

test('入力の素の <script> は build では止めず、check が error にする（出力は書く）', () => {
  const dir = workdir({ 'in.html': '<body><script>alert(1)</script></body>' });
  const res = build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') });
  assert.equal(res.ok, false);
  assert.deepEqual(res.errors.map((e) => e.code), ['executable_script']);
  assert.ok(existsSync(join(dir, 'out.html')));
});

test('bundle の中身も check の対象になる', () => {
  const dir = workdir({ 'in.html': PAGE, 'a.js': "document.addEventListener('DOMContentLoaded', () => fetch('/x'));" });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings.map((w) => w.code).sort(), ['network_api', 'waits_for_load']);
});

test('srcset を data URI にした出力は check で warning にならない', () => {
  const dir = workdir({ 'in.html': '<body><img srcset="a.png 1x,a.png 2x" src="a.png"></body>', 'a.png': PNG_1PX });
  const res = build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') });
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings, []);
  assert.match(readFileSync(res.out, 'utf8'), /srcset="data:image\/png;base64,[^ ]+ 1x,data:image\/png;base64,[^ ]+ 2x"/);
});

test('JSON やコメント中の </body> にはローダーを入れない', () => {
  const dir = workdir({
    'in.html': '<body><!-- </body> --><script type="application/json" id="d">{"a":"</body>"}</script><p>x</p></BODY>',
    'a.js': "log('x');",
  });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  const html = readFileSync(res.out, 'utf8');
  assert.ok(html.indexOf('data-pa-loader') > html.indexOf('<p>x</p>'));
  assert.ok(html.trimEnd().endsWith('</BODY>'));
});

test('属性値に <!-- や <script があっても </body> の直前にローダーを入れる', () => {
  const dir = workdir({
    'in.html': '<body><a title="<!--" href="#">x</a><img alt="<script>" src="a.png"><p>x</p></body>',
    'a.js': "log('x');",
    'a.png': PNG_1PX,
  });
  const res = build({ htmlPath: join(dir, 'in.html'), jsPaths: [join(dir, 'a.js')], outPath: join(dir, 'out.html') });
  const html = readFileSync(res.out, 'utf8');
  assert.ok(html.indexOf('data-pa-loader') > html.indexOf('<p>x</p>'));
  assert.ok(html.indexOf('data-pa-loader') < html.indexOf('</body>'));
  assert.match(html, /src="data:image\/png/);
});

const DATA_VALUE = [{ name: '日本語の行' }, { name: '二行目 </script> <!-- x' }, { name: '三行目\u2028\u2029末尾' }];

test('--data: JSON を安全にエスケープして埋め込み、元の値に戻る（bundle より前）', () => {
  const dir = workdir({ 'in.html': PAGE, 'd.json': JSON.stringify(DATA_VALUE), 'a.js': "log(1);" });
  const res = build({
    htmlPath: join(dir, 'in.html'),
    jsPaths: [join(dir, 'a.js')],
    dataSpecs: [{ id: 'data', file: join(dir, 'd.json') }],
    outPath: join(dir, 'out.html'),
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.data.length, 1);
  assert.equal(res.data[0].id, 'data');
  assert.equal(res.data[0].file, join(dir, 'd.json'));
  assert.ok(res.data[0].bytes > 0);
  const html = readFileSync(res.out, 'utf8');
  assert.ok(html.indexOf('id="data"') < html.indexOf('data-pa-bundle'));
  assert.ok(html.indexOf('id="data"') < html.indexOf('</body>'));
  const { raws } = scan(html);
  const raw = raws.find((r) => r.attrs.some((a) => a.name === 'id' && a.value === 'data'));
  assert.doesNotMatch(raw.content, /[<\u2028\u2029]/);
  assert.deepEqual(JSON.parse(raw.content), DATA_VALUE);
});

test('--data: 不正な id・重複・欠損ファイル・不正 JSON は BuildError で出力を書かない', () => {
  const dir = workdir({ 'in.html': '<body><div id="app"></div></body>', 'd.json': '{"a":1}', 'bad.json': '{a:' });
  const out = join(dir, 'out.html');
  const attempt = (dataSpecs) => {
    try {
      build({ htmlPath: join(dir, 'in.html'), dataSpecs, outPath: out });
    } catch (e) {
      assert.ok(e instanceof BuildError);
      return e.code;
    }
    return null;
  };
  const f = join(dir, 'd.json');
  assert.equal(attempt([{ id: '1a', file: f }]), 'invalid_data_id');
  assert.equal(attempt([{ id: 'a b', file: f }]), 'invalid_data_id');
  assert.equal(attempt([{ id: 'app', file: f }]), 'duplicate_id');
  assert.equal(attempt([{ id: 'x', file: f }, { id: 'x', file: f }]), 'duplicate_id');
  assert.equal(attempt([{ id: 'x', file: join(dir, 'none.json') }]), 'missing_input');
  assert.equal(attempt([{ id: 'x', file: join(dir, 'bad.json') }]), 'missing_input');
  assert.equal(existsSync(out), false);
});

test('画像でない参照（<video src="clip.mp4"> など）は書き換えず、check が warning にする', () => {
  const dir = workdir({
    'in.html': '<body><video src="clip.mp4" poster="a.png"></video><audio src="s.mp3"></audio><img src="/abs.png"></body>',
    'a.png': PNG_1PX,
  });
  const res = build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') });
  const html = readFileSync(res.out, 'utf8');
  assert.ok(html.includes('src="clip.mp4"'));
  assert.ok(html.includes('src="s.mp3"'));
  assert.ok(html.includes('src="/abs.png"'));
  assert.match(html, /poster="data:image\/png;base64,/);
  assert.deepEqual(res.inlined_assets.map((x) => x.ref), ['a.png']);
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings.map((w) => w.code), ['local_resource', 'local_resource', 'local_resource']);
  assert.ok(res.warnings.every((w) => /相対パスの画像/.test(w.message)));
});

test('check が local_resource にする相対パスの画像は、build 後に warning が残らない', () => {
  const dir = workdir({
    'in.html': '<body><video poster="a.png"></video><input type="image" src="a.png"><div style="background:url( a.png )"></div><style>.x{background:url("a.png")}</style></body>',
    'a.png': PNG_1PX,
  });
  const res = build({ htmlPath: join(dir, 'in.html'), outPath: join(dir, 'out.html') });
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings, []);
  assert.doesNotMatch(readFileSync(res.out, 'utf8'), /a\.png/);
});
