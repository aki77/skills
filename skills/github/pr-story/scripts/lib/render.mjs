import { gunzipSync, gzipSync } from 'node:zlib';
import { NO_HUNK_LABELS, fileUrl, hunkDigests, hunkKey, hunkUrl, indexHunks } from './diff.mjs';
import { escapeHtml } from './escape.mjs';
import { linkPathsHtml, makePathLinker } from './paths.mjs';
import { renderDiagramSvg } from './svg.mjs';

export const MARKER_PREFIX = '<!-- pr-story:v1 ';
export const DATA_PREFIX = '<!-- pr-story-data:';
// total は本文のバイト数の上限。サーバーは 10MB まで受け付け 20MB を拒否する（実測）が、読みやすさと表示の重さを考えて 1MB に抑える
// data は隠しデータ行（gzip + base64 後）のバイト数の上限。これを超えると最小形にする。
// 大きい PR の完全形の story と hunk_digests が十分収まり、total の 1 割に留まる値にしている
export const DEFAULT_LIMITS = { total: 1_000_000, hunkLines: 60, data: 100_000 };
// 外部リンクには target を付けない。アーティファクトの描画枠では、target の付いたリンク（_blank / _top / _parent）は
// 押しても移れず、素のリンクだけが移れる（実測）

// サイズの測り方はここに閉じ込める（UTF-8 のバイト数）
export function measure(s) {
  return Buffer.byteLength(s, 'utf8');
}

export function markerLine(head, fp) {
  return `${MARKER_PREFIX}head=${head} fingerprint=${fp} -->`;
}

export function parseMarker(body) {
  const first = (body ?? '').split('\n', 1)[0].replace(/\r$/, '');
  const m = first.match(/^<!-- pr-story:v1 head=([0-9a-f]+) fingerprint=([0-9a-f]+) -->/);
  return m ? { head: m[1], fingerprint: m[2] } : null;
}

export function encodeStoryData(obj) {
  return gzipSync(Buffer.from(JSON.stringify(obj), 'utf8')).toString('base64');
}

export function decodeStoryData(b64) {
  return JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'));
}

export function dataLine(obj) {
  return `${DATA_PREFIX}${encodeStoryData(obj)} -->`;
}

// 隠しデータは本文の末尾行からだけ取り出す（diff 本文中の同じ文字列は拾わない）
export function extractStoryData(body) {
  const lines = (body ?? '').replace(/\r/g, '').split('\n').map((l) => l.trimEnd());
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const last = lines[lines.length - 1] ?? '';
  const m = last.match(/^<!-- pr-story-data:([A-Za-z0-9+/=]+) -->$/);
  if (!m) return null;
  try {
    return decodeStoryData(m[1]);
  } catch {
    return null;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// 隠しデータを story と hunk_digests に分けて返す。データがなければ { story: null, digests: null }。
// hunk_digests は比較にだけ使い（story の一部ではない）、形が違えば null。
// キーは信頼できないアーティファクト本文由来なので、1 行の (path, N) の形で値が文字列のものだけを残す
export function readStoryData(body) {
  const data = extractStoryData(body);
  if (!isPlainObject(data)) return { story: data, digests: null };
  const { hunk_digests: raw, ...story } = data;
  if (!isPlainObject(raw)) return { story, digests: null };
  const digests = Object.fromEntries(Object.entries(raw).filter(([id, v]) => /^\([^\r\n]+, \d+\)$/.test(id) && typeof v === 'string'));
  return { story, digests };
}

function externalLink(url, label) {
  return `<a href="${escapeHtml(url)}">${label}</a>`;
}

function collapse(s) {
  return String(s).replace(/\s*\n\s*/g, ' ').trim();
}

// 見出し・用語など、リンク化しない 1 行の文字列。インラインコードだけ <code> にする
function inlineText(s) {
  return linkPathsHtml(collapse(s), null);
}

// 散文を HTML のブロックにする。コードフェンスは <pre>、空行で段落を分け、段落内の改行は <br>。
// フェンスの判定は paths.mjs の mapProseLines と同じ規則にする（findPaths とリンク化の対象を揃える）
export function proseHtml(text, linkPath) {
  const blocks = [];
  let para = [];
  let fence = null;
  let code = [];
  const flush = () => {
    if (para.length) blocks.push(`<p>${para.join('<br>\n')}</p>`);
    para = [];
  };
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) {
        blocks.push(`<pre class="code"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        fence = null;
        code = [];
      } else {
        code.push(line);
      }
      continue;
    }
    if (m) {
      flush();
      fence = m[1];
      continue;
    }
    if (line.trim() === '') flush();
    else para.push(linkPathsHtml(line, linkPath));
  }
  flush();
  if (fence) blocks.push(`<pre class="code"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  return blocks.join('\n');
}

// 1 行の散文（リスト項目など）。改行は空白にまとめる
function proseLine(s, linkPath) {
  return linkPathsHtml(collapse(s), linkPath);
}

function bodyLines(h) {
  return h.body === '' ? [] : h.body.replace(/\n$/, '').split('\n');
}

function hunkLabel(h) {
  const line = h.new_count === 0 ? `旧 ${h.old_start} 行目` : `${h.new_start} 行目`;
  return `<code>${escapeHtml(h.file_path)}</code> <span class="hunk-line">${line}</span>`;
}

// diff の各行を、hunk ヘッダーから数えた旧・新の行番号付きの <tr> にする
export function diffRows(h, lines) {
  let oldNo = h.old_start;
  let newNo = h.new_start;
  const cell = (n) => (n === null ? '<td class="ln"></td>' : `<td class="ln" data-n="${n}"></td>`);
  const rows = [`<tr class="hh"><td class="ln"></td><td class="ln"></td><td class="code">${escapeHtml(h.header)}</td></tr>`];
  for (const line of lines) {
    const sign = line[0];
    let cls;
    let o = null;
    let n = null;
    if (sign === '+') {
      cls = 'add';
      n = newNo++;
    } else if (sign === '-') {
      cls = 'del';
      o = oldNo++;
    } else if (sign === '\\') {
      cls = 'meta';
    } else {
      cls = 'ctx';
      o = oldNo++;
      n = newNo++;
    }
    rows.push(`<tr class="${cls}">${cell(o)}${cell(n)}<td class="code">${escapeHtml(line)}</td></tr>`);
  }
  return rows.join('\n');
}

function hunkSection(prep, h, mode, hunkLines) {
  const out = [`<section class="hunk">`, `<h3 class="hunk-title">${externalLink(hunkUrl(prep.url, h), hunkLabel(h))}</h3>`];
  if (mode === 'link') {
    out.push('<p class="hunk-note">（diff の埋め込みは省略。リンク先で確認）</p>');
  } else {
    const lines = bodyLines(h);
    const shown = lines.slice(0, hunkLines);
    out.push(`<div class="diff-wrap"><table class="diff"><tbody>\n${diffRows(h, shown)}\n</tbody></table></div>`);
    if (lines.length > shown.length) out.push(`<p class="hunk-note">（残り ${lines.length - shown.length} 行はリンク先で確認）</p>`);
  }
  out.push('</section>');
  return out.join('\n');
}

function diagramFigure(diagram, idPrefix) {
  if (!diagram || typeof diagram !== 'object') return '';
  const svg = renderDiagramSvg(diagram, { idPrefix });
  return svg ? `<figure class="diagram">${svg}</figure>` : '';
}

function details(summary, body, { open = false, id = null, cls = null } = {}) {
  const attrs = `${id ? ` id="${id}"` : ''}${cls ? ` class="${cls}"` : ''}${open ? ' open' : ''}`;
  return [`<details${attrs}>`, `<summary>${summary}</summary>`, `<div class="details-body">`, body, `</div>`, '</details>'].join('\n');
}

function list(items) {
  return `<ul>\n${items.map((s) => `<li>${s}</li>`).join('\n')}\n</ul>`;
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #59636e;
  --border: #d1d9e0;
  --subtle: #f6f8fa;
  --accent: #0969da;
  --add-bg: #dafbe1;
  --add-ln: #aceebb;
  --del-bg: #ffebe9;
  --del-ln: #ffcecb;
  --hh-bg: #ddf4ff;
  --code-bg: rgba(129, 139, 152, 0.12);
  --diagram-stroke: #59636e;
  --diagram-text: #1f2328;
  --diagram-label-bg: #ffffff;
  --diagram-node-bg: #0969da;
  --diagram-node-bg-opacity: 0.08;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #9198a1;
    --border: #3d444d;
    --subtle: #151b23;
    --accent: #4493f8;
    --add-bg: rgba(46, 160, 67, 0.15);
    --add-ln: rgba(63, 185, 80, 0.3);
    --del-bg: rgba(248, 81, 73, 0.1);
    --del-ln: rgba(248, 81, 73, 0.3);
    --hh-bg: rgba(56, 139, 253, 0.1);
    --code-bg: rgba(101, 108, 118, 0.2);
    --diagram-stroke: #9198a1;
    --diagram-text: #e6edf3;
    --diagram-label-bg: #0d1117;
    --diagram-node-bg: #4493f8;
    --diagram-node-bg-opacity: 0.12;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans JP", "Hiragino Sans", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif;
  font-size: 16px;
  line-height: 1.75;
  overflow-wrap: break-word;
}
main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre, .diff {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}
code { font-size: 0.875em; background: var(--code-bg); border-radius: 6px; padding: 0.15em 0.4em; }
pre.code { background: var(--subtle); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; overflow-x: auto; line-height: 1.5; }
pre.code code { background: none; padding: 0; font-size: 13px; }
h1 { font-size: 1.75rem; line-height: 1.35; margin: 4px 0 16px; letter-spacing: 0.01em; }
h2 { font-size: 1.2rem; margin: 40px 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
p { margin: 0 0 12px; }
ul, ol { margin: 0 0 12px; padding-left: 1.5em; }
li + li { margin-top: 4px; }
.eyebrow { color: var(--muted); font-size: 0.875rem; margin: 0; }
.overview { font-size: 1.05rem; }
dl.why { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; }
dl.why dt { font-weight: 600; color: var(--muted); }
dl.why dd { margin: 0; }
dl.glossary dt { font-weight: 600; }
dl.glossary dd { margin: 0 0 8px; }
.toc ol { padding-left: 1.75em; }
.toc .count, summary .count { color: var(--muted); font-size: 0.85em; font-weight: normal; }
details {
  border: 1px solid var(--border);
  border-radius: 8px;
  margin: 16px 0;
  background: var(--bg);
}
details > summary {
  cursor: pointer;
  padding: 12px 16px;
  font-weight: 600;
  background: var(--subtle);
  border-radius: 8px;
  list-style-position: inside;
}
details[open] > summary { border-bottom: 1px solid var(--border); border-radius: 8px 8px 0 0; }
.details-body { padding: 16px; }
.details-body > :last-child { margin-bottom: 0; }
details.chapter > summary { font-size: 1.05rem; }
summary .num { color: var(--accent); margin-right: 0.4em; }
figure.diagram { margin: 16px 0; padding: 12px; border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; text-align: center; }
figure.diagram svg { display: block; margin: 0 auto; }
/* svg.mjs の図。変数がなくても読めるよう、既定値は currentColor に寄せる */
.diagram-svg { max-width: 100%; height: auto; font-family: var(--diagram-font, system-ui, sans-serif); }
.diagram-svg text { fill: var(--diagram-text, currentColor); }
.diagram-svg .edge { stroke: var(--diagram-stroke, currentColor); }
.diagram-svg .arrow { fill: var(--diagram-stroke, currentColor); }
.diagram-svg .node rect {
  fill: var(--diagram-node-bg, currentColor);
  fill-opacity: var(--diagram-node-bg-opacity, 0.06);
  stroke: var(--diagram-stroke, currentColor);
}
.diagram-svg .edge-label rect { fill: var(--diagram-label-bg, Canvas); }
.hunk { margin: 20px 0; }
.hunk-title { font-size: 0.95rem; margin: 0 0 6px; font-weight: 600; }
.hunk-title code { font-size: 0.9em; }
.hunk-line { color: var(--muted); font-weight: normal; }
.hunk-note { color: var(--muted); font-size: 0.875rem; margin: 6px 0 0; }
.diff-wrap { border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; -webkit-overflow-scrolling: touch; }
table.diff { border-collapse: collapse; width: 100%; font-size: 12.5px; line-height: 1.6; }
table.diff td { padding: 0 10px; vertical-align: top; }
table.diff td.code { white-space: pre; width: 100%; }
table.diff td.ln {
  width: 1%;
  min-width: 3.2em;
  text-align: right;
  color: var(--muted);
  user-select: none;
  -webkit-user-select: none;
  padding: 0 8px;
}
table.diff td.ln::before { content: attr(data-n); }
table.diff tr.add td { background: var(--add-bg); }
table.diff tr.add td.ln { background: var(--add-ln); }
table.diff tr.del td { background: var(--del-bg); }
table.diff tr.del td.ln { background: var(--del-ln); }
table.diff tr.hh td { background: var(--hh-bg); color: var(--muted); padding-top: 4px; padding-bottom: 4px; }
table.diff tr.meta td { color: var(--muted); font-style: italic; }
.support-group { margin: 0 0 16px; }
.support-group > p { margin-bottom: 4px; }
@media (max-width: 600px) {
  body { font-size: 15px; line-height: 1.7; }
  main { padding: 20px 14px 48px; }
  h1 { font-size: 1.4rem; }
  h2 { margin-top: 32px; }
  dl.why { grid-template-columns: 1fr; gap: 2px; }
  dl.why dd { margin-bottom: 8px; }
  details > summary { padding: 10px 12px; }
  .details-body { padding: 12px; }
  table.diff { font-size: 12px; }
  table.diff td.ln { min-width: 2.6em; padding: 0 4px; }
  table.diff td { padding: 0 6px; }
}
`.trim();

function minimalData(story) {
  return { chapters: story.chapters.map(({ id, title, hunk_refs }) => ({ id, title, hunk_refs })) };
}

function build(prep, story, state, limits, { index, dataLines, linkPath, figures }) {
  // story.mjs の proseFields が走査する散文フィールドと、ここで prose / line（リンク化あり）を使う箇所は対応させる。
  // 片方を変えたらもう片方も変えること（見出し・用語・図は対象外）
  const line = (s) => proseLine(s, linkPath);
  const prose = (s) => proseHtml(s, linkPath);
  const lookup = (r) => index.get(hunkKey(r.file_path, r.old_start));
  const p = story.prologue;
  const body = [];

  const commit = externalLink(`${prep.url}/commits/${prep.head}`, `<code>${escapeHtml(prep.head.slice(0, 7))}</code>`);
  body.push(
    [
      '<header>',
      `<p class="eyebrow">${externalLink(prep.url, `PR #${escapeHtml(prep.number)}`)} の解説 · 対象コミット ${commit}</p>`,
      `<h1>${inlineText(p.title)}</h1>`,
      '</header>',
    ].join('\n'),
  );
  body.push(`<section class="overview">\n${prose(p.overview)}\n</section>`);

  body.push(
    [
      '<section>',
      '<h2>なぜ</h2>',
      '<dl class="why">',
      `<dt>課題</dt><dd>${line(p.motivation.problem)}</dd>`,
      `<dt>手段</dt><dd>${line(p.motivation.approach)}</dd>`,
      `<dt>理由</dt><dd>${line(p.motivation.rationale)}</dd>`,
      '</dl>',
      '</section>',
    ].join('\n'),
  );
  body.push(`<section>\n<h2>主な変更</h2>\n${list(p.key_changes.map(line))}\n</section>`);
  body.push(`<section>\n<h2>注意して見る点</h2>\n${list(p.risks.map(line))}\n</section>`);

  const supportCount = story.support.reduce((n, s) => n + s.hunk_refs.length, 0);
  const noHunk = prep.files_without_hunks ?? [];
  const hasSupport = supportCount > 0 || noHunk.length > 0;
  const toc = story.chapters.map(
    (c, i) => `<li><a href="#ch${i + 1}">${inlineText(c.title)}</a> <span class="count">（${c.hunk_refs.length} hunk）</span></li>`,
  );
  const tocParts = ['<nav class="toc">', '<h2>章の目次</h2>', `<ol>\n${toc.join('\n')}\n</ol>`];
  if (hasSupport) {
    tocParts.push(
      `<p><a href="#support">補助的な変更</a> <span class="count">（${supportCount} hunk${noHunk.length ? `、hunk のないファイル ${noHunk.length} 件` : ''}）</span></p>`,
    );
  }
  tocParts.push('</nav>');
  body.push(tocParts.join('\n'));

  if (p.impact.length > 0) body.push(details('影響範囲', list(p.impact.map(line))));
  if (p.glossary.length > 0) {
    const items = p.glossary.map((g) => `<dt>${inlineText(g.term)}</dt>\n<dd>${line(g.description)}</dd>`);
    body.push(details('用語集', `<dl class="glossary">\n${items.join('\n')}\n</dl>`));
  }
  if (figures.overview) body.push(figures.overview);

  story.chapters.forEach((c, i) => {
    const inner = [];
    if (c.summary) inner.push(prose(c.summary));
    if (figures.chapters[i]) inner.push(figures.chapters[i]);
    for (const r of c.hunk_refs) {
      const h = lookup(r);
      if (!h) continue;
      inner.push(hunkSection(prep, h, state.linkOnly.has(hunkKey(h.file_path, h.old_start)) ? 'link' : 'embed', limits.hunkLines));
    }
    if (inner.length === 0) inner.push('<p class="hunk-note">（hunk なし）</p>');
    const summary = `<span class="num">第${i + 1}章</span>${inlineText(c.title)} <span class="count">（${c.hunk_refs.length} hunk）</span>`;
    body.push(details(summary, inner.join('\n'), { id: `ch${i + 1}`, cls: 'chapter', open: i === 0 }));
  });

  if (hasSupport) {
    const inner = [];
    for (const s of story.support) {
      const links = s.hunk_refs
        .map(lookup)
        .filter(Boolean)
        .map((h) => externalLink(hunkUrl(prep.url, h), hunkLabel(h)));
      inner.push(`<div class="support-group">\n<p>${s.reason ? line(s.reason) : '理由の記載なし'}</p>\n${list(links)}\n</div>`);
    }
    if (noHunk.length > 0) {
      const items = noHunk.map((f) => {
        const label = escapeHtml(NO_HUNK_LABELS[f.reason] ?? f.reason);
        const from =
          f.status === 'renamed' && f.old_path && f.old_path !== f.file_path ? `（<code>${escapeHtml(f.old_path)}</code> から）` : '';
        return `${externalLink(fileUrl(prep.url, f.file_path), `<code>${escapeHtml(f.file_path)}</code>`)} ${label}${from}`;
      });
      inner.push(`<div class="support-group">\n<p>hunk のないファイル</p>\n${list(items)}\n</div>`);
    }
    const summary = `補助的な変更 <span class="count">（${supportCount} hunk${noHunk.length ? `、ファイル ${noHunk.length} 件` : ''}）</span>`;
    body.push(details(summary, inner.join('\n'), { id: 'support', cls: 'support' }));
  }

  const doc = [
    markerLine(prep.head, prep.fingerprint),
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(collapse(p.title))}</title>`,
    `<style>\n${STYLE}\n</style>`,
    '</head>',
    '<body>',
    '<main class="story">',
    body.join('\n\n'),
    '</main>',
    '</body>',
    '</html>',
  ];
  if (state.data !== 'omitted') doc.push(dataLines[state.data]);
  return doc.join('\n') + '\n';
}

export class RenderSizeError extends Error {
  constructor(message, stats) {
    super(message);
    this.stats = stats;
  }
}

// HTML を組み立て、上限を超える場合は段階的に縮小する
// tree は { paths, truncated }。paths は head のツリーにあるファイルパスの一覧（PR 外のファイルを blob URL でリンクするのに使う）
export function renderHtml(prep, story, limitsIn = {}, { tree = {} } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...limitsIn };
  const state = { linkOnly: new Set(), data: 'full' };
  const reductions = [];

  // 縮小で作り直しても変わらないもの（図を含む）は 1 回だけ計算する
  const index = indexHunks(prep.hunks);
  // hunk_digests は次回の prep が hunk の新規・変更を見分けるのに使う
  const hunk_digests = hunkDigests(prep.hunks);
  const dataLines = { full: dataLine({ ...story, hunk_digests }), minimal: dataLine({ ...minimalData(story), hunk_digests }) };
  const fixed = {
    index,
    dataLines,
    linkPath: makePathLinker(prep, tree),
    figures: {
      overview: diagramFigure(story.prologue.diagram, 'diagram-overview'),
      chapters: story.chapters.map((c, i) => diagramFigure(c.diagram, `diagram-ch${i + 1}`)),
    },
  };
  // 作り直すたびにサイズも測っておく
  let html;
  let size;
  const rebuild = () => {
    html = build(prep, story, state, limits, fixed);
    size = measure(html);
  };

  if (measure(dataLines.full) > limits.data) {
    state.data = 'minimal';
    reductions.push('data_minimal');
  }

  rebuild();

  if (size > limits.total) {
    const embedded = story.chapters
      .flatMap((c) => c.hunk_refs)
      .map((r) => index.get(hunkKey(r.file_path, r.old_start)))
      .filter(Boolean)
      .map((h) => ({ key: hunkKey(h.file_path, h.old_start), size: measure(hunkSection(prep, h, 'embed', limits.hunkLines)) }))
      .sort((a, b) => b.size - a.size);
    let i = 0;
    while (size > limits.total && i < embedded.length) {
      let over = size - limits.total;
      while (over > 0 && i < embedded.length) {
        state.linkOnly.add(embedded[i].key);
        over -= embedded[i].size;
        i++;
      }
      rebuild();
    }
    if (state.linkOnly.size > 0) reductions.push('link_only');
  }

  if (size > limits.total && state.data !== 'omitted') {
    state.data = 'omitted';
    reductions.push('data_omitted');
    rebuild();
  }

  const totalRefs = story.chapters.reduce((n, c) => n + c.hunk_refs.length, 0);
  const stats = {
    bytes: size,
    limit: limits.total,
    embedded_hunks: totalRefs - state.linkOnly.size,
    link_only_hunks: state.linkOnly.size,
    data: state.data,
    reductions,
  };
  if (size > limits.total) {
    throw new RenderSizeError(`縮小しても ${stats.bytes} バイトで上限 ${limits.total} を超える`, stats);
  }
  return { html, stats };
}
