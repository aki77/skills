// 正規表現ベースの簡易 HTML 走査。完全なパーサではなく、check / build に要る範囲だけを扱う
//
// 方針: コメントと raw text 要素（script / style / textarea / title）の中身を「同じ長さの空白（改行は残す）」に
// 置き換えた mask を作り、タグの走査は mask に対して行う。長さが変わらないので、位置と行番号は元の HTML と一致する

const RAW_TEXT = ['script', 'style', 'textarea', 'title'];

function blank(s) {
  return s.replace(/[^\n]+/g, (m) => ' '.repeat(m.length));
}

// 属性値の文字参照を最低限デコードする
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|#39);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos' || k === '#39') return "'";
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    return String.fromCodePoint(parseInt(k.slice(1), 10));
  });
}

const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

// タグの属性部分を解析する。valueStart / valueEnd は raw（タグ文字列内）での値の位置
function parseAttrs(attrText, offset = 0) {
  const attrs = [];
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(attrText))) {
    const name = m[1].toLowerCase();
    let raw = null;
    let valueStart = -1;
    if (m[2] !== undefined) raw = m[2];
    else if (m[3] !== undefined) raw = m[3];
    else if (m[4] !== undefined) raw = m[4];
    if (raw !== null) {
      // 値は一致の末尾にある（引用符付きなら閉じ引用符の直前）
      const quoted = m[2] !== undefined || m[3] !== undefined;
      valueStart = m.index + m[0].length - raw.length - (quoted ? 1 : 0);
    }
    attrs.push({
      name,
      value: raw === null ? '' : decodeEntities(raw),
      raw,
      start: offset + valueStart,
      end: raw === null ? -1 : offset + valueStart + raw.length,
    });
  }
  return attrs;
}

export function getAttr(attrs, name) {
  const a = attrs.find((x) => x.name === name);
  return a ? a.value : undefined;
}

export function hasAttr(attrs, name) {
  return attrs.some((x) => x.name === name);
}

// 引用符付き属性値の中の > を越えられる開始タグの正規表現
// 属性の前は空白必須（引用符付きの値の直後だけ空白なしを許す）。曖昧さをなくして破損タグでの指数的なバックトラックを防ぐ
const TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:(?:\s+|(?<=["']))[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g;

const STICKY_TAG_RE = new RegExp(TAG_RE.source, 'y');
// 終了タグ（属性値の引用符を考慮して > まで）
const STICKY_END_RE = /<\/[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>/y;

// toLowerCase は文字によって長さが変わり位置がずれるので、そのときだけ ASCII だけを小文字にする
export function asciiLower(s) {
  const l = s.toLowerCase();
  return l.length === s.length ? l : s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

// HTML を走査して { mask, tags, raws } を返す
// - tags: 開始タグ { name, attrs, start, end }（raw text 要素も含む）
// - raws: raw text 要素 { name, attrs, start, contentStart, content }
export function scan(html) {
  let mask = '';
  const raws = [];
  let i = 0;
  const lower = asciiLower(html);
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      mask += html.slice(i);
      break;
    }
    mask += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      const end = close === -1 ? html.length : close + 3;
      mask += blank(html.slice(lt, end));
      i = end;
      continue;
    }
    // 通常の開始・終了タグは、引用符付き属性値の中の < や > を含めてタグ全体を読み飛ばす
    STICKY_TAG_RE.lastIndex = lt;
    const m = STICKY_TAG_RE.exec(html);
    if (m) {
      const tagEnd = lt + m[0].length;
      const rawName = RAW_TEXT.find((n) => lower.startsWith(n, lt + 1) && /[\s>\/]/.test(html[lt + 1 + n.length] ?? ''));
      if (rawName) {
        const closeIdx = lower.indexOf(`</${rawName}`, tagEnd);
        const contentEnd = closeIdx === -1 ? html.length : closeIdx;
        raws.push({
          name: rawName,
          attrs: parseAttrs(m[2] ?? '', lt + 1 + m[1].length),
          start: lt,
          contentStart: tagEnd,
          content: html.slice(tagEnd, contentEnd),
        });
        mask += m[0] + blank(html.slice(tagEnd, contentEnd));
        i = contentEnd;
      } else {
        mask += m[0];
        i = tagEnd;
      }
      continue;
    }
    STICKY_END_RE.lastIndex = lt;
    const e = STICKY_END_RE.exec(html);
    if (e) {
      mask += e[0];
      i = lt + e[0].length;
      continue;
    }
    mask += '<';
    i = lt + 1;
  }

  const tags = [];
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(mask))) {
    tags.push({
      name: m[1].toLowerCase(),
      attrs: parseAttrs(m[2] ?? '', m.index + 1 + m[1].length),
      start: m.index,
    });
  }
  return { mask, tags, raws };
}

// 位置 → 1 始まりの行番号
export function lineLocator(html) {
  const starts = [0];
  for (let i = 0; i < html.length; i++) if (html.charCodeAt(i) === 10) starts.push(i + 1);
  return (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

// 実行されない script の type（ローダーの bundle やデータ埋め込みに使う）以外はすべて「実行される」とみなす
const JS_TYPES = new Set([
  '',
  'module',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
]);

// script の type を正規化する（小文字・パラメータなし）。type がなければ ''
export function scriptType(attrs) {
  return (getAttr(attrs, 'type') ?? '').trim().toLowerCase().split(';')[0].trim();
}

export function isExecutableScript(attrs) {
  return JS_TYPES.has(scriptType(attrs));
}

// サイズの測り方はここに閉じ込める（UTF-8 のバイト数）
export function measure(s) {
  return Buffer.byteLength(s, 'utf8');
}

// HTML の ASCII 空白（space / tab / LF / FF / CR）
function isSpace(c) {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}

// srcset を候補 URL に分ける（HTML 仕様の手順の簡略版）。URL は空白を含まない連続した文字列で、
// 末尾のカンマは候補の区切り。data URI はカンマを含むので、単純なカンマ分割はしない
function srcsetCandidates(value) {
  const out = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(value.charCodeAt(i)) || value.charCodeAt(i) === 44)) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isSpace(value.charCodeAt(i))) i++;
    let end = i;
    if (value.charCodeAt(end - 1) === 44) {
      while (end > start && value.charCodeAt(end - 1) === 44) end--;
    } else {
      // 記述子（1x、100w など）を次のカンマまで読み飛ばす
      while (i < n && value.charCodeAt(i) !== 44) i++;
    }
    if (end > start) out.push({ url: value.slice(start, end), start, end });
  }
  return out;
}

const CSS_URL = /url\(\s*(['"]?)([^'")]*)\1\s*\)/dgi;

// CSS 中の url() の参照。位置は css 内での URL（前後の空白を除く）の範囲
function cssUrls(css) {
  const out = [];
  CSS_URL.lastIndex = 0;
  let m;
  while ((m = CSS_URL.exec(css))) {
    const [gs, ge] = m.indices[2];
    const lead = m[2].length - m[2].trimStart().length;
    const url = m[2].trim();
    out.push({ url, start: gs + lead, end: gs + lead + url.length });
  }
  return out;
}

// HTML 中のリソース参照を列挙する。check（分類）と build（data URI への置換）が共有する
// - kind: 'attr'（src / poster の値全体）| 'srcset'（srcset の候補）| 'css'（style 属性・<style> の url()）
// - url: 文字参照をデコードした URL。tagStart: 参照を持つ要素の開始位置
// - start / end: 元の HTML での置換範囲。srcset / style 属性の値が文字参照を含むと位置を対応づけられないので -1（build は置換しない）
// <script src> と <iframe src> は読み込むのが文書・スクリプトなので含めない（check が個別に扱う）。href も含めない
export function resourceRefs({ tags, raws }) {
  const refs = [];
  for (const tag of tags) {
    const seen = new Set();
    for (const a of tag.attrs) {
      // 同名の属性はブラウザと同じく最初のものだけを見る
      if (seen.has(a.name)) continue;
      seen.add(a.name);
      if (a.raw === null) continue;
      const base = { tag: tag.name, attr: a.name, tagStart: tag.start };
      // 値の中の範囲は、文字参照がなければ raw の位置にそのまま対応する
      const inner = (kind, list) => {
        const mapped = a.raw === a.value;
        for (const u of list) refs.push({ ...base, kind, url: u.url, start: mapped ? a.start + u.start : -1, end: mapped ? a.start + u.end : -1 });
      };
      if (a.name === 'style') inner('css', cssUrls(a.value));
      if (tag.name === 'script') continue;
      if (a.name === 'srcset') {
        inner('srcset', srcsetCandidates(a.value));
      } else if (a.name === 'poster' || (a.name === 'src' && tag.name !== 'iframe')) {
        refs.push({ ...base, kind: 'attr', url: a.value.trim(), start: a.start, end: a.end });
      }
    }
  }
  for (const raw of raws) {
    if (raw.name !== 'style') continue;
    for (const u of cssUrls(raw.content)) {
      refs.push({ kind: 'css', tag: 'style', attr: null, url: u.url, start: raw.contentStart + u.start, end: raw.contentStart + u.end, tagStart: raw.start });
    }
  }
  return refs.sort((x, y) => x.start - y.start);
}
