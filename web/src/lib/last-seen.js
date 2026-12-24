// 记住这一页上次看到哪了（2026-12-22，用户："每次校对完一道题，回到上一个校对列表里面的时候，他总是从第一项开始，
// 我需要他从我刚才校对的那个位置开始"）。只存在这台设备的浏览器里；存不了（隐私窗口）就当没记过，页面照常从头开始。
const KEY = 'xlearn.last-seen.';

export function remember(page, value) {
  try { localStorage.setItem(KEY + page, JSON.stringify(value)); } catch { /* 存不了就不记 */ }
}
export function recall(page) {
  try { return JSON.parse(localStorage.getItem(KEY + page) || 'null'); } catch { return null; }
}
export function forget(page) {
  try { localStorage.removeItem(KEY + page); } catch { /* 存不了的地方本来就没有 */ }
}

/** 把列表里那一项滚到屏幕中间；本来就整个在屏幕里的不动。找不到（被删了、筛掉了）也不动。 */
export function scrollToItem(selector) {
  const el = document.querySelector(selector);
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight * 0.8) el.scrollIntoView({ block: 'center' });
}
