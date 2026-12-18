import fs from 'node:fs';
import path from 'node:path';
import { checkHtml, isLocalRef } from './check.mjs';
import { asciiLower, getAttr, measure, resourceRefs, scan } from './html.mjs';

export class BuildError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

// 描画枠では素の <script> が動かない。実行できるのはイベント属性だけなので、
// 読み込みに失敗する <img src="data:,"> の onerror から、text/plain の bundle を復元して <script> 要素として差し込む（実測で動作確認済み）。
// - 起動時点で readyState は complete なので document.body はある
// - 差し込んだ script の実行時エラーは try/catch に来ないため、先に window の error を拾って画面に出す
// - 属性値に " & < > を含めない（エスケープの罠を避ける。テストで確認する）
export const LOADER_JS = [
  'this.onerror=null;',
  'window.addEventListener(\'error\',function(ev){',
  'var d=document.createElement(\'pre\');',
  'd.setAttribute(\'data-pa-error\',\'\');',
  'd.style.cssText=\'color:#fff;background:#b00020;padding:8px;margin:0;white-space:pre-wrap;font:12px monospace\';',
  'd.textContent=\'[pr-artifact-html] \'+ev.message;',
  'document.body.insertBefore(d,document.body.firstChild)});',
  'Array.prototype.forEach.call(document.querySelectorAll(\'script[data-pa-bundle]\'),function(s,i){',
  'try{',
  'var b=atob(s.textContent.replace(/\\s+/g,\'\'));',
  'var u=new Uint8Array(b.length);',
  'for(var j=0;j!==b.length;j++)u[j]=b.charCodeAt(j);',
  'var e=document.createElement(\'script\');',
  'e.textContent=new TextDecoder(\'utf-8\').decode(u);',
  'document.body.appendChild(e)',
  '}catch(x){console.error(\'[pr-artifact-html] bundle \'+i,x)}',
  '})',
].join('');

if (/["&<>]/.test(LOADER_JS)) throw new Error('LOADER_JS に属性値で使えない文字がある');

function bundleTag(name, code) {
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  // 長い 1 行を避けるため 76 文字で折る（ローダーは空白を除いてから復元する）
  const wrapped = b64.replace(/.{1,76}/g, '$&\n');
  const safeName = name.replace(/[^\w.\-]/g, '_');
  return `<script type="text/plain" data-pa-bundle data-pa-name="${safeName}">\n${wrapped}</script>\n`;
}

function loaderTag() {
  return `<img src="data:," alt="" hidden data-pa-loader onerror="${LOADER_JS}">\n`;
}

// </body> の位置（コメントや script / style の中を除く）。なければ -1
function bodyEndIndex(scanned) {
  return asciiLower(scanned.mask).lastIndexOf('</body');
}

// 置換 { start, end, text } をまとめて適用する（範囲は重ならない前提）
function applyEdits(html, edits) {
  const parts = [];
  let pos = 0;
  for (const e of [...edits].sort((x, y) => x.start - y.start)) {
    parts.push(html.slice(pos, e.start), e.text);
    pos = e.end;
  }
  parts.push(html.slice(pos));
  return parts.join('');
}

// ローカル画像参照を data URI に置き換える置換の一覧と、置き換えた参照の一覧を返す
function assetEdits(scanned, baseDir) {
  const cache = new Map();
  const inlined = [];

  // 相対パスの画像なら data URI、それ以外は null（触らない。check が warning を出す）
  const resolve = (ref) => {
    if (!isLocalRef(ref) || path.isAbsolute(ref) || ref.startsWith('/')) return null;
    const clean = ref.replace(/[?#].*$/, '');
    let rel;
    try {
      rel = decodeURIComponent(clean);
    } catch {
      rel = clean;
    }
    const ext = path.extname(rel).toLowerCase();
    if (!MIME[ext]) return null;
    const file = path.resolve(baseDir, rel);
    if (!cache.has(file)) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new BuildError('missing_asset', `画像 ${ref} が見つからない（${file}）`);
      const buf = fs.readFileSync(file);
      cache.set(file, `data:${MIME[ext]};base64,${buf.toString('base64')}`);
      inlined.push({ ref, file, bytes: buf.length });
    }
    return cache.get(file);
  };

  const edits = [];
  for (const ref of resourceRefs(scanned)) {
    if (ref.start === -1) continue;
    const uri = resolve(ref.url);
    if (uri) edits.push({ start: ref.start, end: ref.end, text: uri });
  }
  return { edits, inlined };
}

// HTML 中のローカル画像参照を data URI に置き換える。置き換えた参照の一覧を返す
export function inlineAssets(html, baseDir, scanned = scan(html)) {
  const { edits, inlined } = assetEdits(scanned, baseDir);
  return { html: applyEdits(html, edits), inlined };
}

const DATA_ID = /^[A-Za-z][\w-]*$/;

// JSON を <script type="application/json"> に安全に入れられる文字列にする。
// < は </script や <!-- で要素が壊れるのを防ぎ、U+2028 / U+2029 は JS の行終端として誤解されるのを防ぐ
function dataTag(id, value) {
  const json = JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<script type="application/json" id="${id}">${json}</script>\n`;
}

// build の本体。ファイルの読み書きもここで行う
export function build({ htmlPath, jsPaths = [], dataSpecs = [], outPath }) {
  if (!fs.existsSync(htmlPath)) throw new BuildError('missing_input', `HTML ${htmlPath} が見つからない`);
  const src = fs.readFileSync(htmlPath, 'utf8');
  const scanned = scan(src);
  // build 済みの HTML をもう一度 build するとローダーが 2 つになり bundle が二重に動く
  if (scanned.tags.some((t) => t.attrs.some((a) => a.name === 'data-pa-loader' || a.name === 'data-pa-bundle'))) {
    throw new BuildError('already_built', `${htmlPath} は build 済み（data-pa-bundle / data-pa-loader がある）。build 前の HTML を渡す`);
  }
  const { edits, inlined } = assetEdits(scanned, path.dirname(path.resolve(htmlPath)));

  // 入力 HTML の id と、それまでの --data の id
  const existingIds = new Set(scanned.tags.map((t) => getAttr(t.attrs, 'id')).filter((v) => v !== undefined));
  const data = [];
  let insert = '';
  for (const { id, file } of dataSpecs) {
    if (!DATA_ID.test(id)) throw new BuildError('invalid_data_id', `--data の id ${JSON.stringify(id)} は使えない（英字で始まり、英数字・_・- のみ）`);
    if (existingIds.has(id)) throw new BuildError('duplicate_id', `--data の id "${id}" が既にある（入力 HTML または別の --data）`);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new BuildError('missing_input', `データ ${file} が見つからない`);
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new BuildError('missing_input', `データ ${file} が JSON として読めない（${e.message}）`);
    }
    const tag = dataTag(id, value);
    existingIds.add(id);
    data.push({ id, file: path.resolve(file), bytes: measure(tag) });
    insert += tag;
  }
  const bundles = [];
  for (const p of jsPaths) {
    if (!fs.existsSync(p)) throw new BuildError('missing_input', `JS ${p} が見つからない`);
    const code = fs.readFileSync(p, 'utf8');
    bundles.push({ file: path.resolve(p), bytes: measure(code) });
    insert += bundleTag(path.basename(p), code);
  }
  if (jsPaths.length > 0) insert += loaderTag();
  if (insert) {
    const idx = bodyEndIndex(scanned);
    if (idx === -1) edits.push({ start: src.length, end: src.length, text: (src.endsWith('\n') ? '' : '\n') + insert });
    else edits.push({ start: idx, end: idx, text: insert });
  }
  const html = applyEdits(src, edits);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, html);
  return { ...checkHtml(html), out: path.resolve(outPath), bundles, data, inlined_assets: inlined };
}
