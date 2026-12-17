import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutDiagram, renderDiagramSvg, textWidth, wrapLabel } from '../scripts/lib/svg.mjs';

const node = (id, label = id) => ({ id, label });
const edge = (from, to, label = '') => ({ from, to, label });
const rankOf = (layout) => Object.fromEntries(layout.nodes.map((n) => [n.id, n.rank]));

test('段は入次数 0 のノードからの最長路で決める', () => {
  const layout = layoutDiagram({
    direction: 'TB',
    nodes: ['a', 'b', 'c', 'd', 'e'].map((id) => node(id)),
    edges: [edge('a', 'b'), edge('b', 'c'), edge('a', 'c'), edge('c', 'd')],
  });
  assert.deepEqual(rankOf(layout), { a: 0, b: 1, c: 2, d: 3, e: 0 });
});

test('循環があっても止まらず、全ノードとエッジを描き、矢印は本来の向きを保つ', () => {
  const diagram = {
    direction: 'TB',
    nodes: [node('a'), node('b'), node('c')],
    edges: [edge('a', 'b'), edge('b', 'c'), edge('c', 'a', '戻る'), edge('c', 'c', '自分')],
  };
  const layout = layoutDiagram(diagram);
  assert.deepEqual(rankOf(layout), { a: 0, b: 1, c: 2 });
  const back = layout.edges.find((e) => e.label === '戻る');
  assert.equal(back.reversed, true);
  // c（下の段）から a（上の段）へ向かう: 始点のほうが下にある
  assert.ok(back.points[0].y > back.points.at(-1).y);
  assert.equal(layout.selfLoops.length, 1);

  const svg = renderDiagramSvg(diagram);
  assert.equal((svg.match(/<g class="node">/g) ?? []).length, 3);
  assert.equal((svg.match(/<path class="edge"/g) ?? []).length, 4);
  assert.ok(svg.includes('>戻る</text>'));
});

test('段をまたぐエッジは中継点を通る折れ線になる', () => {
  const layout = layoutDiagram({
    direction: 'LR',
    nodes: [node('a'), node('b'), node('c'), node('d')],
    edges: [edge('a', 'b'), edge('b', 'c'), edge('c', 'd'), edge('a', 'd')],
  });
  const long = layout.edges.find((e) => e.from === 0 && e.to === 3);
  assert.equal(long.points.length, 4); // 始点・段 1 と段 2 の中継点・終点
});

test('すべての文字列をエスケープする', () => {
  const svg = renderDiagramSvg({
    direction: 'LR',
    nodes: [node('a', '<script>alert("x")</script>'), node('b', "it's & co")],
    edges: [edge('a', 'b', '<b>')],
  });
  assert.ok(!svg.includes('<script'));
  assert.ok(!svg.includes('<b>'));
  assert.ok(svg.includes('&lt;script&gt;'));
  assert.ok(svg.includes('it&#39;s &amp; co'));
  assert.ok(svg.includes('&quot;x&quot;'));
  assert.ok(svg.includes('&lt;b&gt;'));
});

test('同じ入力からは同じ出力になる', () => {
  const make = () => ({
    direction: 'TB',
    nodes: [node('x', '入力'), node('y', 'parse'), node('z', '出力')],
    edges: [edge('x', 'y', 'raw'), edge('y', 'z'), edge('z', 'x')],
  });
  assert.equal(renderDiagramSvg(make()), renderDiagramSvg(make()));
  // marker の id は図の内容から決まり、図が違えば変わる。idPrefix を渡せばそれを使う
  const id = (svg) => svg.match(/<marker id="([^"]+)"/)[1];
  const other = make();
  other.nodes[0].label = '別の入力';
  assert.notEqual(id(renderDiagramSvg(make())), id(renderDiagramSvg(other)));
  assert.equal(id(renderDiagramSvg(make(), { idPrefix: 'ch1' })), 'ch1-arrow');
  assert.ok(renderDiagramSvg(make(), { idPrefix: 'ch1' }).includes('url(#ch1-arrow)'));
});

test('TB は段が縦に、LR は段が横に並ぶ', () => {
  const base = { nodes: [node('a'), node('b'), node('c')], edges: [edge('a', 'b'), edge('b', 'c')] };
  const tb = layoutDiagram({ ...base, direction: 'TB' });
  const lr = layoutDiagram({ ...base, direction: 'LR' });
  const [ta, tb2, tc] = tb.nodes;
  assert.ok(ta.y < tb2.y && tb2.y < tc.y);
  assert.equal(ta.x, tc.x);
  const [la, lb, lc] = lr.nodes;
  assert.ok(la.x < lb.x && lb.x < lc.x);
  assert.equal(la.y, lc.y);
  assert.ok(lr.width > lr.height);
  assert.ok(tb.height > tb.width);
});

test('null や空の図は空文字列、SVG は viewBox と role と title を持つ', () => {
  assert.equal(renderDiagramSvg(null), '');
  assert.equal(renderDiagramSvg(undefined), '');
  assert.equal(renderDiagramSvg({ direction: 'LR', nodes: [], edges: [] }), '');
  const svg = renderDiagramSvg({ direction: 'LR', nodes: [node('a', '単独')], edges: [] });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 (\d+) (\d+)" width="\1" height="\2"[^>]*role="img"[^>]*aria-label="図: 単独"/);
  assert.ok(svg.includes('<title>図: 単独</title>'));
  assert.ok(svg.endsWith('</svg>'));
});

test('ラベルは全角 1em・半角 0.6em で見積もり、2 行までに折り返す', () => {
  assert.equal(textWidth('あa', 10), 16);
  assert.deepEqual(wrapLabel('短い'), ['短い']);
  const two = wrapLabel('あ'.repeat(20));
  assert.equal(two.length, 2);
  const three = wrapLabel('あ'.repeat(40));
  assert.equal(three.length, 2);
  assert.ok(three[1].endsWith('…'));
  // 半角の単語は空白で折り返す
  const words = wrapLabel('render the story html into an artifact page now');
  assert.ok(words.length === 2 && !words[0].endsWith(' '));
  assert.ok(words.every((l) => textWidth(l) <= 196));
});

test('見た目は class とプレゼンテーション属性で持ち、要素ごとの style や CSS 変数を書かない', () => {
  const svg = renderDiagramSvg({
    direction: 'TB',
    nodes: [node('a'), node('b')],
    edges: [edge('a', 'b', 'x'), edge('b', 'b', 'loop')],
  });
  assert.ok(!svg.includes('style='));
  assert.ok(!svg.includes('var(--'));
  assert.match(svg, /^<svg [^>]*class="diagram-svg"[^>]*fill="currentColor"/);
  for (const cls of ['node', 'edge', 'arrow', 'edge-label']) assert.ok(svg.includes(`class="${cls}"`), cls);
  // 線は CSS がなくても currentColor で見える
  assert.match(svg, /<path class="edge" d="[^"]+" fill="none" stroke="currentColor"/);
});

// 点 p が箱 n の縁の上にあるか
const onBorder = (n, p) => {
  const dx = Math.abs(p.x - n.x) - n.w / 2;
  const dy = Math.abs(p.y - n.y) - n.h / 2;
  return (Math.abs(dx) < 0.01 && dy <= 0.01) || (Math.abs(dy) < 0.01 && dx <= 0.01);
};

test('往復のエッジは左右にずらしたうえで、両端を箱の縁に接させる', () => {
  for (const direction of ['LR', 'TB']) {
    const layout = layoutDiagram({
      direction,
      // c は a と b の間に置かれ、a ⇄ c は斜めの線になる
      nodes: [node('a', '書く'), node('b', '別の入力'), node('c', '検証する')],
      edges: [edge('a', 'c'), edge('c', 'a', 'エラー'), edge('b', 'c')],
    });
    const [go, back] = layout.edges;
    assert.ok(go.points[0].x !== go.points.at(-1).x && go.points[0].y !== go.points.at(-1).y, `${direction} 斜め`);
    assert.notDeepEqual(go.points[0], back.points.at(-1), direction);
    for (const e of layout.edges) {
      assert.ok(onBorder(layout.nodes[e.from], e.points[0]), `${direction} 始点`);
      assert.ok(onBorder(layout.nodes[e.to], e.points.at(-1)), `${direction} 終点`);
    }
  }
});

test('自己ループの張り出しは同じ段の隣のノードと重ならない', () => {
  const layout = layoutDiagram({
    direction: 'TB',
    nodes: [node('root'), node('a', 'ループする'), node('b', '隣')],
    edges: [edge('root', 'a'), edge('root', 'b'), edge('a', 'a', 'もう一度やり直す')],
  });
  const [, a, b] = layout.nodes;
  assert.equal(a.rank, b.rank);
  const [left, right] = a.x < b.x ? [a, b] : [b, a];
  const loopRight = a.x + a.w / 2 + 28 + (textWidth('もう一度やり直す', 12) + 8) / 2;
  if (left === a) assert.ok(loopRight <= right.x - right.w / 2, 'ループが右隣に食い込む');
  assert.ok(loopRight <= layout.width, 'ループが図の外にはみ出す');

  // LR では段の右側に張り出すので、次の段と重ならない
  const lr = layoutDiagram({
    direction: 'LR',
    nodes: [node('a', 'ループする'), node('b', '次')],
    edges: [edge('a', 'b'), edge('a', 'a', 'もう一度やり直す')],
  });
  const reach = lr.nodes[0].x + lr.nodes[0].w / 2 + 28 + (textWidth('もう一度やり直す', 12) + 8) / 2;
  assert.ok(reach < lr.nodes[1].x - lr.nodes[1].w / 2);
});

test('自己ループがあっても、1 本道の段はまっすぐ揃う', () => {
  const layout = layoutDiagram({
    direction: 'TB',
    nodes: [node('a'), node('b', 'ループ'), node('c')],
    edges: [edge('a', 'b'), edge('b', 'c'), edge('b', 'b', 'again')],
  });
  const [a, b, c] = layout.nodes;
  assert.equal(a.x, b.x);
  assert.equal(b.x, c.x);
  assert.ok(b.x + b.w / 2 + 28 <= layout.width);
});
