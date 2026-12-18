import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CommandError, createGitHub, parsePrSpec } from '../scripts/lib/github.mjs';
import { run } from '../scripts/pr-story.mjs';
import { fixture, validStory } from './helpers.mjs';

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
  const exec = (cmd, args) => {
    calls.push({ cmd, args });
    const j = (v) => Buffer.from(JSON.stringify(v));
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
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
  const r = await runCli(['prep', 'feature-branch']);
  assert.equal(r.code, 2);
  assert.match(r.err, /PR 番号または PR URL/);
  const none = await runCli(['prep']);
  assert.deepEqual(none.calls[0].args, ['pr', 'view', '--json', 'number,url,title,body,headRefOid,baseRefOid,baseRefName,headRefName,commits']);
  assert.equal(none.code, 0);
});

test('現在のブランチに PR がなければ exit 3', async () => {
  const r = await runCli(['prep'], { noPr: true });
  assert.equal(r.code, 3);
  assert.match(r.err, /現在のブランチに紐づく PR が見つからない/);
});

test('サブコマンドや引数の誤りは exit 2', async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(['unknown'])).code, 2);
  // check と publish は廃止（位置引数を付けると先に別の検査が走るので付けない）
  assert.equal((await runCli(['check'])).code, 2);
  assert.equal((await runCli(['publish'])).code, 2);
  assert.equal((await runCli(['validate'])).code, 2);
  assert.equal((await runCli(['validate', '--dir', '/nonexistent-dir'])).code, 2);
  assert.equal((await runCli(['prep', '1', '2'])).code, 2);
  assert.equal((await runCli(['render', '--bogus'])).code, 2);
});

test('gh pr diff が失敗したら git diff に切り替え、両方だめなら exit 3', async () => {
  const r = await runCli(['prep', '7'], { ghDiffFails: true });
  assert.equal(r.code, 0);
  const diffCall = r.calls.find((c) => c.cmd === 'git' && c.args.includes('diff'));
  assert.deepEqual(diffCall.args.slice(-2), ['d'.repeat(40), HEAD]);
  const fail = await runCli(['prep', '7'], { ghDiffFails: true, gitFails: true });
  assert.equal(fail.code, 3);
  assert.equal(fail.json, null);
});

test('prep は作業ディレクトリに prep.json / prep.txt / tree.json を書き、決まった形で返す', async () => {
  const r = await prepared();
  const dir = join(r.tmp, 'pr-story', 'octo-demo-7');
  assert.deepEqual(r.json, {
    dir,
    prep_txt: join(dir, 'prep.txt'),
    story_json: join(dir, 'story.json'),
    pr_url: 'https://github.com/octo/demo/pull/7',
    head: HEAD,
    diff_source: 'gh',
    counts: { hunks: 8, preplaced: 1, files_without_hunks: 3 },
  });
  assert.ok(!existsSync(join(dir, 'previous-story.json')));
  const prep = JSON.parse(readFileSync(join(dir, 'prep.json'), 'utf8'));
  assert.equal(prep.head, HEAD);
  assert.equal(prep.diff_source, 'gh');
  assert.ok(!('fingerprint' in prep));
  const text = readFileSync(r.json.prep_txt, 'utf8');
  assert.match(text, /=== HUNKS ===/);
  assert.ok(!text.includes('前回'));
  assert.ok(!text.includes('REMOVED'));
  assert.ok(r.calls.some((c) => c.args.join(' ') === `api repos/octo/demo/git/trees/${HEAD}?recursive=1`));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'tree.json'), 'utf8')), { truncated: false, paths: ['app/components/x.rb'] });
});

test('prep は gh pr-artifact も gh api user も呼ばない', async () => {
  const r = await prepared();
  assert.ok(!r.calls.some((c) => c.args[0] === 'pr-artifact'));
  assert.ok(!r.calls.some((c) => c.args[0] === 'api' && c.args[1] === 'user'));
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

test('prep は作業ディレクトリの既存ファイルを消す', async () => {
  const first = await prepared();
  writeFileSync(join(first.json.dir, 'story.json'), '{}');
  writeFileSync(join(first.json.dir, 'story.html'), 'old');
  const again = await runCli(['prep', '7'], {}, first.tmp);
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
  assert.equal(rendered.json.bytes, readFileSync(join(dir, 'story.html')).length);
  assert.ok(readFileSync(join(dir, 'story.html'), 'utf8').startsWith('<!DOCTYPE html>'));
});

test('エントリを直接実行すると引数なしで exit 2', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /使い方/);
  assert.equal(r.stdout, '');
  // import しただけでは main が走らないこと
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(SCRIPT)})`]);
});
