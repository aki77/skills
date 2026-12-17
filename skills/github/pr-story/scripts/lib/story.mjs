import { NO_HUNK_LABELS, compareIds, hunkDigest, hunkIdString, hunkKey, indexHunks } from './diff.mjs';
import { findPaths, makePathLinker } from './paths.mjs';

export const MAX_TITLE = 48;
export const MAX_GLOSSARY = 5;
export const PLACED_FLOOR = 0.5;
export const RESERVED_CHAPTER_IDS = new Set(['overview', 'support']);
export const REASON_PREPLACED = 'ロックファイル（機械的な変更）';
export const REASON_AUTO_FILLED = '未分類';

export function truncateTitle(s) {
  const chars = Array.from(s);
  if (chars.length <= MAX_TITLE) return s;
  return chars.slice(0, MAX_TITLE - 3).join('') + '...';
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

export const DIAGRAM_DIRECTIONS = new Set(['TB', 'LR']);
export const MAX_DIAGRAM_NODES = 12;
export const MAX_NODE_LABEL = 40;
export const MAX_EDGE_LABEL = 20;
const NODE_ID = /^[A-Za-z0-9_-]+$/;

// 図（{direction, nodes, edges}）を検証・正規化する。
// 図がない（undefined / null / 空文字列）ときは null を返す。誤りは err に invalid_diagram で積み、null を返す
export function validateDiagram(raw, path, err) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return null;
  let failed = false;
  const fail = (message, sub = '') => {
    failed = true;
    err('invalid_diagram', message, { path: path + sub });
  };
  if (!isObject(raw)) {
    fail(`${path} は {direction, nodes, edges} のオブジェクトか null にする（mermaid の文字列は使えない）`);
    return null;
  }
  const direction = typeof raw.direction === 'string' ? raw.direction.trim() : raw.direction;
  if (!DIAGRAM_DIRECTIONS.has(direction)) fail(`${path}.direction は "TB" か "LR" にする`, '.direction');

  const nodes = [];
  const ids = new Set();
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0 || raw.nodes.length > MAX_DIAGRAM_NODES) {
    fail(`${path}.nodes は 1〜${MAX_DIAGRAM_NODES} 個の {id, label} の配列にする`, '.nodes');
  } else {
    raw.nodes.forEach((n, i) => {
      const sub = `.nodes[${i}]`;
      if (!isObject(n)) {
        fail(`${path}${sub} は {id, label} のオブジェクトにする`, sub);
        return;
      }
      const id = typeof n.id === 'string' ? n.id.trim() : '';
      if (!NODE_ID.test(id)) {
        fail(`${path}${sub}.id は [A-Za-z0-9_-]+ にする`, `${sub}.id`);
      } else if (ids.has(id)) {
        fail(`${path}${sub}.id "${id}" が重複している`, `${sub}.id`);
      } else {
        ids.add(id);
      }
      const label = typeof n.label === 'string' ? n.label.trim() : '';
      if (label === '' || Array.from(label).length > MAX_NODE_LABEL) {
        fail(`${path}${sub}.label は空でない ${MAX_NODE_LABEL} 字以内の文字列にする`, `${sub}.label`);
      }
      nodes.push({ id, label });
    });
  }

  const edges = [];
  if (raw.edges !== undefined && raw.edges !== null && !Array.isArray(raw.edges)) {
    fail(`${path}.edges は {from, to, label} の配列にする`, '.edges');
  } else {
    (raw.edges ?? []).forEach((e, i) => {
      const sub = `.edges[${i}]`;
      if (!isObject(e)) {
        fail(`${path}${sub} は {from, to, label} のオブジェクトにする`, sub);
        return;
      }
      const from = typeof e.from === 'string' ? e.from.trim() : '';
      const to = typeof e.to === 'string' ? e.to.trim() : '';
      for (const [key, v] of [['from', from], ['to', to]]) {
        if (!ids.has(v)) fail(`${path}${sub}.${key} は nodes にある id にする`, `${sub}.${key}`);
      }
      let label = '';
      if (e.label !== undefined && e.label !== null) {
        if (typeof e.label !== 'string' || Array.from(e.label.trim()).length > MAX_EDGE_LABEL) {
          fail(`${path}${sub}.label は ${MAX_EDGE_LABEL} 字以内の文字列にする`, `${sub}.label`);
        } else {
          label = e.label.trim();
        }
      }
      edges.push({ from, to, label });
    });
  }
  if (failed) return null;
  return { direction, nodes, edges };
}

function stringList(v) {
  return Array.isArray(v) ? v.filter(nonEmptyString).map((s) => s.trim()) : null;
}

// story.json を prep の索引に照らして検証・正規化する。
// 誤りは最初の 1 件で止めず全種類を集めて返す（Claude が 1 回で直せるように）。
// tree は { paths, truncated }。paths は head のツリーにあるファイルパスの一覧（散文中のパスがリンクになるかの判定に使う）。
// truncated はツリーが取れなかった・一部しか取れなかったことを示す
export function validateStory(story, prep, { tree = {} } = {}) {
  const treeTruncated = tree.truncated === true;
  const errors = [];
  const warnings = [];
  const err = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  const warn = (code, message, extra = {}) => warnings.push({ code, message, ...extra });

  const indexed = indexHunks(prep.hunks);
  const preplacedKeys = new Set((prep.preplaced ?? []).map((r) => hunkKey(r.file_path, r.old_start)));

  if (!isObject(story)) {
    err('invalid_story', 'story.json のトップレベルはオブジェクトにする');
    return result(false, errors, warnings, null, null);
  }

  // prologue
  const p = isObject(story.prologue) ? story.prologue : null;
  if (!p) err('invalid_prologue', 'prologue がない', { path: 'prologue' });
  const prologue = {};
  if (p) {
    for (const key of ['title', 'overview']) {
      if (!nonEmptyString(p[key])) err('invalid_prologue', `prologue.${key} は空でない文字列にする`, { path: `prologue.${key}` });
    }
    for (const key of ['key_changes', 'risks']) {
      const list = stringList(p[key]);
      if (!list || list.length === 0) err('invalid_prologue', `prologue.${key} は空でない文字列を 1 つ以上含む配列にする`, { path: `prologue.${key}` });
    }
    prologue.title = nonEmptyString(p.title) ? truncateTitle(p.title.trim()) : '';
    prologue.overview = nonEmptyString(p.overview) ? p.overview.trim() : '';
    prologue.key_changes = stringList(p.key_changes) ?? [];
    prologue.risks = stringList(p.risks) ?? [];
    prologue.diagram = validateDiagram(p.diagram, 'prologue.diagram', err);

    const m = isObject(p.motivation) ? p.motivation : null;
    prologue.motivation = {};
    for (const key of ['problem', 'approach', 'rationale']) {
      if (!m || !nonEmptyString(m[key])) {
        err('invalid_motivation', `prologue.motivation.${key} は空でない文字列にする（根拠がなければ「記載なし」）`, { path: `prologue.motivation.${key}` });
      }
      prologue.motivation[key] = m && nonEmptyString(m[key]) ? m[key].trim() : '';
    }

    if (p.impact !== undefined && !Array.isArray(p.impact)) {
      err('invalid_impact', 'prologue.impact は文字列の配列にする', { path: 'prologue.impact' });
    }
    prologue.impact = stringList(p.impact) ?? [];

    let glossary = [];
    if (p.glossary !== undefined) {
      if (!Array.isArray(p.glossary)) {
        err('invalid_glossary', 'prologue.glossary は {term, description} の配列にする', { path: 'prologue.glossary' });
      } else {
        p.glossary.forEach((g, i) => {
          if (!isObject(g) || !nonEmptyString(g.term) || !nonEmptyString(g.description)) {
            err('invalid_glossary', `prologue.glossary[${i}] は term と description を持つオブジェクトにする`, { path: `prologue.glossary[${i}]` });
          } else {
            glossary.push({ term: g.term.trim(), description: g.description.trim() });
          }
        });
      }
    }
    if (glossary.length > MAX_GLOSSARY) {
      warn('glossary_truncated', `glossary が ${glossary.length} 件あったので先頭 ${MAX_GLOSSARY} 件に切り詰めた`);
      glossary = glossary.slice(0, MAX_GLOSSARY);
    }
    prologue.glossary = glossary;
  }

  // 参照の収集
  const occurrences = new Map(); // key -> {ref, locations}
  const unknown = new Map();
  const removedPreplaced = new Map();

  function normalizeRefs(refs, where) {
    if (!Array.isArray(refs)) {
      err('invalid_ref', `${where}.hunk_refs は配列にする`, { path: `${where}.hunk_refs` });
      return [];
    }
    const out = [];
    refs.forEach((r, i) => {
      const loc = `${where}.hunk_refs[${i}]`;
      let oldStart = r?.old_start;
      if (typeof oldStart === 'string' && /^\d+$/.test(oldStart)) {
        warn('old_start_coerced', `${loc}.old_start が文字列だったので数値として扱った`, { path: loc });
        oldStart = Number(oldStart);
      }
      if (!isObject(r) || !nonEmptyString(r.file_path) || !Number.isInteger(oldStart) || oldStart < 0) {
        err('invalid_ref', `${loc} は {file_path: 文字列, old_start: 0 以上の整数} にする`, { path: loc, value: r ?? null });
        return;
      }
      const ref = { file_path: r.file_path, old_start: oldStart };
      const key = hunkKey(ref.file_path, ref.old_start);
      if (preplacedKeys.has(key)) {
        if (!removedPreplaced.has(key)) removedPreplaced.set(key, { ...ref, locations: [] });
        removedPreplaced.get(key).locations.push(loc);
        return;
      }
      if (!indexed.has(key)) {
        if (!unknown.has(key)) unknown.set(key, { ...ref, locations: [] });
        unknown.get(key).locations.push(loc);
        return;
      }
      if (!occurrences.has(key)) occurrences.set(key, { ...ref, locations: [] });
      occurrences.get(key).locations.push(loc);
      out.push(ref);
    });
    return out;
  }

  // chapters
  const chapters = [];
  if (!Array.isArray(story.chapters)) {
    err('invalid_chapter', 'chapters は配列にする', { path: 'chapters' });
  } else {
    const seenIds = new Set();
    story.chapters.forEach((c, i) => {
      const where = `chapters[${i}]`;
      if (!isObject(c)) {
        err('invalid_chapter', `${where} はオブジェクトにする`, { path: where });
        return;
      }
      const id = c.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id) || RESERVED_CHAPTER_IDS.has(id)) {
        err('invalid_chapter_id', `${where}.id は [A-Za-z0-9_-]+ で、overview と support 以外にする`, { path: `${where}.id`, value: id ?? null });
      } else if (seenIds.has(id)) {
        err('duplicate_chapter_id', `${where}.id "${id}" が重複している`, { path: `${where}.id`, value: id });
      } else {
        seenIds.add(id);
      }
      if (!nonEmptyString(c.title)) err('invalid_chapter', `${where}.title は空でない文字列にする`, { path: `${where}.title` });
      const label = typeof id === 'string' ? `chapters[${i}](id=${id})` : where;
      const refs = normalizeRefs(c.hunk_refs, label);
      const diagram = validateDiagram(c.diagram, `${label}.diagram`, err);
      chapters.push({
        id: typeof id === 'string' ? id : '',
        title: nonEmptyString(c.title) ? truncateTitle(c.title.trim()) : '',
        summary: typeof c.summary === 'string' ? c.summary.trim() : '',
        hunk_refs: refs,
        diagram,
      });
    });
  }

  // support
  const support = [];
  if (story.support !== undefined && !Array.isArray(story.support)) {
    err('invalid_support', 'support は配列にする', { path: 'support' });
  } else {
    (story.support ?? []).forEach((s, i) => {
      const where = `support[${i}]`;
      if (!isObject(s)) {
        err('invalid_support', `${where} はオブジェクトにする`, { path: where });
        return;
      }
      const refs = normalizeRefs(s.hunk_refs, where);
      if (refs.length > 0) support.push({ hunk_refs: refs, reason: typeof s.reason === 'string' ? s.reason.trim() : '' });
    });
  }

  if (removedPreplaced.size > 0) {
    warn('preplaced_ref_removed', 'ロックファイルの hunk は配置済みなので story.json 側の参照を取り除いた', {
      refs: [...removedPreplaced.values()].sort(compareIds).map(withId),
    });
  }
  if (unknown.size > 0) {
    err('unknown_refs', 'prep.txt の hunk 一覧にない参照がある。file_path と old_start を prep.txt の見出しどおりに直す', {
      refs: [...unknown.values()].sort(compareIds).map(withId),
    });
  }
  const duplicated = [...occurrences.values()].filter((o) => o.locations.length > 1).sort(compareIds);
  if (duplicated.length > 0) {
    err('duplicate_refs', '同じ hunk を複数の箇所に配置している。どれか 1 か所だけに残す', { refs: duplicated.map(withId) });
  }

  // 配置率（preplaced を配置済みとして数える）
  const total = prep.hunks.length;
  const placedKeys = new Set([...occurrences.keys(), ...preplacedKeys]);
  const missing = prep.hunks
    .filter((h) => !placedKeys.has(hunkKey(h.file_path, h.old_start)))
    .map((h) => ({ file_path: h.file_path, old_start: h.old_start }))
    .sort(compareIds);
  const placed = total - missing.length;
  const ratio = total === 0 ? 1 : placed / total;
  const coverage = { indexed: total, placed, preplaced: preplacedKeys.size, auto_filled: 0, ratio: Math.round(ratio * 1000) / 1000 };

  if (missing.length > 0 && ratio < PLACED_FLOOR) {
    err('below_floor', `配置した hunk が ${placed}/${total} で半分に満たない。未配置の hunk を章か support に入れる`, { refs: missing.map(withId) });
  }

  for (const c of chapters) {
    if (c.hunk_refs.length === 0) warn('empty_chapter', `章 "${c.id}" に hunk がない`, { path: `chapters(id=${c.id})` });
  }

  if (errors.length > 0) return result(false, errors, warnings, coverage, null);

  if (preplacedKeys.size > 0) {
    support.push({ hunk_refs: [...prep.preplaced].map(({ file_path, old_start }) => ({ file_path, old_start })).sort(compareIds), reason: REASON_PREPLACED });
  }
  if (missing.length > 0) {
    support.push({ hunk_refs: missing, reason: REASON_AUTO_FILLED });
    coverage.auto_filled = missing.length;
    warn('auto_filled', `未配置の hunk ${missing.length} 件を support（${REASON_AUTO_FILLED}）に補填した`, { refs: missing.map(withId) });
  }

  const unlinked = findUnlinkedPaths({ prologue, chapters, support }, makePathLinker(prep, tree));
  if (unlinked.length > 0) {
    const message = treeTruncated
      ? 'PR の差分にないパスはリンクにしなかった。head のファイル一覧を取得できなかった（または一部だけだった）ため、実在するパスも含まれうる。明らかな打ち間違いだけ直す'
      : 'PR の差分にも head のツリーにもないパスはリンクにしなかった。打ち間違いなら直して再実行する';
    warn('unlinked_paths', message, { paths: unlinked, ...(treeTruncated ? { tree_truncated: true } : {}) });
  }

  return result(true, errors, warnings, coverage, { prologue, chapters, support });
}

// render でリンク化する散文（見出し・用語・図は除く）を、場所の名前と組で列挙する。
// render.mjs の build が prose / line（リンク化あり）を使うフィールドと対応させること。片方を変えたらもう片方も変える
function proseFields(story) {
  const p = story.prologue;
  return [
    ['prologue.overview', p.overview],
    ...['problem', 'approach', 'rationale'].map((k) => [`prologue.motivation.${k}`, p.motivation[k]]),
    ...p.key_changes.map((s, i) => [`prologue.key_changes[${i}]`, s]),
    ...p.risks.map((s, i) => [`prologue.risks[${i}]`, s]),
    ...p.impact.map((s, i) => [`prologue.impact[${i}]`, s]),
    ...p.glossary.map((g, i) => [`prologue.glossary[${i}].description`, g.description]),
    ...story.chapters.map((c) => [`chapters(id=${c.id}).summary`, c.summary]),
    ...story.support.map((s, i) => [`support[${i}].reason`, s.reason]),
  ];
}

// リンクにならないパスを {path, locations} の形で集める
function findUnlinkedPaths(story, linkPath) {
  const unlinked = new Map();
  for (const [loc, text] of proseFields(story)) {
    for (const path of findPaths(text)) {
      if (linkPath(path)) continue;
      if (!unlinked.has(path)) unlinked.set(path, { path, locations: [] });
      unlinked.get(path).locations.push(loc);
    }
  }
  return [...unlinked.values()];
}

function withId(r) {
  return { id: hunkIdString(r.file_path, r.old_start), ...r };
}

function result(ok, errors, warnings, coverage, story) {
  return { ok, errors, warnings, coverage, story };
}

const PREVIOUS_MARKS = { changed: '[前回から変更]', new: '[前回なし]' };

// 配置済み（ロックファイル）の hunk の ID 文字列の集合
function preplacedIds(prep) {
  return new Set(prep.preplaced.map((r) => hunkIdString(r.file_path, r.old_start)));
}

// 前回の隠しデータの hunk_digests（readStoryData で整形済み）と現在の hunk を比べる。digests が使えなければ null（推測しない）
// 配置済み（ロックファイル）の hunk は印も件数も対象外。removed は前回の全 ID のうち今回ないもの
// （前回の support にロックファイルの参照が残っていることがあるので、ロックファイルも含める）
// marks は変更・新規の hunk の ID → 印（同じ hunk は載せない）
export function classifyHunks(prep, digests) {
  if (!digests) return null;
  const preplaced = preplacedIds(prep);
  const marks = new Map();
  const counts = { changed: 0, new: 0, removed: 0, unchanged: 0 };
  const currentIds = new Set();
  for (const h of prep.hunks) {
    const id = hunkIdString(h.file_path, h.old_start);
    currentIds.add(id);
    if (preplaced.has(id)) continue;
    const s = !Object.hasOwn(digests, id) ? 'new' : digests[id] === hunkDigest(h) ? 'unchanged' : 'changed';
    counts[s]++;
    if (s !== 'unchanged') marks.set(id, PREVIOUS_MARKS[s]);
  }
  const removed = Object.keys(digests)
    .filter((id) => !currentIds.has(id))
    .sort();
  counts.removed = removed.length;
  return { marks, removed, counts };
}

// Claude が読むための prep.txt を組み立てる。previous は classifyHunks の結果（比較できなければ null）
export function buildPrepText(prep, previous = null) {
  const out = [];
  out.push('=== PR ===');
  out.push(`url: ${prep.url}`);
  out.push(`title: ${prep.title}`);
  out.push(`base: ${prep.base_ref} (${prep.base})`);
  out.push(`head: ${prep.head_ref} (${prep.head})`);
  out.push(`hunks: ${prep.hunks.length}（うち配置済み ${prep.preplaced.length}）`);
  const c = previous?.counts;
  out.push(c ? `前回との比較: 変更 ${c.changed} / 新規 ${c.new} / 削除 ${c.removed} / 同じ ${c.unchanged}` : '前回との比較: なし');
  out.push('');
  out.push('=== BODY ===');
  out.push(prep.body && prep.body.trim() ? prep.body.replace(/\r\n/g, '\n').trimEnd() : '（本文なし）');
  out.push('');
  if (prep.commits.length > 0) {
    out.push('=== COMMITS ===');
    for (const c of prep.commits) {
      out.push(`${c.oid.slice(0, 7)} ${c.headline}`);
      if (c.body && c.body.trim()) out.push(...c.body.replace(/\r\n/g, '\n').trimEnd().split('\n').map((l) => `    ${l}`));
    }
    out.push('');
  }
  if (prep.files_without_hunks.length > 0) {
    out.push('=== FILES WITHOUT HUNKS ===');
    out.push('# hunk がないファイル。補助的な変更欄にファイル単位のリンクで自動的に載るので story.json には書かない');
    for (const f of prep.files_without_hunks) {
      const from = f.status === 'renamed' && f.old_path !== f.file_path ? ` ← ${f.old_path}` : '';
      out.push(`${f.file_path}${from} [${NO_HUNK_LABELS[f.reason] ?? f.reason}]`);
    }
    out.push('');
  }
  if (prep.preplaced.length > 0) {
    out.push('=== PREPLACED ===');
    out.push('# ロックファイルの hunk。support に配置済みなので story.json に書かない（本文は省略）');
    for (const r of prep.preplaced) out.push(`--- ${hunkIdString(r.file_path, r.old_start)} [preplaced]`);
    out.push('');
  }
  if (previous && previous.removed.length > 0) {
    out.push('=== REMOVED SINCE PREVIOUS ===');
    out.push('# 前回の story にあって今回の diff にない hunk。previous-story.json の章・support に残っていれば取り除く');
    for (const id of previous.removed) out.push(`--- ${id}`);
    out.push('');
  }
  out.push('=== HUNKS ===');
  out.push('# 各 hunk は見出しの (file_path, old_start) で参照する。全 hunk を章か support にちょうど 1 回入れる');
  if (previous) out.push('# 見出しの [前回から変更] は前回と同じ位置で中身が変わった hunk、[前回なし] は前回なかった hunk。印のない hunk は前回と同じ');
  const preplaced = preplacedIds(prep);
  for (const h of prep.hunks) {
    const id = hunkIdString(h.file_path, h.old_start);
    if (preplaced.has(id)) continue;
    const mark = previous?.marks.get(id);
    out.push(`--- ${id} [${h.status}]${mark ? ` ${mark}` : ''}`);
    out.push(h.header);
    if (h.body) out.push(h.body.replace(/\n$/, ''));
    out.push('');
  }
  return out.join('\n') + '\n';
}
