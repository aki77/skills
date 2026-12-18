---
name: pr-artifact-html
description: GitHub の PR / Issue のアーティファクト（embedded_html）向けに、描画枠の制約に沿った自己完結の HTML を作る・直す・検査する。PR や Issue に添付するレポート、テスト結果のビューア、before/after の比較ページ、ダッシュボードなどを HTML で作る場面や、他のスキルやツールが生成した HTML を PR / Issue のアーティファクトとして見られるように直す場面では必ず使う。素の script が動かない枠で JS を動かす方法（build）、外部リソース・fetch・ストレージが使えないこと、画像の data URI 化、投稿前の検査（check）を扱う。投稿そのものは扱わない。
license: MIT
allowed-tools: Bash(node ~/.claude/skills/pr-artifact-html/scripts/pr-artifact-html.mjs:*), Bash(node .claude/skills/pr-artifact-html/scripts/pr-artifact-html.mjs:*), Bash(node ./scripts/pr-artifact-html.mjs:*), Read, Write, Edit, Grep, Glob
---

# PR Artifact HTML

GitHub の PR / Issue のアーティファクト（embedded_html）として表示する HTML を作る。普通の Web ページの感覚で書くと、スクリプトが動かない・画像が壊れる・リンクが押せない、といった形で静かに壊れる。このスキルは、その枠の制約に沿った 1 ファイルの HTML を作り、同梱のスクリプトで組み立てと検査をする。

アーティファクトは PR と Issue のどちらにも付けられ、描画枠と制約はどちらも同じ。投稿（`gh pr-artifact publish` / `gh issue artifact create`）は扱わず、手順だけ末尾の「投稿」節にまとめる。

## 描画枠の仕組み

アーティファクトの HTML は、`https://viewscreen.githubusercontent.com` の sandbox 付き iframe（`allow-same-origin` なし）に**後から差し込まれ**、CSP がかかった状態で描画される。閲覧者が Artifacts タブで目のアイコンを押したときに初めてプレビューされる（既定はソース表示）。

ここから次の制約が出てくる。

| 項目 | 可否 | 代わりの手段 |
|---|---|---|
| 素の `<script>` / `type="module"` / blob・data URL の script | 動かない | `build` が埋め込むローダー経由で動かす |
| `onclick` などのイベント属性 | 動く | 小さな処理ならこれで足りる |
| DOMContentLoaded / load を待つ | 永久に発火しない | 即時実行するか readyState で分岐する |
| fetch / XHR などの通信 | CSP で失敗 | データは HTML に埋め込む |
| localStorage / sessionStorage / cookie | 触ると例外 | 状態はメモリ内に持つ |
| 外部の画像・CSS・Web フォント | 読み込めない | data URI の画像、`<style>`、システムフォント |
| インライン SVG・style 属性・`<style>` | 効く | |
| details/summary・:hover・prefers-color-scheme | 効く | |
| `target` 付きのリンク | 押しても遷移しない | `target` を付けない素の `<a href>` |
| `<title>` / `<meta name=viewport>` | 無視される | 見出しは本文に書く |
| 本文サイズ | 10MB 程度が上限 | 1MB 程度を目安にする |

項目ごとの実測結果・出典・未確認事項は `references/constraints.md` にある。プレビュー段階の機能なので挙動は変わりうる。この表と違う挙動に出会ったら、constraints.md の検証日を確かめ、再検証を提案する。

## スクリプトの呼び出し

`node` を前置して呼ぶ（インストール時に実行権限が落ちることがあるため）。パスは次の順に解決する。

1. `node ./scripts/pr-artifact-html.mjs ...`（cwd がこの SKILL.md のあるディレクトリのときだけ。`cd` を前置して合わせない）
2. `node ~/.claude/skills/pr-artifact-html/scripts/pr-artifact-html.mjs ...`
3. `node .claude/skills/pr-artifact-html/scripts/pr-artifact-html.mjs ...`

2 は `~` を絶対パスに展開せず、文字どおり書く。`allowed-tools` の許可ルールは文字列の前方一致なので、展開すると一致せず許可待ちで止まる。同じ理由で、パイプ・`&&`・`$()` を含む複合コマンドは組まず、1 回の呼び出しは 1 コマンドにする。

このスキル自身の `references/` も同じ順で解決する。インストール済みスキルは作業中のリポジトリの外にあるので、cwd 相対の Glob では見つからない。

以降、`<script>` は解決した `node .../pr-artifact-html.mjs` を指す。

### サブコマンド

- `<script> build --html <in.html> [--js <file.js>]... [--data <id>=<file.json>]... --out <out.html>`
  - 各 JS を base64 にして `<script type="text/plain" data-pa-bundle>` に入れ、起動用の `<img onerror>` ローダーを `</body>` の直前に足す。複数の `--js` は指定順に実行される。
  - `--data <id>=<file.json>`（複数可）は JSON ファイルを検証して `<script type="application/json" id="<id>">` として bundle の前に埋め込む（`<` と U+2028 / U+2029 は自動でエスケープ）。id は英字で始まり英数字・`_`・`-` のみ。入力 HTML に同じ id があると error。
  - HTML 中のローカル画像（`src`・`poster`・`srcset`・CSS の `url()` のうち、相対パスの png / jpg / gif / webp / svg）を、入力 HTML のディレクトリ基準で data URI に置き換える。動画・音声など画像以外の参照は置き換えない（check が warning にする）。
  - 最後に出力に `check` を走らせ、その結果を同じ JSON に含めて返す。
- `<script> check <file.html>`: 描画枠で壊れる書き方を検査する。

出力は標準出力の JSON。終了コードは 0 が成功、1 が検査違反か内容のエラー、2 が使い方の誤り。

- check: `{ok, bytes, errors:[{code, message, line?}], warnings:[...], notes:[...]}`
- build: check の結果に次を足したもの `{ok, bytes, errors, warnings, notes, out, bundles:[{file, bytes}], data:[{id, file, bytes}], inlined_assets:[{ref, file, bytes}]}`
- 画像・JS・データ JSON が見つからない、または JSON が不正なとき（`missing_asset` / `missing_input`）は出力ファイルを書かない。check の違反だけなら出力ファイルは書いたうえで 1 を返す。

`ok` は errors が 0 件かどうか。warnings は文脈次第で問題にならないこともある（npm パッケージの bundle が、使われないコード経路で `localStorage` を参照している、など）。読んで判断し、自分のコードが原因なら直す。notes は「無視される」という情報で、直さなくてよい。

## 方針: まず JS なしで作れないか考える

JS を使わない HTML は、ローダーもエスケープも要らず、壊れる箇所が少ない。次で足りるなら JS は使わない。

- 折りたたみ: `<details>` / `<summary>`
- タブ・切り替え・絞り込み: radio と `:checked` を使った CSS だけの方式（template.html に例あり。radio は視覚的に隠す）
- ホバーでの補足: `:hover`、`title` 属性
- ライト / ダーク: `prefers-color-scheme`（OS の設定に追従する。GitHub のテーマ設定とは別）
- 図: インライン SVG

ひな形は `references/template.html`（システムフォント、ライト / ダーク、スマホ幅、details、表のスタイル入り。そのまま check が通る）。新しく作るときはこれを Read して作業ディレクトリにコピーし、書き換える。

絞り込み・並べ替え・検索・グラフの操作など、データに応じて画面を変えたいときに JS を使う。

## JS を使うときの手順

1. **HTML 本体を書く（JS なし）。** データは JSON ファイルに書き、build の `--data <id>=<file.json>` で埋め込む（第一選択。手で `<script type="application/json">` に書くと、文字列中の生の `</script>` で要素が途中で閉じて JSON.parse が失敗する。`--data` なら `<` を `\u003c` にエスケープしてくれる。手で書いたものは check の `invalid_json` で検出できる）。描画先の空要素（`<div id="app"></div>` など）を置く。
2. **JS を別ファイルに素の JS で書く。**
   - 即時実行する。DOMContentLoaded や load は待たない（ローダーが動く時点で readyState は complete で、これらは二度と発火しない）。共通部品として書くなら `if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();` にする。
   - データは `JSON.parse(document.getElementById('data').textContent)` で読む。
   - ストレージ・cookie・通信は使わない（冒頭の表）。状態は変数に持つ。
   - bundle は classic script として、同じグローバルで指定順に実行される。`import` / `export` は使えない。複数の `--js` を渡すとトップレベルの `const` / `let` が衝突しうるので、各ファイルを IIFE（`(function () { ... })();`）で包む。
3. **`<script> build --html <in.html> --js <app.js> [--data data=<data.json>] --out <out.html>` を実行する。**
4. **build の出力 JSON の `errors` / `warnings` を見て、errors が 0 件になるまで直す。** 直すのは入力の HTML / JS で、出力の HTML は手で直さない（build 済みの HTML は build に渡せない）。

ローダーは手で書かず build に任せる。実行時エラーは console に出るほか、画面の先頭に赤い帯で表示される。

## npm パッケージが要るとき

React などを使うときは、esbuild で 1 つの IIFE にまとめてから build に渡す。

```sh
npx esbuild src/main.jsx --bundle --format=iife --minify '--define:process.env.NODE_ENV="production"' --jsx=automatic --outfile=<作業ディレクトリ>/bundle.js
```

- `--jsx=automatic` は JSX を使うときだけ付ける。
- CSS は JS から import せず、HTML の `<style>` に書く。
- React と ReactDOM を含む約 225KB の JS が動いた事例がある（サイズの目安は冒頭の表）。
- パッケージのインストール先も作業ディレクトリにする（下記）。

## 画像・フォント・リンク・レイアウト

- 画像はローカルファイルを `<img src="before.png">` のように相対パスで書く。JS がなくても、ローカル画像があれば build を通す。
- フォント・リンク・`<title>` は冒頭の表のとおり（システムフォント、`target` なし、見出しは本文の `<h1>`）。
- 枠は固定の高さで内部スクロールする。高さ 100vh 前提のレイアウトや、ページ全体のスクロールに頼る固定ヘッダーは避ける。
- 枠の幅はデスクトップで 800px 前後、スマホではさらに狭い。横に広い表は `overflow-x: auto` の箱に入れる。

## 作業ファイルの置き場所

ユーザーの指定がなければ、作業ファイル（入力 HTML・JS・esbuild の入出力・出力 HTML）は一時ディレクトリ（セッションの scratchpad など）に置き、リポジトリを汚さない。リポジトリに置くよう頼まれたときはその場所に従う。

## 投稿

PR と Issue でコマンドが違う。`gh pr-artifact` は PR 専用の gh 拡張で、Issue には使えない。

- PR: `gh-pr-artifact` スキルに任せる（例: `gh pr-artifact publish <PR> -R OWNER/REPO --name <name> --body-file out.html`）。
- Issue: gh 本体の `gh issue artifact create` を使う（例: `gh issue artifact create <issue> -R OWNER/REPO --name <name> --body-file out.html`）。`.html` は embedded_html として保存される。gh 2.106 以上が要る。コマンドが無いときは `gh --version` で確かめ、gh を更新する。

アーティファクト名に使えるのは英数字・スペース・`.`・`-`・`_` だけで、先頭と末尾は英数字にする。日本語や全角の記号を入れると 422 で失敗する。

閲覧者側でも Feature preview の有効化が要る。

## 最後の報告

次を含めて報告する。

- 出力 HTML のパス
- バイト数（`bytes`）
- check の結果（`ok`、errors、warnings。warnings を残したならその理由）
- JS を使ったか、使ったなら bundle の構成
