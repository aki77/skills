// story.json の図（{direction, nodes, edges}）をインライン SVG に描く。
// 依存なしの決定的な階層レイアウト（循環の除去 → 最長路で段を決める → 重心法で段内の順序を決める）。
// 見た目は class（diagram-svg, node, edge, arrow, edge-label）に付け、規則は置き先のページの CSS に書く
// （render.mjs の STYLE）。SVG 単体でも読めるよう、プレゼンテーション属性で最低限の見た目（currentColor の線と文字）を持たせる

import { escapeHtml } from './escape.mjs';

const FONT_SIZE = 14;
const EDGE_FONT_SIZE = 12;
const LINE_H = 20;
const PAD_X = 12;
const PAD_Y = 8;
const MAX_LINE_W = 196; // 全角 14 字ぶん
const MAX_LINES = 2;
const MIN_NODE_W = 48;
const NODE_GAP = 28; // 同じ段のノードの間隔
const RANK_GAP = 48; // 段の間隔（ラベルがあれば広げる）
const DUMMY_SIZE = 8; // 段をまたぐエッジの中継点が占める幅
const MARGIN = 8;
const LOOP_SIZE = 28; // 自己ループの張り出し
const SWEEPS = 2; // 重心法の往復回数
const PARALLEL_GAP = 10; // 同じ 2 ノードを結ぶエッジどうしの間隔

// 全角（東アジアの幅広文字と絵文字）は 1em、それ以外は 0.6em と見積もる
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;

function charWidth(ch, fontSize = FONT_SIZE) {
  return WIDE.test(ch) ? fontSize : fontSize * 0.6;
}

export function textWidth(s, fontSize = FONT_SIZE) {
  let w = 0;
  for (const ch of s) w += charWidth(ch, fontSize);
  return w;
}

// 幅 maxW に収まるよう折り返し、最大 MAX_LINES 行にする。あふれた分は末尾を … にする。
// 半角の単語は空白で区切り、全角は 1 字ずつ区切れる
export function wrapLabel(label, maxW = MAX_LINE_W, fontSize = FONT_SIZE) {
  const tokens = label.match(/\s+|[!-~ -ɏ]+|./gu) ?? [];
  const lines = [];
  let cur = '';
  const push = () => {
    lines.push(cur.trimEnd());
    cur = '';
  };
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) {
      if (cur !== '') cur += ' ';
      continue;
    }
    if (textWidth(cur + tok, fontSize) <= maxW) {
      cur += tok;
      continue;
    }
    if (cur.trim() !== '' && textWidth(tok, fontSize) <= maxW) {
      push();
      cur = tok;
      continue;
    }
    // 1 語が 1 行に収まらないので字で割る
    for (const ch of tok) {
      if (textWidth(cur + ch, fontSize) > maxW && cur.trim() !== '') push();
      cur += ch;
    }
  }
  if (cur.trim() !== '' || lines.length === 0) push();
  if (lines.length <= MAX_LINES) return lines;
  const kept = lines.slice(0, MAX_LINES);
  let last = Array.from(kept[MAX_LINES - 1]);
  while (last.length > 0 && textWidth(last.join('') + '…', fontSize) > maxW) last.pop();
  kept[MAX_LINES - 1] = last.join('').trimEnd() + '…';
  return kept;
}

// 32bit FNV-1a。marker の id を図の内容から決定的に作るのに使う
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// レイアウトを計算する。テストのために段（rank）も返す
export function layoutDiagram(diagram) {
  const lr = diagram.direction === 'LR';
  const nodes = diagram.nodes.map((n, i) => {
    const lines = wrapLabel(n.label);
    const w = Math.max(MIN_NODE_W, Math.max(...lines.map((l) => textWidth(l))) + PAD_X * 2);
    const h = lines.length * LINE_H + PAD_Y * 2;
    return { id: n.id, label: n.label, lines, w, h, index: i };
  });
  const indexOf = new Map(nodes.map((n, i) => [n.id, i]));
  const edges = diagram.edges
    .map((e, i) => ({ from: indexOf.get(e.from), to: indexOf.get(e.to), label: e.label ?? '', index: i }))
    .filter((e) => e.from !== undefined && e.to !== undefined);
  const selfLoops = edges.filter((e) => e.from === e.to);
  const normal = edges.filter((e) => e.from !== e.to);

  // 1. 循環を壊す: ノードの並び順で DFS し、後退エッジをレイアウトのときだけ反転する
  const out = nodes.map(() => []);
  for (const e of normal) out[e.from].push(e);
  const state = nodes.map(() => 0); // 0: 未訪問, 1: 訪問中, 2: 完了
  const reversed = new Set();
  const dfs = (v) => {
    state[v] = 1;
    for (const e of out[v]) {
      if (state[e.to] === 1) reversed.add(e.index);
      else if (state[e.to] === 0) dfs(e.to);
    }
    state[v] = 2;
  };
  nodes.forEach((_, v) => state[v] === 0 && dfs(v));
  const dag = normal.map((e) => (reversed.has(e.index) ? { ...e, u: e.to, v: e.from } : { ...e, u: e.from, v: e.to }));

  // 2. 段: 入次数 0 のノードからの最長路（Kahn 法の順で緩和する）
  const rank = nodes.map(() => 0);
  const indeg = nodes.map(() => 0);
  const succ = nodes.map(() => []);
  for (const e of dag) {
    indeg[e.v]++;
    succ[e.u].push(e.v);
  }
  const queue = nodes.map((_, i) => i).filter((i) => indeg[i] === 0);
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    for (const v of succ[u]) {
      rank[v] = Math.max(rank[v], rank[u] + 1);
      if (--indeg[v] === 0) queue.push(v);
    }
  }
  const rankCount = Math.max(0, ...rank) + 1;

  // 段をまたぐエッジに中継点（ダミー）を入れ、隣り合う段どうしの区間に分ける
  const items = nodes.map((n, i) => ({ kind: 'node', node: i, rank: rank[i], orig: i, size: 0 }));
  const segments = []; // {a, b}（items の添字、a が上の段）
  const chains = []; // エッジごとの items の並び（レイアウトの向き）
  for (const e of dag) {
    const chain = [e.u];
    for (let r = rank[e.u] + 1; r < rank[e.v]; r++) {
      items.push({ kind: 'dummy', rank: r, orig: nodes.length + items.length });
      chain.push(items.length - 1);
    }
    chain.push(e.v);
    for (let i = 0; i + 1 < chain.length; i++) segments.push({ a: chain[i], b: chain[i + 1] });
    chains.push({ edge: e, chain });
  }

  // 3. 段内の順序: 重心法で上下に往復する。同点は元の順序で決める
  const layers = Array.from({ length: rankCount }, () => []);
  items.forEach((it, i) => layers[it.rank].push(i));
  const pos = new Array(items.length);
  const setPos = () => layers.forEach((layer) => layer.forEach((it, k) => (pos[it] = k)));
  setPos();
  const up = items.map(() => []);
  const down = items.map(() => []);
  for (const s of segments) {
    down[s.a].push(s.b);
    up[s.b].push(s.a);
  }
  const reorder = (layer, neighbors) => {
    const key = new Map(layer.map((it) => {
      const ns = neighbors[it];
      return [it, ns.length === 0 ? pos[it] : ns.reduce((sum, n) => sum + pos[n], 0) / ns.length];
    }));
    layer.sort((x, y) => key.get(x) - key.get(y) || pos[x] - pos[y] || items[x].orig - items[y].orig);
    layer.forEach((it, k) => (pos[it] = k));
  };
  for (let s = 0; s < SWEEPS; s++) {
    for (let r = 1; r < rankCount; r++) reorder(layers[r], up);
    for (let r = rankCount - 2; r >= 0; r--) reorder(layers[r], down);
  }

  // 4. 座標。main は段の進む向き（TB なら y、LR なら x）、cross はそれと直交する向き
  const mainSize = (it) => (it.kind === 'node' ? (lr ? nodes[it.node].w : nodes[it.node].h) : 0);
  const crossSize = (it) => (it.kind === 'node' ? (lr ? nodes[it.node].h : nodes[it.node].w) : DUMMY_SIZE);
  const labels = normal.filter((e) => e.label !== '');
  let rankGap = RANK_GAP;
  if (labels.length > 0) {
    rankGap = lr
      ? Math.max(RANK_GAP + 8, Math.max(...labels.map((e) => textWidth(e.label, EDGE_FONT_SIZE))) + 32)
      : RANK_GAP + 16;
  }
  // 自己ループは箱の右（x の正の向き）に張り出す。その幅を、TB なら段内でそのノードが占める幅に、
  // LR なら段の右側の厚みに含め、隣のノードや次の段と重ならないようにする
  const loopExtra = nodes.map(() => 0);
  for (const e of selfLoops) {
    const labelW = e.label ? textWidth(e.label, EDGE_FONT_SIZE) + 8 : 0;
    loopExtra[e.from] = Math.max(loopExtra[e.from], LOOP_SIZE + Math.max(8, labelW / 2));
  }
  const extra = (it) => (it.kind === 'node' ? loopExtra[it.node] : 0);
  const slot = (it) => crossSize(it) + (lr ? 0 : extra(it)); // 段内で占める幅（箱は左に寄せ、右に張り出し分を空ける）
  const thickness = layers.map((layer) => Math.max(0, ...layer.map((it) => mainSize(items[it]))));
  const after = layers.map((layer, r) =>
    lr ? Math.max(thickness[r] / 2, ...layer.map((it) => mainSize(items[it]) / 2 + extra(items[it]))) : thickness[r] / 2,
  );
  const spans = layers.map((layer) => layer.reduce((sum, it) => sum + slot(items[it]), 0) + NODE_GAP * Math.max(0, layer.length - 1));
  // 段の中央揃えは末尾の張り出しを除いた幅で行う（ループのあるノードだけが左にずれないように）
  const boxSpans = layers.map((layer, r) => spans[r] - (lr || layer.length === 0 ? 0 : extra(items[layer[layer.length - 1]])));
  const maxBoxSpan = Math.max(0, ...boxSpans);
  const starts = layers.map((_, r) => MARGIN + (maxBoxSpan - boxSpans[r]) / 2);
  const coords = new Array(items.length); // 中心の {main, cross}
  let main = MARGIN;
  layers.forEach((layer, r) => {
    let cross = starts[r];
    for (const it of layer) {
      coords[it] = { main: main + thickness[r] / 2, cross: cross + crossSize(items[it]) / 2 };
      cross += slot(items[it]) + NODE_GAP;
    }
    main += thickness[r] / 2 + after[r] + rankGap;
  });
  const totalMain = main - rankGap + MARGIN;
  const totalCross = Math.max(0, ...layers.map((_, r) => starts[r] + spans[r])) + MARGIN;
  const xy = (c) => (lr ? { x: c.main, y: c.cross } : { x: c.cross, y: c.main });

  const placed = nodes.map((n, i) => ({ ...n, ...xy(coords[i]), rank: rank[i] }));
  // 同じ 2 ノードを結ぶエッジ（往復を含む）は重ならないよう、線と直交する向きに少しずらす。
  // 向きは添字の小さいノードから大きいノードへで揃え、往復でも反対側にずれるようにする
  const groups = new Map();
  for (const e of normal) {
    const key = `${Math.min(e.from, e.to)}-${Math.max(e.from, e.to)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e.index);
  }
  const shifts = new Map(); // エッジの添字 → { off: 線のずれ, label: ラベルのずれ }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = normal.find((e) => e.index === group[0]);
    const a = placed[Math.min(first.from, first.to)];
    const b = placed[Math.max(first.from, first.to)];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / len;
    const ny = (b.x - a.x) / len;
    group.forEach((index, k) => {
      const off = (k - (group.length - 1) / 2) * PARALLEL_GAP;
      // ラベルどうしも重ならないよう、ずらした側へさらに離す
      const labelOff = Math.sign(off) * (EDGE_FONT_SIZE / 2 + 4);
      shifts.set(index, { off: { x: nx * off, y: ny * off }, label: { x: nx * labelOff, y: ny * labelOff } });
    });
  }
  const routes = chains.map(({ edge, chain }) => {
    const shift = shifts.get(edge.index);
    let points = chain.map((it) => xy(coords[it]));
    // 先にずらしてから端点を箱の縁で切る（切ってからずらすと矢印の先が箱から浮く）
    if (shift) points = points.map((p) => ({ x: p.x + shift.off.x, y: p.y + shift.off.y }));
    points[0] = border(placed[edge.u], points[0], points[1]);
    points[points.length - 1] = border(placed[edge.v], points[points.length - 1], points[points.length - 2]);
    if (reversed.has(edge.index)) points = points.reverse();
    const route = { from: edge.from, to: edge.to, label: edge.label, index: edge.index, points, reversed: reversed.has(edge.index) };
    if (shift) route.labelShift = shift.label;
    return route;
  });
  routes.sort((a, b) => a.index - b.index);
  return {
    direction: lr ? 'LR' : 'TB',
    width: lr ? totalMain : totalCross,
    height: lr ? totalCross : totalMain,
    nodes: placed,
    edges: routes,
    selfLoops: selfLoops.map((e) => ({ node: e.from, label: e.label })),
  };
}

// 箱 n の内側の点 from から点 p へ向かう半直線と箱の縁の交点（from が箱の外なら from のまま）
function border(n, from, p) {
  const dx = p.x - from.x;
  const dy = p.y - from.y;
  if (dx === 0 && dy === 0) return from;
  const reach = (d, c, center, half) => (d === 0 ? Infinity : (center + Math.sign(d) * half - c) / d);
  const t = Math.min(reach(dx, from.x, n.x, n.w / 2), reach(dy, from.y, n.y, n.h / 2));
  return t >= 0 ? { x: from.x + dx * t, y: from.y + dy * t } : from;
}

const f = (n) => String(Math.round(n * 10) / 10);

// 折れ線の長さで測った中点
function midpoint(points) {
  const seg = [];
  let total = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const l = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
    seg.push(l);
    total += l;
  }
  let rest = total / 2;
  for (let i = 0; i < seg.length; i++) {
    if (rest <= seg[i] || i === seg.length - 1) {
      const t = seg[i] === 0 ? 0 : rest / seg[i];
      return { x: points[i].x + (points[i + 1].x - points[i].x) * t, y: points[i].y + (points[i + 1].y - points[i].y) * t };
    }
    rest -= seg[i];
  }
  return points[0];
}

function edgeLabel(label, at) {
  const w = textWidth(label, EDGE_FONT_SIZE) + 8;
  const h = EDGE_FONT_SIZE + 6;
  return (
    `<g class="edge-label">` +
    `<rect x="${f(at.x - w / 2)}" y="${f(at.y - h / 2)}" width="${f(w)}" height="${f(h)}" rx="3" fill="Canvas"/>` +
    `<text x="${f(at.x)}" y="${f(at.y)}" text-anchor="middle" dominant-baseline="central" font-size="${EDGE_FONT_SIZE}">${escapeHtml(label)}</text>` +
    `</g>`
  );
}

// 図を SVG の文字列にする。図がなければ空文字列。
// idPrefix は同じページに複数の SVG を置くときの marker の id の接頭辞（省略時は図の内容から決める）
export function renderDiagramSvg(diagram, { idPrefix } = {}) {
  if (!diagram || !Array.isArray(diagram.nodes) || diagram.nodes.length === 0) return '';
  const edges = Array.isArray(diagram.edges) ? diagram.edges : [];
  const layout = layoutDiagram({ ...diagram, edges });
  const prefix = String(idPrefix ?? `d${hash(JSON.stringify([diagram.direction, diagram.nodes, edges]))}`).replace(/[^A-Za-z0-9_-]/g, '_');
  const markerId = `${prefix}-arrow`;
  const line = 'fill="none" stroke="currentColor" stroke-width="1.5"';
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  const desc = [
    ...edges.map((e) => `${byId.get(e.from)?.label ?? e.from} → ${byId.get(e.to)?.label ?? e.to}${e.label ? `（${e.label}）` : ''}`),
    ...layout.nodes.filter((n) => !edges.some((e) => e.from === n.id || e.to === n.id)).map((n) => n.label),
  ].join('、');
  const title = `図: ${desc}`;
  const W = Math.ceil(layout.width);
  const H = Math.ceil(layout.height);

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" class="diagram-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" ` +
      `fill="currentColor" font-family="system-ui, sans-serif" font-size="${FONT_SIZE}" role="img" aria-label="${escapeHtml(title)}">`,
  );
  out.push(`<title>${escapeHtml(title)}</title>`);
  out.push(
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">` +
      `<path class="arrow" d="M0,0 L10,5 L0,10 z"/></marker></defs>`,
  );

  // エッジ → 箱 → ラベルの順に重ねる（線が箱やラベルの下に隠れるように）
  for (const e of layout.edges) {
    const d = e.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${f(p.x)},${f(p.y)}`).join(' ');
    out.push(`<path class="edge" d="${d}" ${line} marker-end="url(#${markerId})"/>`);
  }
  for (const l of layout.selfLoops) {
    const n = layout.nodes[l.node];
    const x = n.x + n.w / 2;
    out.push(
      `<path class="edge" d="M${f(x)},${f(n.y - 6)} C${f(x + LOOP_SIZE)},${f(n.y - 22)} ${f(x + LOOP_SIZE)},${f(n.y + 22)} ${f(x)},${f(n.y + 6)}" ` +
        `${line} marker-end="url(#${markerId})"/>`,
    );
  }
  for (const n of layout.nodes) {
    const x = n.x - n.w / 2;
    const y = n.y - n.h / 2;
    const top = n.y - ((n.lines.length - 1) * LINE_H) / 2;
    const tspans = n.lines
      .map((line, i) => `<tspan x="${f(n.x)}" y="${f(top + i * LINE_H)}">${escapeHtml(line)}</tspan>`)
      .join('');
    out.push(
      `<g class="node">` +
        `<rect x="${f(x)}" y="${f(y)}" width="${f(n.w)}" height="${f(n.h)}" rx="6" fill="none" stroke="currentColor" stroke-width="1.2"/>` +
        `<text text-anchor="middle" dominant-baseline="central">${tspans}</text>` +
        `</g>`,
    );
  }
  for (const e of layout.edges) {
    if (!e.label) continue;
    const m = midpoint(e.points);
    const shift = e.labelShift ?? { x: 0, y: 0 };
    out.push(edgeLabel(e.label, { x: m.x + shift.x, y: m.y + shift.y }));
  }
  for (const l of layout.selfLoops) {
    if (!l.label) continue;
    const n = layout.nodes[l.node];
    out.push(edgeLabel(l.label, { x: n.x + n.w / 2 + LOOP_SIZE, y: n.y }));
  }
  out.push('</svg>');
  return out.join('');
}
