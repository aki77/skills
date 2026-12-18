// エントリポイント。Node のバージョン確認より前に lib を読まないよう、lib は動的 import する
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as util from 'node:util';

// util.parseArgs は Node.js 18.3 で入った。これがあれば lib が使う機能もそろっている
if (typeof util.parseArgs !== 'function') {
  process.stderr.write(`pr-artifact-html: Node.js 18.3 以上が必要（現在 ${process.versions.node}）\n`);
  process.exit(2);
}
const { parseArgs } = util;
const buildLib = await import('./lib/build.mjs');
const checkLib = await import('./lib/check.mjs');

class UsageError extends Error {}

const USAGE = `使い方:
  node pr-artifact-html.mjs build --html <in.html> [--js <file.js>]... [--data <id>=<file.json>]... --out <out.html>
  node pr-artifact-html.mjs check <file.html>`;

function toJson(obj) {
  return JSON.stringify(obj, null, 2) + '\n';
}

function cmdBuild(values, positionals) {
  if (positionals.length > 0) throw new UsageError('build は位置引数を受け取らない');
  if (!values.html) throw new UsageError('--html <in.html> を指定すること');
  if (!values.out) throw new UsageError('--out <out.html> を指定すること');
  if (path.resolve(values.html) === path.resolve(values.out)) throw new UsageError('--out は --html と別のファイルにする');
  const dataSpecs = (values.data ?? []).map((spec) => {
    const eq = spec.indexOf('=');
    if (eq < 1 || eq === spec.length - 1) throw new UsageError(`--data は <id>=<file.json> の形で指定する（${spec}）`);
    return { id: spec.slice(0, eq), file: spec.slice(eq + 1) };
  });
  return buildLib.build({ htmlPath: values.html, jsPaths: values.js ?? [], dataSpecs, outPath: values.out });
}

function cmdCheck(values, positionals) {
  if (values.html || values.out || values.js || values.data) throw new UsageError('check はファイルを位置引数で 1 つだけ受け取る');
  if (positionals.length !== 1) throw new UsageError('check はファイルを 1 つだけ受け取る');
  const file = positionals[0];
  if (!fs.existsSync(file)) throw new buildLib.BuildError('missing_input', `${file} が見つからない`);
  return checkLib.checkHtml(fs.readFileSync(file, 'utf8'));
}

// 終了コード: 0 成功 / 1 検査違反・内容エラー / 2 使い方の誤り
export async function run(argv, ctx = {}) {
  const stdout = ctx.stdout ?? ((s) => process.stdout.write(s));
  const stderr = ctx.stderr ?? ((s) => process.stderr.write(s));
  try {
    const [sub, ...rest] = argv;
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        options: { html: { type: 'string' }, js: { type: 'string', multiple: true }, data: { type: 'string', multiple: true }, out: { type: 'string' } },
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      throw new UsageError(e.message);
    }
    const handlers = { build: cmdBuild, check: cmdCheck };
    if (!handlers[sub]) throw new UsageError(sub ? `不明なサブコマンド: ${sub}` : 'サブコマンドを指定すること');
    const result = handlers[sub](parsed.values, parsed.positionals);
    stdout(toJson(result));
    if (!result.ok) {
      stderr(`pr-artifact-html: 検査で ${result.errors.length} 件のエラー\n`);
      return 1;
    }
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      stderr(`pr-artifact-html: ${e.message}\n${USAGE}\n`);
      return 2;
    }
    if (e instanceof buildLib.BuildError) {
      stdout(toJson({ ok: false, errors: [{ code: e.code, message: e.message }] }));
      stderr(`pr-artifact-html: ${e.message}\n`);
      return 1;
    }
    stderr(`pr-artifact-html: 予期しないエラー: ${e.stack ?? e.message}\n`);
    return 1;
  }
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (process.argv[1] && isMain()) {
  process.exitCode = await run(process.argv.slice(2));
}
