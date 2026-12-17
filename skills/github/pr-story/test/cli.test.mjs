import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CommandError, createGitHub, findStoryArtifact, parsePrSpec, parsePublishOutput } from '../scripts/lib/github.mjs';
import { dataLine, markerLine } from '../scripts/lib/render.mjs';
import { run } from '../scripts/pr-story.mjs';
import { hunkDigests } from '../scripts/lib/diff.mjs';
import { fixture, prepFrom, validStory } from './helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/pr-story.mjs', import.meta.url));
const HEAD = 'a'.repeat(40);
const PR_JSON = {
  number: 7,
  url: 'https://github.com/octo/demo/pull/7',
  title: 'サンプル PR',
  body: '本文',
  headRefOid: HEAD,
  baseRefOid: 'b'.repeat(40),
  baseRefName: 'main',
  headRefName: 'feature',
  commits: [{ oid: 'c'.repeat(40), messageHeadline: 'feat: x', messageBody: '' }],
};

// gh / git の偽物。呼び出しを記録し、応答は opts で差し替える
function fakeExec(opts = {}) {
  const calls = [];
  const exec = (cmd, args, { input } = {}) => {
    calls.push({ cmd, args, input });
    const j = (v) => Buffer.from(JSON.stringify(v));
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      if (args.includes('headRefOid') && args.at(-1) === 'headRefOid') return j({ headRefOid: opts.currentHead ?? HEAD });
      if (opts.noPr) throw new CommandError('gh pr view が失敗した: no pull requests found', { stderr: 'no pull requests found' });
      return j(PR_JSON);
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'diff') {
      if (opts.ghDiffFails) throw new CommandError('gh pr diff が失敗した: HTTP 406');
      return fixture('basic.diff');
    }
    if (cmd === 'git') {
      if (opts.gitFails) throw new CommandError('git が失敗した');
      if (args[0] === 'merge-base') return Buffer.from('d'.repeat(40) + '\n');
      if (args.includes('diff')) return fixture('basic.diff');
      return Buffer.alloc(0);
    }
    if (cmd === 'gh' && args[0] === 'api' && args.some((a) => a.includes('/git/trees/'))) {
      if (opts.treeFails) throw new CommandError('gh api が失敗した: HTTP 404');
      return j({ truncated: false, tree: [{ path: 'app', type: 'tree' }, { path: 'app/components/x.rb', type: 'blob' }] });
    }
    if (cmd === 'gh' && args[0] === 'api' && args[1] === 'user') return Buffer.from(`${opts.login ?? 'me'}\n`);
    if (cmd === 'gh' && args[0] === 'pr-artifact') {
      if (opts.noExtension) {
        const stderr = 'unknown command "pr-artifact" for "gh"';
        throw new CommandError(`gh pr-artifact list が失敗した: ${stderr}`, { stderr, status: 1 });
      }
      // 一覧は本文を含まない。本文は view で 1 件ずつ返す
      if (args[1] === 'list') return j((opts.artifacts ?? []).map(({ body, ...rest }) => rest));
      if (args[1] === 'view') {
        const found = (opts.artifacts ?? []).find((a) => args[2] === PR_JSON.url && String(a.number) === args[3]);
        if (!found || args.at(-2) !== '--json' || args.at(-1) !== 'body') throw new CommandError(`gh pr-artifact view が失敗した: ${args.join(' ')}`);
        return j({ body: found.body });
      }
      if (args[1] === 'publish') {
        if (opts.publishFails) throw new CommandError('gh pr-artifact publish が失敗した: HTTP 403', { status: 1 });
        const existing = findStoryArtifact(opts.artifacts ?? [], opts.login ?? 'me');
        const status = existing ? 'updated' : 'created';
        const number = existing ? existing.number : 42;
        return Buffer.from(`${status}\t${number}\tpr-story\t${args[args.indexOf('--body-file') + 1]}\t\n`);
      }
    }
    throw new Error(`想定外の呼び出し: ${cmd} ${args.join(' ')}`);
  };
  return { exec, calls };
}

async function runCli(argv, opts = {}, tmp = mkdtempSync(join(tmpdir(), 'pr-story-test-'))) {
  const fake = fakeExec(opts);
  let out = '';
  let err = '';
  const code = await run(argv, { gh: createGitHub(fake.exec), tmpdir: tmp, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, json: out ? JSON.parse(out) : null, err, calls: fake.calls, tmp };
}

async function prepared(opts = {}) {
  const r = await runCli(['prep', '7'], opts);
  assert.equal(r.code, 0, r.err);
  return r;
}

test('PR 引数は番号・URL・省略に対応し、それ以外は使い方の誤り', async () => {
  assert.deepEqual(parsePrSpec(undefined), { arg: null });
  assert.deepEqual(parsePrSpec('12'), { arg: '12' });
  assert.deepEqual(parsePrSpec('https://github.com/o/r/pull/12/files'), { arg: 'https://github.com/o/r/pull/12' });
  const r = await runCli(['check', 'feature-branch']);
  assert.equal(r.code, 2);
  assert.match(r.err, /PR 番号または PR URL/);
  const none = await runCli(['check']);
  assert.deepEqual(none.calls[0].args, ['pr', 'view', '--json', 'number,url,title,body,headRefOid,baseRefOid,baseRefName,headRefName,commits']);
  assert.equal(none.code, 0);
});

test('現在のブランチに PR がなければ exit 3', async () => {
  const r = await runCli(['check'], { noPr: true });
  assert.equal(r.code, 3);
  assert.match(r.err, /現在のブランチに紐づく PR が見つからない/);
});

test('サブコマンドや引数の誤りは exit 2', async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(['unknown'])).code, 2);
  assert.equal((await runCli(['validate'])).code, 2);
  assert.equal((await runCli(['validate', '--dir', '/nonexistent-dir'])).code, 2);
  assert.equal((await runCli(['prep', '1', '2'])).code, 2);
  assert.equal((await runCli(['render', '--bogus'])).code, 2);
});

const artifact = (fp, { number = 3, commitOid = HEAD, creator = { login: 'me' }, body } = {}) => ({
  number,
  name: 'pr-story',
  type: 'embedded_html',
  creator,
  commitOid,
  url: `https://github.com/octo/demo/pull/7/artifacts/${number}`,
  body: body ?? `${markerLine(HEAD, fp)}\n<!DOCTYPE html>\n本文`,
});

test('check は absent / fresh / regenerate を返す', async () => {
  const absent = await runCli(['check', '7']);
  assert.equal(absent.json.status, 'absent');
  assert.equal(absent.json.artifact_url, null);
  assert.equal(absent.json.head, HEAD);
  const fp = absent.json.fingerprint;
  assert.ok(absent.calls.some((c) => c.args.join(' ') === 'pr-artifact list https://github.com/octo/demo/pull/7 --commit all --type embedded_html --json number,name,type,creator,commitOid,url'));
  assert.ok(!absent.calls.some((c) => c.args[0] === 'pr-artifact' && c.args[1] === 'view'));
  assert.ok(absent.calls.some((c) => c.args.join(' ') === 'api user --jq .login'));

  // 他人のもの・別名のものは無視し、自分の pr-story のうち number が最大のものを使う
  const others = [
    { ...artifact(fp, { number: 9, creator: { login: 'someone' } }) },
    { ...artifact(fp, { number: 8 }), name: 'other' },
  ];
  const fresh = await runCli(['check', '7'], { artifacts: [artifact('0'.repeat(64), { number: 1 }), artifact(fp, { number: 2, creator: 'me' }), ...others] });
  assert.deepEqual(fresh.json, { status: 'fresh', artifact_url: 'https://github.com/octo/demo/pull/7/artifacts/2', head: HEAD, fingerprint: fp });
  // 本文は選んだ 1 件だけ取る
  const views = fresh.calls.filter((c) => c.args[0] === 'pr-artifact' && c.args[1] === 'view');
  assert.deepEqual(views.map((c) => c.args), [['pr-artifact', 'view', 'https://github.com/octo/demo/pull/7', '2', '--json', 'body']]);

  const regen = await runCli(['check', '7'], { artifacts: [artifact('0'.repeat(64), { number: 3 })] });
  assert.equal(regen.json.status, 'regenerate');
  assert.equal(regen.json.artifact_url, 'https://github.com/octo/demo/pull/7/artifacts/3');

  // fingerprint が同じでも、版のコミットが現在の head と違えば作り直す
  const moved = await runCli(['check', '7'], { artifacts: [artifact(fp, { commitOid: 'f'.repeat(40) })] });
  assert.equal(moved.json.status, 'regenerate');

  const noMarker = await runCli(['check', '7'], { artifacts: [artifact(fp, { body: '<p>手で書いた</p>' })] });
  assert.equal(noMarker.json.status, 'regenerate');
});

test('gh pr-artifact 拡張がなければ導入方法を案内して exit 3', async () => {
  const r = await runCli(['check', '7'], { noExtension: true });
  assert.equal(r.code, 3);
  assert.equal(r.json, null);
  assert.match(r.err, /gh extension install github\/gh-pr-artifact/);
});

test('gh pr diff が失敗したら git diff に切り替え、両方だめなら exit 3', async () => {
  const r = await runCli(['check', '7'], { ghDiffFails: true });
  assert.equal(r.code, 0);
  const diffCall = r.calls.find((c) => c.cmd === 'git' && c.args.includes('diff'));
  assert.deepEqual(diffCall.args.slice(-2), ['d'.repeat(40), HEAD]);
  const fail = await runCli(['check', '7'], { ghDiffFails: true, gitFails: true });
  assert.equal(fail.code, 3);
  assert.equal(fail.json, null);
});

test('prep は作業ディレクトリに prep.json / prep.txt / previous-story.json を書く', async () => {
  const previous = validStory();
  const r = await prepared({ artifacts: [artifact('f', { number: 5, body: `${markerLine(HEAD, 'f')}\n本文\n</html>\n${dataLine(previous)}\n` })] });
  const dir = join(r.tmp, 'pr-story', 'octo-demo-7');
  assert.equal(r.json.dir, dir);
  assert.equal(r.json.prep_txt, join(dir, 'prep.txt'));
  assert.equal(r.json.story_json, join(dir, 'story.json'));
  assert.equal(r.json.previous_story, join(dir, 'previous-story.json'));
  assert.equal(r.json.existing_artifact_url, 'https://github.com/octo/demo/pull/7/artifacts/5');
  // hunk_digests のない前回の story（古いアーティファクト）は比べない
  assert.deepEqual(r.json.counts, { hunks: 8, preplaced: 1, files_without_hunks: 3, previous: null });
  assert.deepEqual(JSON.parse(readFileSync(r.json.previous_story, 'utf8')), previous);
  const prep = JSON.parse(readFileSync(join(dir, 'prep.json'), 'utf8'));
  assert.equal(prep.head, HEAD);
  assert.equal(prep.diff_source, 'gh');
  const text = readFileSync(r.json.prep_txt, 'utf8');
  assert.match(text, /=== HUNKS ===/);
  assert.match(text, /\n前回との比較: なし\n/);
  assert.ok(!text.includes('[前回'));
  assert.ok(!text.includes('=== REMOVED SINCE PREVIOUS ==='));
  assert.ok(r.calls.some((c) => c.args.join(' ') === `api repos/octo/demo/git/trees/${HEAD}?recursive=1`));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tree.json'), 'utf8')), { truncated: false, paths: ['app/components/x.rb'] });
});

test('prep は前回の hunk_digests と比べて分類し、previous-story.json には残さない', async () => {
  const previous = validStory();
  const digests = hunkDigests(prepFrom('basic.diff').hunks);
  digests['(app/multi.rb, 47)'] = '000000000000';
  delete digests['(lib/old.rb, 1)'];
  digests['(app/gone.rb, 3)'] = 'abcdefabcdef';
  const body = `${markerLine(HEAD, 'f')}\n本文\n</html>\n${dataLine({ ...previous, hunk_digests: digests })}\n`;
  const r = await prepared({ artifacts: [artifact('f', { number: 5, body })] });
  assert.deepEqual(r.json.counts.previous, { changed: 1, new: 1, removed: 1, unchanged: 5 });
  const saved = JSON.parse(readFileSync(r.json.previous_story, 'utf8'));
  assert.ok(!('hunk_digests' in saved));
  assert.deepEqual(saved, previous);
  const text = readFileSync(r.json.prep_txt, 'utf8');
  assert.match(text, /\n前回との比較: 変更 1 \/ 新規 1 \/ 削除 1 \/ 同じ 5\n/);
  assert.match(text, /\n--- \(app\/multi\.rb, 47\) \[modified\] \[前回から変更\]\n/);
  assert.match(text, /\n--- \(lib\/old\.rb, 1\) \[deleted\] \[前回なし\]\n/);
  assert.match(text, /=== REMOVED SINCE PREVIOUS ===\n#.*\n--- \(app\/gone\.rb, 3\)\n/);
  // previous-story.json はそのまま story.json にしても validate を通る
  writeFileSync(join(r.json.dir, 'story.json'), JSON.stringify(saved));
  const v = await runCli(['validate', '--dir', r.json.dir], {}, r.tmp);
  assert.equal(v.code, 0, v.err);
});

test('render した story.html を前回として prep すると、全 hunk が同じで印が付かない', async () => {
  const { dir, tmp } = await readyToPublish();
  const body = readFileSync(join(dir, 'story.html'), 'utf8');
  const r = await prepared({ artifacts: [artifact('f', { number: 5, body })] });
  assert.deepEqual(r.json.counts.previous, { changed: 0, new: 0, removed: 0, unchanged: 7 });
  const saved = JSON.parse(readFileSync(r.json.previous_story, 'utf8'));
  assert.ok(!('hunk_digests' in saved));
  assert.deepEqual(saved, JSON.parse(readFileSync(join(dir, 'story.validated.json'), 'utf8')));
  const text = readFileSync(r.json.prep_txt, 'utf8');
  assert.match(text, /\n前回との比較: 変更 0 \/ 新規 0 \/ 削除 0 \/ 同じ 7\n/);
  assert.ok(!/^--- .*\[前回/m.test(text));
  assert.ok(!text.includes('=== REMOVED SINCE PREVIOUS ==='));
});

test('trees API が失敗しても prep は成功し、tree.json は空になる', async () => {
  const r = await prepared({ treeFails: true });
  assert.deepEqual(JSON.parse(readFileSync(join(r.json.dir, 'tree.json'), 'utf8')), { truncated: true, paths: [] });
  const story = validStory();
  story.prologue.impact = ['app/components/x.rb'];
  writeFileSync(join(r.json.dir, 'story.json'), JSON.stringify(story));
  const v = await runCli(['validate', '--dir', r.json.dir], {}, r.tmp);
  assert.equal(v.code, 0, v.err);
  assert.equal(v.json.warnings.find((w) => w.code === 'unlinked_paths').tree_truncated, true);
});

test('validate と render は tree.json を使ってパスを判定する', async () => {
  const { json, tmp } = await prepared();
  const story = validStory();
  story.prologue.impact = ['app/components/x.rb と app/missing.rb'];
  writeFileSync(join(json.dir, 'story.json'), JSON.stringify(story));
  const v = await runCli(['validate', '--dir', json.dir], {}, tmp);
  assert.equal(v.code, 0, v.err);
  assert.deepEqual(v.json.warnings.find((w) => w.code === 'unlinked_paths').paths, [{ path: 'app/missing.rb', locations: ['prologue.impact[0]'] }]);
  assert.equal((await runCli(['render', '--dir', json.dir], {}, tmp)).code, 0);
  const html = readFileSync(join(json.dir, 'story.html'), 'utf8');
  assert.ok(html.includes(`<a href="https://github.com/octo/demo/blob/${HEAD}/app/components/x.rb">app/components/x.rb</a> と app/missing.rb`));
});

test('prep は前回の作業ファイルを消す', async () => {
  const first = await prepared();
  writeFileSync(join(first.json.dir, 'story.json'), '{}');
  writeFileSync(join(first.json.dir, 'story.html'), 'old');
  const again = await runCli(['prep', '7'], {}, first.tmp);
  assert.equal(again.json.previous_story, null);
  assert.ok(!existsSync(join(first.json.dir, 'story.json')));
  assert.ok(!existsSync(join(first.json.dir, 'story.html')));
});

test('validate は失敗時も問題の参照を JSON で出して exit 1、成功時に story.validated.json を書く', async () => {
  const { json, tmp } = await prepared();
  const dir = json.dir;
  const story = validStory();
  story.chapters[0].hunk_refs.push({ file_path: 'app/typo.rb', old_start: 1 });
  writeFileSync(join(dir, 'story.json'), JSON.stringify(story));
  writeFileSync(join(dir, 'story.validated.json'), '{"stale":true}');
  const bad = await runCli(['validate', '--dir', dir], {}, tmp);
  assert.equal(bad.code, 1);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.output, null);
  assert.equal(bad.json.errors[0].code, 'unknown_refs');
  assert.equal(bad.json.errors[0].refs[0].id, '(app/typo.rb, 1)');
  assert.ok(!existsSync(join(dir, 'story.validated.json')), '古い検証結果を残さない');

  writeFileSync(join(dir, 'story.json'), '{ broken');
  const broken = await runCli(['validate', '--dir', dir], {}, tmp);
  assert.equal(broken.code, 1);
  assert.equal(broken.json.errors[0].code, 'invalid_json');

  writeFileSync(join(dir, 'story.json'), JSON.stringify(validStory()));
  const ok = await runCli(['validate', '--dir', dir], {}, tmp);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.output, join(dir, 'story.validated.json'));
  assert.deepEqual(ok.json.coverage, { indexed: 8, placed: 8, preplaced: 1, auto_filled: 0, ratio: 1 });

  const rendered = await runCli(['render', '--dir', dir], {}, tmp);
  assert.equal(rendered.code, 0, rendered.err);
  assert.equal(rendered.json.story_html, join(dir, 'story.html'));
  assert.equal(rendered.json.data, 'full');
  assert.equal(rendered.json.bytes, readFileSync(join(dir, 'story.html')).length);
  assert.ok(readFileSync(join(dir, 'story.html'), 'utf8').startsWith('<!-- pr-story:v1 head='));
});

async function readyToPublish(opts = {}) {
  const { json, tmp } = await prepared(opts);
  writeFileSync(join(json.dir, 'story.json'), JSON.stringify(validStory()));
  assert.equal((await runCli(['validate', '--dir', json.dir], opts, tmp)).code, 0);
  assert.equal((await runCli(['render', '--dir', json.dir], opts, tmp)).code, 0);
  return { dir: json.dir, tmp };
}

const publishCall = (r) => r.calls.find((c) => c.args[0] === 'pr-artifact' && c.args[1] === 'publish');

test('publish は自分のアーティファクトがなければ作る', async () => {
  const { dir, tmp } = await readyToPublish();
  const r = await runCli(['publish', '--dir', dir], {}, tmp);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { ok: true, action: 'created', artifact_url: 'https://github.com/octo/demo/pull/7/artifacts/42', artifact_number: 42 });
  assert.deepEqual(publishCall(r).args, [
    'pr-artifact', 'publish', 'https://github.com/octo/demo/pull/7',
    '--name', 'pr-story', '--type', 'embedded_html', '--body-file', join(dir, 'story.html'), '--commit', HEAD,
  ]);
});

test('publish は既存のアーティファクトがあれば新しい版にする', async () => {
  const { dir, tmp } = await readyToPublish();
  const r = await runCli(['publish', '--dir', dir], { artifacts: [artifact('0', { number: 11 })] }, tmp);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json, { ok: true, action: 'updated', artifact_url: 'https://github.com/octo/demo/pull/7/artifacts/11', artifact_number: 11 });
});

test('publish は head が動いていたら exit 1 で何も書き込まない', async () => {
  const { dir, tmp } = await readyToPublish();
  const r = await runCli(['publish', '--dir', dir], { currentHead: 'e'.repeat(40) }, tmp);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json, { ok: false, error: 'head_moved', prep_head: HEAD, current_head: 'e'.repeat(40) });
  assert.equal(publishCall(r), undefined);
});

test('publish の失敗と拡張がないときは exit 3', async () => {
  const { dir, tmp } = await readyToPublish();
  const failed = await runCli(['publish', '--dir', dir], { publishFails: true }, tmp);
  assert.equal(failed.code, 3);
  assert.match(failed.err, /HTTP 403/);
  const missing = await runCli(['publish', '--dir', dir], { noExtension: true }, tmp);
  assert.equal(missing.code, 3);
  assert.match(missing.err, /gh extension install github\/gh-pr-artifact/);
});

test('publish の出力は 5 列のタブ区切りで、reason が空の created / updated だけ成功', () => {
  assert.deepEqual(parsePublishOutput('created\t5\tpr-story\t/tmp/story.html\t\n'), {
    status: 'created', number: 5, name: 'pr-story', source: '/tmp/story.html', reason: '',
  });
  assert.equal(parsePublishOutput('updated\t6\tpr-story\t-\t').number, 6);
  assert.throws(() => parsePublishOutput('updated\t6\tpr-story\t-\tattachment failed\n'), CommandError);
  assert.throws(() => parsePublishOutput('skipped\t6\tpr-story\t-\t'), CommandError);
  assert.throws(() => parsePublishOutput(''), CommandError);
});

test('findStoryArtifact は自分の pr-story のうち number が最大のものを選ぶ', () => {
  const a = (number, name, creator) => ({ number, name, creator });
  const list = [a(1, 'pr-story', { login: 'me' }), a(4, 'pr-story', 'me'), a(9, 'pr-story', { login: 'you' }), a(7, 'x', 'me'), a(5, 'pr-story', null)];
  assert.equal(findStoryArtifact(list, 'me').number, 4);
  assert.equal(findStoryArtifact(list, 'nobody'), null);
  assert.equal(findStoryArtifact([], 'me'), null);
});

test('エントリを直接実行すると引数なしで exit 2', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /使い方/);
  assert.equal(r.stdout, '');
  // import しただけでは main が走らないこと
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(SCRIPT)})`]);
});
