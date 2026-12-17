import { blobUrl, fileUrl } from './diff.mjs';
import { escapeHtml } from './escape.mjs';

// 素のテキスト中のパス形トークン。`/` を 1 つ以上含む ASCII のトークンで、
// 直前が [\w./:@-] のもの（URL の一部やパスの途中、@scope/pkg）は拾わない
const PLAIN_PATH_RE = /(?<![\w./:@-])[\w.-]+(?:\/[\w.-]+)+/g;
// 末尾が `.拡張子`（英字を 1 文字以上含む）であること
const PATH_EXT_RE = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/;
// 飛ばす区間（URL）と、中身を判定するインラインコード。
// Markdown は解釈しないので、[x](y) 形式の Markdown リンクも素のテキストとして扱う
const SEGMENT_RE = /(https?:\/\/[^\s<>"']+)|(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)/g;

function isPathLike(s) {
  return s.includes('/') && !s.startsWith('/') && !s.includes('://') && PATH_EXT_RE.test(s);
}

// インラインコードは中身全体がパス形のときだけ対象にする（日本語などを含むパスも許す）
function isCodePath(s) {
  return /^[^\s`]+$/.test(s) && isPathLike(s);
}

const identity = (s) => s;

// 1 行（エスケープ前の素の文字列）の中のパス候補とインラインコードを走査する。
// linkPathsHtml と findPaths が同じ規則で判定するよう、走査はここだけに置く。
// - text(s): パスでもコードでもない区間（URL を含む）
// - path(path, code): パス。code はインラインコードならその中身、素のテキストなら null
// - code(content): パスでないインラインコードの中身
function scanLine(line, { text = identity, path = identity, code = (c, raw) => raw } = {}) {
  const plain = (s) => {
    let out = '';
    let last = 0;
    for (const m of s.matchAll(PLAIN_PATH_RE)) {
      // 文末の「.」などは拡張子に含めない
      const p = m[0].replace(/\.+$/, '');
      if (!isPathLike(p)) continue;
      out += text(s.slice(last, m.index)) + path(p, null);
      last = m.index + p.length;
    }
    return out + text(s.slice(last));
  };
  let out = '';
  let last = 0;
  for (const m of line.matchAll(SEGMENT_RE)) {
    out += plain(line.slice(last, m.index));
    last = m.index + m[0].length;
    const content = m[3];
    if (content === undefined) out += text(m[0]);
    else out += isCodePath(content) ? path(content, content) : code(content, m[0]);
  }
  return out + plain(line.slice(last));
}

// 1 行の素の文字列を HTML にする。全体をエスケープし、インラインコードを <code>、
// パスを <a> にする（urlFor(path) が null のパスはリンクにしない）。それ以外の Markdown は解釈しない。
export function linkPathsHtml(line, urlFor) {
  return scanLine(line, {
    text: escapeHtml,
    path: (p, codeContent) => {
      const label = codeContent === null ? escapeHtml(p) : `<code>${escapeHtml(codeContent)}</code>`;
      const url = urlFor ? urlFor(p) : null;
      return url ? `<a href="${escapeHtml(url)}">${label}</a>` : label;
    },
    code: (c) => `<code>${escapeHtml(c)}</code>`,
  });
}

// コードフェンスの外の行だけに fn(line) を適用する（フェンスの中は触らない）
export function mapProseLines(text, fn) {
  let fence = null;
  return String(text)
    .split('\n')
    .map((line) => {
      const m = line.match(/^\s*(`{3,}|~{3,})/);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
        return line;
      }
      if (m) {
        fence = m[1];
        return line;
      }
      return fn(line);
    })
    .join('\n');
}

// 散文の中でリンク化の対象になるパスを、出現順に重複なく返す（render と同じ規則で判定する）。
// render もエスケープ前の素の文章を同じ scanLine で走査するので、検出結果は一致する
export function findPaths(text) {
  const found = new Set();
  mapProseLines(text, (line) =>
    scanLine(line, {
      path: (p) => {
        found.add(p);
        return p;
      },
    }),
  );
  return [...found];
}

// PR 内のファイルは Files タブのアンカー、PR 外で head のツリーにあるファイルは blob URL、
// どちらにもなければ null（リンクにしない）。結果は Map でメモ化する
export function makePathLinker(prep, tree = {}) {
  const inPr = new Set([...(prep.hunks ?? []), ...(prep.files_without_hunks ?? [])].map((f) => f.file_path));
  const inTree = new Set(tree.paths ?? []);
  const cache = new Map();
  return (path) => {
    if (!cache.has(path)) {
      cache.set(path, inPr.has(path) ? fileUrl(prep.url, path) : inTree.has(path) ? blobUrl(prep.url, prep.head, path) : null);
    }
    return cache.get(path);
  };
}
