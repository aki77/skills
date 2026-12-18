# PR アーティファクト（embedded_html）の描画枠の制約

PR アーティファクトはプレビュー段階の機能で、挙動は予告なく変わりうる。SKILL.md の要約表と挙動が食い違ったら、この文書の検証日を確認して再検証する。

## 出典

| 略号 | 内容 |
|---|---|
| 実測 | 2026-12-18、gh 拡張 gh-pr-artifact v0.5.1、Chrome 系ブラウザ、ログイン済み。検証用 HTML を PR に投稿して目視と console で確認 |
| pr-story 実測 | `pr-story` スキル作成時の実測（`skills/github/pr-story/scripts/lib/render.mjs` のコメント） |
| Zenn 記事 | Zenn 記事（2026-12-16 時点）。PR アーティファクトで React を動かした事例 |

## 表示のされ方

| 項目 | 結果 | 出典 | 備考 |
|---|---|---|---|
| 初期表示 | ソース表示 | 実測 | Artifacts タブで目のアイコンを押すとプレビュー |
| 自動プレビュー | 既定 Off | 実測 | 歯車の「Show preview by default」で自動実行。閲覧者ごとの設定 |
| 警告文 | 表示される | 実測 | プレビューのコードは外部サイトへ内容を送りうる旨の注意書き |
| 閲覧の前提 | 閲覧者も Feature preview で「Pull Request Artifacts」を有効にする | Zenn 記事 | ログアウト時は見えない |
| 投稿手段 | gh 拡張 / REST API / GitHub MCP Server / Actions | Zenn 記事 | REST API は未検証 |

## 枠の性質

| 項目 | 結果 | 出典 | 備考 |
|---|---|---|---|
| 枠 | iframe | 実測 | `window.top !== window`、`window.top.location` は SecurityError、`frameElement` は null |
| origin | `https://viewscreen.githubusercontent.com` | 実測 | href は `.../view/embedded_html?url=client://sandbox`、referrer は `https://github.com/` |
| sandbox | `allow-same-origin` なし | 実測 | ストレージ・cookie が使えない原因 |
| HTML の入り方 | 後から差し込み | 実測 | 素の `<script>` が動かない原因 |
| 枠の幅 | 例: innerWidth 809 | 実測 | デスクトップ幅の一例。狭い幅でも読めるようにする |
| スクロール | 枠の内部でスクロール | 実測 | innerHeight 1249 固定に対し scrollHeight 約 4500 |
| 本文サイズ | 10MB は受理、20MB は拒否 | pr-story 実測 | check は 10,000,000 バイト超を error、1,000,000 バイト超を warning にする |

## JavaScript

| ID | 項目 | 結果 | 出典 | 備考 |
|---|---|---|---|---|
| S1 | 素の `<script>` | 動かない | 実測 | |
| S2 | `<script type="module">` | 動かない | 実測 | |
| S3 | `onclick` などのイベント属性 | 動く | 実測 | |
| S4 | blob URL の script | 動かない | 実測 | CSP（script-src-elem）で拒否 |
| S5 | data URL の script | 動かない | 実測 | 同上 |
| L1 | `text/plain` に base64 で入れた JS を `<img src="data:," onerror>` で `atob` → `TextDecoder` → `createElement('script').textContent` → `appendChild` | 動く | 実測 | build はこの方式 |
| L2 | `text/plain` に生の JS（`</script` を `<\/script` に置換）を入れる方式 | 動く | 実測 | `<!--` や `<script` を含んでも今回は動いた。エスケープの罠があるので build は採用しない |
| L3 | UTF-8（日本語） | 正しく復元 | 実測 | TextDecoder('utf-8') |
| E1 | ローダー起動時の `document.readyState` | `complete` | 実測 | |
| E2/E3 | その後の DOMContentLoaded / load | 発火しない | 実測 | これらを待つコードは永久に動かない |
| E4/E5 | fetch（外部・同一オリジン相対とも） | 失敗 | 実測 | CSP（connect-src）。XMLHttpRequest も同様と推定（未実測） |
| E6–E8 | localStorage / sessionStorage / document.cookie | SecurityError | 実測 | 触っただけで例外。try/catch なしだと以降が止まる |
| E10 | alert / confirm | 関数として存在 | 実測 | 実際に動くかは未確認。使わない |
| E14 | navigator.clipboard | 存在、isSecureContext は true | 実測 | 書き込みが動くかは未確認 |
| — | 約 225KB（React + ReactDOM を含む）の JS | 同様のローダーで動く | Zenn 記事 | 状態は保存できないのでデータは JSON として埋め込む |
| — | 約 200KB（React 18 + ReactDOM を esbuild で IIFE にしたもの）の JS | build のローダー経由で動く | 実測 | 列見出しクリックの並べ替えも動いた。読み込み直後は一瞬白紙になる |
| — | 非実行の `<script type="...">`（text/plain など） | 差し込み後も DOM に残る | 実測 | bundle が残ったことからの推定。`application/json` のデータ埋め込みに使える |
| J1 | `application/json` の script 内の生の `</script>` | 要素が途中で閉じる。JSON.parse が Unterminated string で失敗し、残りの JSON が画面にテキストで出る | 実測 | HTML の通常の挙動（枠固有ではない）。`<` を `\u003c` にエスケープして回避。check は `invalid_json`、build の `--data` は自動でエスケープ |

## CSS・画像・フォント

| ID | 項目 | 結果 | 出典 | 備考 |
|---|---|---|---|---|
| E15 | 外部画像 | 表示されない | 実測 | CSP（img-src）。壊れ画像になる |
| E16 | data URI 画像 | 表示される | 実測 | |
| E17 | 外部 CSS | 適用されない | 実測 | |
| E18 | Web フォント | 読み込めない | 実測 | CSP（font-src） |
| E19 | CSP 違反として出たもの | font-src / script-src-elem（blob, data）/ connect-src / img-src | 実測 | |
| E20 | `<head>` 内の `<style>` | 効く | 実測 | head は捨てられ、style 要素は別の位置に移る |
| E21 | `<title>` / `<meta name=viewport>` | 無視される | 実測 | document.title は "Render" 固定。viewport は枠側に従う |
| E22 | style 属性 | 効く | 実測 | |
| E23 | インライン SVG | 表示される | 実測 | |
| E12 / V6 | prefers-color-scheme | OS 設定に追従し、CSS の切り替えも効く | 実測 | GitHub のテーマ設定とは別 |
| V1 | details / summary の開閉 | 動く | 実測 | |
| V5 | :hover | 効く | 実測 | |
| V7 | radio + `:checked` + 一般兄弟セレクタ `~` による CSS だけの絞り込み | 動く | 実測 | ラベルを押すと表の行が絞られた。radio を隠す CSS を忘れると丸いラジオが画面に出る（`display:none` はキーボード操作できなくなるので `position:absolute; opacity:0` で隠す）。例は `references/template.html` |
| V4 | 画像 | data URI は表示、外部は壊れ画像 | 実測 | |

## リンク

| ID | 項目 | 結果 | 出典 | 備考 |
|---|---|---|---|---|
| V2 | `#id` のページ内リンク | 枠内がスクロールする | 実測 | 位置の厳密さは保証しない |
| — | 素の `<a href>`（外部） | 遷移できる | pr-story 実測 | |
| — | `target` 付きのリンク（_blank / _top / _parent） | 押しても遷移しない | pr-story 実測 | |

## 未確認事項

- alert / confirm が実際にダイアログを出すか
- navigator.clipboard への書き込みが成功するか
- XMLHttpRequest / WebSocket / EventSource / indexedDB の挙動（fetch とストレージの結果からの推定のみ）
- `:target` 擬似クラスのスタイル適用（測ったのは `#id` のスクロールだけ）
- Safari、Firefox、GitHub Mobile アプリでの挙動
- REST API / GitHub MCP Server / Actions から投稿した場合の差
- 10MB〜20MB の間の正確な上限

## 再検証の方法

1. 各項目を 1 つずつ試す検証用 HTML を作る（結果を画面と console に出す。JS の項目は build のローダー経由と素の `<script>` の両方を用意する）。
2. テスト用の PR に embedded_html アーティファクトとして投稿し、Artifacts タブで目のアイコンからプレビューする。
3. 画面の表示と DevTools の console（CSP 違反の報告を含む）を見て、この表と検証日・拡張のバージョンを更新する。check の規則（`scripts/lib/check.mjs`）が結果とずれていれば合わせて直す。
