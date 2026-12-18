import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { PNG_1PX, workdir } from './helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/pr-artifact-html.mjs', import.meta.url));
const TEMPLATE = fileURLToPath(new URL('../references/template.html', import.meta.url));

function cli(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, json: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
}

test('check: 問題なしは 0', () => {
  const r = cli('check', TEMPLATE);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.ok, true);
});

test('check: 違反は 1 で JSON を出す', () => {
  const dir = workdir({ 'bad.html': '<script>x</script>' });
  const r = cli('check', join(dir, 'bad.html'));
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.errors[0].code, 'executable_script');
});

test('check: ファイルがなければ 1', () => {
  const r = cli('check', '/nonexistent/x.html');
  assert.equal(r.code, 1);
  assert.equal(r.json.errors[0].code, 'missing_input');
});

test('使い方の誤りは 2', () => {
  assert.equal(cli().code, 2);
  assert.equal(cli('nope').code, 2);
  assert.equal(cli('check').code, 2);
  assert.equal(cli('check', 'a', 'b').code, 2);
  assert.equal(cli('build', '--html', 'a.html').code, 2);
  assert.equal(cli('build', '--out', 'b.html').code, 2);
  assert.equal(cli('build', '--html', 'a.html', '--out', 'a.html').code, 2);
  assert.equal(cli('check', 'a.html', '--unknown').code, 2);
});

test('build: 成功は 0 で、bundles / data / inlined_assets と check の結果を返す', () => {
  const dir = workdir({ 'in.html': '<body><img src="a.png"></body>', 'a.png': PNG_1PX, 'x.js': "console.log('x')", 'y.js': "console.log('y')" });
  const out = join(dir, 'out.html');
  const r = cli('build', '--html', join(dir, 'in.html'), '--js', join(dir, 'x.js'), '--js', join(dir, 'y.js'), '--out', out);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.out, out);
  assert.equal(r.json.bytes, Buffer.byteLength(readFileSync(out)));
  assert.deepEqual(r.json.bundles.map((b) => b.file), [join(dir, 'x.js'), join(dir, 'y.js')]);
  assert.equal(r.json.inlined_assets.length, 1);
  assert.deepEqual(r.json.errors, []);
  assert.ok(Array.isArray(r.json.warnings) && Array.isArray(r.json.notes));
  assert.equal(r.json.check, undefined);
});

test('build: 検査違反は 1 だが出力は書く', () => {
  const dir = workdir({ 'in.html': '<a href="https://x.test" target="_blank">x</a>' });
  const out = join(dir, 'out.html');
  const r = cli('build', '--html', join(dir, 'in.html'), '--out', out);
  assert.equal(r.code, 1);
  assert.equal(r.json.errors[0].code, 'link_target');
  assert.ok(existsSync(out));
});

test('build: 画像や JS が見つからなければ 1 で、出力は書かない', () => {
  const dir = workdir({ 'in.html': '<img src="none.png">', 'ok.html': '<p>x</p>' });
  let r = cli('build', '--html', join(dir, 'in.html'), '--out', join(dir, 'out.html'));
  assert.equal(r.code, 1);
  assert.equal(r.json.errors[0].code, 'missing_asset');
  r = cli('build', '--html', join(dir, 'ok.html'), '--js', join(dir, 'none.js'), '--out', join(dir, 'out.html'));
  assert.equal(r.code, 1);
  assert.equal(r.json.errors[0].code, 'missing_input');
  assert.equal(existsSync(join(dir, 'out.html')), false);
});

test('build --data: 往復して check が ok、不正 id は 1、形式の誤りは 2', () => {
  const dir = workdir({ 'in.html': '<body><div id="app"></div></body>', 'd.json': JSON.stringify([{ name: '二行目 </script>' }]) });
  const out = join(dir, 'out.html');
  const r = cli('build', '--html', join(dir, 'in.html'), '--data', `data=${join(dir, 'd.json')}`, '--out', out);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.data[0].id, 'data');
  assert.equal(cli('check', out).code, 0);
  assert.equal(cli('build', '--html', join(dir, 'in.html'), '--data', `1x=${join(dir, 'd.json')}`, '--out', join(dir, 'o2.html')).code, 1);
  assert.equal(existsSync(join(dir, 'o2.html')), false);
  assert.equal(cli('build', '--html', join(dir, 'in.html'), '--data', 'nofile', '--out', join(dir, 'o3.html')).code, 2);
});
