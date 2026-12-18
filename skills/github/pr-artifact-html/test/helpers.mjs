import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { scan } from '../scripts/lib/html.mjs';

// 作業用の一時ディレクトリにファイルを書く。files は { 相対パス: 中身 }
export function workdir(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-artifact-html-test-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

// 1x1 の PNG
export const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==',
  'base64',
);

// build の出力に入ったローダーを、偽の document の上で実際に動かす。
// 差し込まれた script の中身を順に vm で実行し、その記録を返す
export function runLoader(html) {
  const { tags, raws } = scan(html);
  const loaders = tags.filter((t) => t.name === 'img' && t.attrs.some((a) => a.name === 'data-pa-loader'));
  const bundles = raws.filter((r) => r.name === 'script' && r.attrs.some((a) => a.name === 'data-pa-bundle'));
  const executed = [];
  const shown = [];
  const log = [];
  const listeners = {};
  const sandbox = {
    log: (v) => log.push(v),
    atob,
    TextDecoder,
    Uint8Array,
    console: { error: (...a) => log.push(['console.error', ...a.map(String)]) },
  };
  const body = {
    firstChild: null,
    appendChild(el) {
      if (el.tag === 'script') {
        executed.push(el.textContent);
        vm.runInNewContext(el.textContent, sandbox);
      }
    },
    insertBefore(el) {
      shown.push(el.textContent);
    },
  };
  const document = {
    body,
    querySelectorAll: (sel) => {
      if (sel !== 'script[data-pa-bundle]') throw new Error(`想定外のセレクタ: ${sel}`);
      return bundles.map((b) => ({ textContent: b.content }));
    },
    createElement: (tag) => ({ tag, textContent: '', style: {}, setAttribute() {} }),
  };
  const window = { addEventListener: (type, fn) => (listeners[type] = fn) };
  for (const loader of loaders) {
    const code = loader.attrs.find((a) => a.name === 'onerror').value;
    const el = { onerror: null };
    el.onerror = new Function('document', 'window', 'atob', 'TextDecoder', 'console', code).bind(el, document, window, atob, TextDecoder, sandbox.console);
    // 二重起動のガードを確かめるため 2 回呼ぶ
    for (let k = 0; k < 2; k++) if (el.onerror) el.onerror();
  }
  return { executed, log, listeners, shown, loaders: loaders.length };
}
