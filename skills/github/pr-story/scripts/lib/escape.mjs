// HTML / SVG の本文と属性値に埋め込む文字列のエスケープ。エスケープはここに一本化する
export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
