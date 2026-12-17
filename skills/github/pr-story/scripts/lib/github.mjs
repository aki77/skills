import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 1024 * 1024 * 1024;
const PR_FIELDS = 'number,url,title,body,headRefOid,baseRefOid,baseRefName,headRefName,commits';
export const ARTIFACT_NAME = 'pr-story';
const ARTIFACT_TYPE = 'embedded_html';
// 一覧では本文を取らない（全版の本文を落とすと重い）。本文は使うものだけ viewArtifactBody で取る
const ARTIFACT_FIELDS = 'number,name,type,creator,commitOid,url';
const INSTALL_HINT = 'gh extension install github/gh-pr-artifact';

export class UsageError extends Error {}

export class CommandError extends Error {
  constructor(message, { stderr = '', status = null } = {}) {
    super(message);
    this.stderr = stderr;
    this.status = status;
  }
}

// シェルを介さずに実行し、stdout を Buffer で返す
export function defaultExec(cmd, args, { input } = {}) {
  try {
    return execFileSync(cmd, args, { maxBuffer: MAX_BUFFER, input, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString('utf8').trim() : e.message;
    throw new CommandError(`${cmd} ${args.slice(0, 2).join(' ')} が失敗した: ${stderr}`, { stderr, status: e.status ?? null });
  }
}

export function parsePrSpec(spec) {
  if (spec === undefined || spec === null || spec === '') return { arg: null };
  if (/^\d+$/.test(spec)) return { arg: spec };
  if (/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/.test(spec)) return { arg: prFromUrl(spec).url };
  throw new UsageError(`PR 番号または PR URL の形式ではない: ${spec}`);
}

export function prFromUrl(url) {
  const m = String(url).match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!m) throw new CommandError(`PR の URL を解釈できない: ${url}`);
  return { host: m[1], owner: m[2], repo: m[3], number: Number(m[4]), url: `https://${m[1]}/${m[2]}/${m[3]}/pull/${m[4]}` };
}

function creatorLogin(creator) {
  if (typeof creator === 'string') return creator;
  return creator && typeof creator.login === 'string' ? creator.login : null;
}

// name が pr-story で、作成者が自分のアーティファクト。複数あれば number が最大のものを使う
export function findStoryArtifact(artifacts, login) {
  const found = (artifacts ?? []).filter((a) => a.name === ARTIFACT_NAME && creatorLogin(a.creator) === login);
  found.sort((a, b) => a.number - b.number);
  return found[found.length - 1] ?? null;
}

export function artifactUrl(pr, number) {
  return `${pr.url}/artifacts/${number}`;
}

// publish の出力（タブ区切りの 5 列: status, number, name, source, reason）を分解する。
// 空の列にも意味があるので、trim は行末の改行だけにする
export function parsePublishOutput(stdout) {
  const line = String(stdout).replace(/\r?\n$/, '').split('\n').filter((l) => l !== '').pop() ?? '';
  const [status = '', number = '', name = '', source = '', reason = ''] = line.split('\t');
  if (!/^\d+$/.test(number) || !['created', 'updated'].includes(status) || reason !== '') {
    throw new CommandError(`gh pr-artifact publish の結果が成功ではない: ${line || '（出力なし）'}`);
  }
  return { status, number: Number(number), name, source, reason };
}

export function createGitHub(exec = defaultExec) {
  const json = (buf) => JSON.parse(buf.toString('utf8'));
  const repoArg = (pr) => (pr.host === 'github.com' ? `${pr.owner}/${pr.repo}` : `${pr.host}/${pr.owner}/${pr.repo}`);
  const hostArgs = (pr) => (pr.host === 'github.com' ? [] : ['--hostname', pr.host]);

  function viewPr(spec) {
    const { arg } = parsePrSpec(spec);
    let data;
    try {
      data = json(exec('gh', ['pr', 'view', ...(arg ? [arg] : []), '--json', PR_FIELDS]));
    } catch (e) {
      if (!arg && e instanceof CommandError) {
        throw new CommandError(`現在のブランチに紐づく PR が見つからない。PR 番号または PR URL を指定すること（${e.stderr || e.message}）`, e);
      }
      throw e;
    }
    return { ...prFromUrl(data.url), data };
  }

  function currentHead(pr) {
    return json(exec('gh', ['pr', 'view', String(pr.number), '-R', repoArg(pr), '--json', 'headRefOid'])).headRefOid;
  }

  function gitDiff(base, head) {
    for (const sha of [base, head]) exec('git', ['cat-file', '-e', `${sha}^{commit}`]);
    const mergeBase = exec('git', ['merge-base', base, head]).toString('utf8').trim();
    return exec('git', [
      '-c', 'core.quotePath=true',
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '-U3',
      '--src-prefix=a/', '--dst-prefix=b/',
      mergeBase, head,
    ]);
  }

  // 主経路は gh pr diff。失敗したら base と head がローカルにある場合だけ git diff に切り替える
  function fetchDiff(pr, { base, head }) {
    try {
      return { diff: exec('gh', ['pr', 'diff', String(pr.number), '-R', repoArg(pr), '--color', 'never']), source: 'gh' };
    } catch (ghError) {
      try {
        return { diff: gitDiff(base, head), source: 'git' };
      } catch (gitError) {
        throw new CommandError(`diff を取得できない。gh: ${ghError.message} / git: ${gitError.message}`);
      }
    }
  }

  // gh pr-artifact を呼ぶ。拡張が入っていなければ導入方法を案内する
  function prArtifact(args) {
    try {
      return exec('gh', ['pr-artifact', ...args]);
    } catch (e) {
      if (e instanceof CommandError && /unknown command "?pr-artifact"?/i.test(`${e.stderr}\n${e.message}`)) {
        throw new CommandError(`gh pr-artifact 拡張が入っていない。\`${INSTALL_HINT}\` で導入すること`, e);
      }
      throw e;
    }
  }

  function currentUser(pr) {
    return exec('gh', ['api', ...hostArgs(pr), 'user', '--jq', '.login']).toString('utf8').trim();
  }

  function listArtifacts(pr) {
    return json(prArtifact(['list', pr.url, '--commit', 'all', '--type', ARTIFACT_TYPE, '--json', ARTIFACT_FIELDS]));
  }

  // アーティファクト 1 件の現在の版の本文
  function viewArtifactBody(pr, number) {
    return json(prArtifact(['view', pr.url, String(number), '--json', 'body'])).body ?? '';
  }

  // 同名の自分のアーティファクトがあれば新しい版になり（updated）、なければ作られる（created）
  function publishArtifact(pr, file, head) {
    const out = prArtifact(['publish', pr.url, '--name', ARTIFACT_NAME, '--type', ARTIFACT_TYPE, '--body-file', file, '--commit', head]);
    const res = parsePublishOutput(out.toString('utf8'));
    return { ...res, url: artifactUrl(pr, res.number) };
  }

  // head のファイル一覧（blob のみ）。大きいリポジトリでは truncated になり、一部しか返らない
  function listTree(pr, sha) {
    const data = json(exec('gh', ['api', ...hostArgs(pr), `repos/${pr.owner}/${pr.repo}/git/trees/${sha}?recursive=1`]));
    const paths = (data.tree ?? []).filter((t) => t.type === 'blob').map((t) => t.path);
    return { truncated: data.truncated === true, paths };
  }

  return { viewPr, currentHead, fetchDiff, listTree, currentUser, listArtifacts, viewArtifactBody, publishArtifact };
}
