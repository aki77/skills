import { getAttr, hasAttr, isExecutableScript, lineLocator, measure, resourceRefs, scan, scriptType } from './html.mjs';

// 本文サイズの上限。サーバーは 10MB を受理し 20MB を拒否した（pr-story の実測）
export const HARD_LIMIT = 10_000_000;
// 表示の重さの目安
export const SOFT_LIMIT = 1_000_000;

const EXTERNAL_URL = /^\s*(?:https?:)?\/\//i;
const SCHEME = /^\s*[a-z][a-z0-9+.-]*:/i;

// link の rel のうち、読み込みを伴うもの
const LOADING_RELS = new Set(['stylesheet', 'preload', 'modulepreload', 'prefetch', 'icon', 'shortcut', 'apple-touch-icon', 'manifest', 'preconnect', 'dns-prefetch']);

// JS の中身に対する warning。描画枠の CSP / sandbox で失敗する API
const NETWORK = { code: 'network_api', why: 'CSP（connect-src）で通信できない' };
const STORAGE = { code: 'storage_api', why: 'sandbox で SecurityError になる（触っただけで例外）' };
const JS_RULES = [
  { ...NETWORK, re: /\bfetch\s*\(/, label: 'fetch()' },
  { ...NETWORK, re: /\bXMLHttpRequest\b/, label: 'XMLHttpRequest' },
  { ...NETWORK, re: /\bWebSocket\b/, label: 'WebSocket' },
  { ...NETWORK, re: /\bEventSource\b/, label: 'EventSource' },
  { ...STORAGE, re: /\blocalStorage\b/, label: 'localStorage' },
  { ...STORAGE, re: /\bsessionStorage\b/, label: 'sessionStorage' },
  { ...STORAGE, re: /\bdocument\s*\.\s*cookie\b/, label: 'document.cookie' },
  { ...STORAGE, re: /\bindexedDB\b/, label: 'indexedDB' },
];

const LOAD_WAIT = /DOMContentLoaded|\b(?:window|document)\s*\.\s*onload\s*=|(?:^|[^.\w$])addEventListener\s*\(\s*['"`]load['"`]|\bwindow\s*\.\s*addEventListener\s*\(\s*['"`]load['"`]/;

// ローカル（相対・ルート相対）の参照か。data: / blob: / http(s): / # などは含まない
export function isLocalRef(url) {
  const u = url.trim();
  if (!u || u.startsWith('#')) return false;
  if (EXTERNAL_URL.test(u) || SCHEME.test(u)) return false;
  return true;
}

// application/json および application/ld+json などの +json の script か
function isJsonScript(attrs) {
  const type = scriptType(attrs);
  return type === 'application/json' || type.endsWith('+json');
}

// build が埋め込んだ bundle（base64）を復元する。壊れていれば null
function decodeBundle(content) {
  const b64 = content.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  return Buffer.from(b64, 'base64').toString('utf8');
}

export function checkHtml(html) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const lineOf = lineLocator(html);
  const scanned = scan(html);
  const { tags, raws } = scanned;
  const bytes = measure(html);

  const reporter = (list) => (code, message, pos) => list.push(pos === undefined ? { code, message } : { code, message, line: lineOf(pos) });
  const err = reporter(errors);
  const warn = reporter(warnings);
  const note = reporter(notes);

  // JS として検査する断片 { source, code, pos }
  const jsSources = [];
  // @import を検査する CSS の断片 { code, pos }（url() は resourceRefs で扱う）
  const cssSources = [];

  for (const raw of raws) {
    if (raw.name === 'script') {
      const src = getAttr(raw.attrs, 'src');
      if (src !== undefined && /^\s*(?:blob|data):/i.test(src)) {
        err('blocked_script_src', `<script src> の blob: / data: は CSP（script-src-elem）で拒否される`, raw.start);
      } else if (src !== undefined && EXTERNAL_URL.test(src)) {
        err('external_resource', `外部スクリプト ${src.trim()} は読み込めない`, raw.start);
      }
      if (isExecutableScript(raw.attrs)) {
        err('executable_script', `実行される <script> は描画枠で動かない（JS は build の bundle にする）`, raw.start);
      } else if (isJsonScript(raw.attrs)) {
        // HTML パーサは最初の </script で要素を閉じる。scan も同じ位置で切るので、content は実際に JSON.parse に渡る文字列
        try {
          JSON.parse(raw.content);
        } catch (e) {
          err('invalid_json', `<script type="${(getAttr(raw.attrs, 'type') || '').trim()}"> の中身が空、または JSON として読めない（${e.message}）。\`</script\` や \`<!--\` を含む文字列は \`<\` を \`\\u003c\` にエスケープする（HTML パーサが最初の \`</script\` で要素を閉じるため）`, raw.start);
        }
      } else if (hasAttr(raw.attrs, 'data-pa-bundle')) {
        const code = decodeBundle(raw.content);
        if (code === null) err('invalid_bundle', 'data-pa-bundle の中身を base64 として読めない', raw.start);
        else jsSources.push({ source: `bundle ${getAttr(raw.attrs, 'data-pa-name') || ''}`.trim(), code, pos: raw.start });
      }
    } else if (raw.name === 'style') {
      cssSources.push({ code: raw.content, pos: raw.start });
    } else if (raw.name === 'title') {
      note('ignored_head', '<title> は無視される（document.title は固定）。見出しは本文に書く', raw.start);
    }
  }

  for (const tag of tags) {
    const { name, attrs, start } = tag;
    for (const a of attrs) {
      if (a.name.startsWith('on') && a.raw !== null) jsSources.push({ source: `${name} の ${a.name} 属性`, code: a.value, pos: start });
      if (a.name === 'style' && a.raw !== null) cssSources.push({ code: a.value, pos: start });
    }
    if (name === 'iframe') {
      const src = getAttr(attrs, 'src');
      if (src !== undefined && src.trim() !== '' && src.trim() !== 'about:blank') err('iframe_src', `<iframe src="${src.trim()}"> は描画枠の中で読み込めない`, start);
    }

    if (name === 'link') {
      const rels = (getAttr(attrs, 'rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
      const href = getAttr(attrs, 'href') || '';
      const loading = rels.some((r) => LOADING_RELS.has(r));
      if (loading && EXTERNAL_URL.test(href)) err('external_resource', `<link rel="${rels.join(' ')}" href="${href.trim()}"> の外部リソースは読み込めない`, start);
      else if (rels.includes('stylesheet') && isLocalRef(href)) err('external_resource', `<link rel="stylesheet" href="${href.trim()}"> は読み込めない（<style> に書く）`, start);
      else note('ignored_head', '<link> は描画枠で効かない（head は捨てられる）', start);
    }

    if (name === 'meta' && (getAttr(attrs, 'name') || '').toLowerCase() === 'viewport') {
      note('ignored_head', '<meta name="viewport"> は残らない（枠側の viewport に従う）', start);
    }

    if ((name === 'a' || name === 'area' || name === 'form' || name === 'base') && hasAttr(attrs, 'target')) {
      err('link_target', `<${name}> の target 属性があると押しても遷移しない（target を外す）`, start);
    }
  }

  for (const ref of resourceRefs(scanned)) {
    const where = ref.kind === 'css' ? `CSS の url(${ref.url})` : `<${ref.tag} ${ref.attr}> の ${ref.url}`;
    if (EXTERNAL_URL.test(ref.url)) err('external_resource', `${where} は外部 URL で、CSP で読み込めない（data URI にする）`, ref.tagStart);
    else if (isLocalRef(ref.url)) warn('local_resource', `${where} はローカル参照で、描画枠から解決できない（build が data URI にするのは相対パスの画像 png / jpg / gif / webp / svg だけ。それ以外は自分で data URI にするか外す）`, ref.tagStart);
  }

  for (const css of cssSources) {
    if (/@import\b/i.test(css.code)) err('css_import', 'CSS の @import は使えない（中身を <style> に直接書く）', css.pos);
  }

  for (const js of jsSources) {
    for (const rule of JS_RULES) {
      if (rule.re.test(js.code)) warn(rule.code, `${js.source} が ${rule.label} を使っている: ${rule.why}`, js.pos);
    }
    if (LOAD_WAIT.test(js.code) && !/\breadyState\b/.test(js.code)) {
      warn('waits_for_load', `${js.source} が DOMContentLoaded / load を待っている: 起動時点で readyState は complete で、これらは発火しない`, js.pos);
    }
  }

  if (bytes > HARD_LIMIT) err('too_large', `${bytes} バイトは上限（${HARD_LIMIT}）を超える`);
  else if (bytes > SOFT_LIMIT) warn('large', `${bytes} バイトは表示が重くなりうる（目安 ${SOFT_LIMIT} 以下）`);

  return { ok: errors.length === 0, bytes, errors, warnings, notes };
}
