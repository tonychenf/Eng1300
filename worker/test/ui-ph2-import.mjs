// 改进阶段 2 第三期·AI 拆题导入页的浏览器检查，由 ui-ph2-import.sh 准备好服务后调用。
// 替身看不懂图：测试照片是在浏览器里画出来的一页"书"（JPEG），末尾接一段标记（STUBPAGE:<转写稿页码>:…），
// JPEG 解码器不管文件尾巴，页面原样上传（已经是 JPEG、长边不超过 2400），替身按标记回那一页的转写稿。
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';
import { retireAll } from './lib/retire-all.mjs';
import { TRUTH_PAGES } from '../src/ocr-bench/truth-data.js';
import { makeDocx, makeXlsx, SAMPLE_DOCX_BODY, SAMPLE_XLSX_SHEETS } from './lib/office-fixtures.mjs';

const BASE = process.env.UI_BASE;
const STUB = process.env.UI_STUB;   // AI 替身：拆题故障模拟（限流几次）从这里设
let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (String(got) === String(want)) { console.log(`  OK   ${desc}`); pass++; }
  else { console.log(`  FAIL ${desc}（期望 ${want}, 实际 ${got}）`); fail++; }
};
const shows = (loc, timeout = 10000) => loc.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
// 整个按钮都在屏幕里（先滚回页面最上面再看：大按钮要不用往下翻就按得到）
const onScreenFromTop = async (page, loc) => {
  await page.evaluate(() => window.scrollTo(0, 0));
  return loc.evaluate((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 1; });
};
const decoded = (loc) => loc.evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);
const N = TRUTH_PAGES.find((p) => p.page === 121).questions.length + TRUTH_PAGES.find((p) => p.page === 122).questions.length;

// 在浏览器里画一页"书"：白底黑字一行行，导出 JPEG，再接上标记
async function bookPage(page, tag, { w = 1200, h = 1600 } = {}) {
  const b64 = await page.evaluate(async ([w, h]) => {
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#f4f4f0'; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#1a1a1a'; ctx.font = `${Math.round(w / 40)}px serif`;
    for (let y = h * 0.08; y < h * 0.92; y += w / 26) ctx.fillText('The quick brown fox jumps over the lazy dog 1234', w * 0.08, y);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = ''; for (const c of buf) s += String.fromCharCode(c);
    return btoa(s);
  }, [w, h]);
  return Buffer.concat([Buffer.from(b64, 'base64'), Buffer.from(tag)]);
}
// 现生成一份 n 页的 PDF（每页一行行英文），测"PDF 在浏览器里拆成每页一张图"（拍板 6）
function makePdf(n) {
  const objs = [];
  const kids = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let id = 4;
  for (let p = 0; p < n; p++) {
    const lines = Array.from({ length: 24 }, (_, i) => `(Page ${p + 1} line ${i + 1}: The quick brown fox jumps over the lazy dog.) Tj T*`).join(' ');
    const stream = `BT /F1 14 Tf 50 790 Td 30 TL ${lines} ET`;
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objs[id + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    kids.push(`${id} 0 R`);
    id += 2;
  }
  objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i < objs.length; i++) { offsets[i] = out.length; out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
// Word / Excel 样例里该读出来的答案，从样例现算：题后的「答案：X」、文末「参考答案」下的「N. X」、Excel 的答案列
const DOC_ANS = (() => {
  const out = {};
  let no = 0, inKey = false;
  for (const b of SAMPLE_DOCX_BODY) {
    if (typeof b === 'object' && b.numId) { no++; continue; }
    if (/^参考答案/.test(b)) { inKey = true; continue; }
    const k = inKey && b.match(/^(\d+)\.\s*([A-D])$/);
    if (k) { out[k[1]] = k[2]; continue; }
    const a = b.match(/^答案[:：]\s*([A-D])/);
    if (a) out[no] = a[1];
  }
  return Object.keys(out).sort((x, y) => x - y).map((k) => out[k]);
})();
const DOC_EXPL = SAMPLE_DOCX_BODY.find((b) => typeof b === 'string' && /^解析[:：]/.test(b)).replace(/^解析[:：]\s*/, '');
const XLSX_ANS = (() => { const [h, ...rows] = SAMPLE_XLSX_SHEETS[0].rows; const i = h.indexOf('答案'); return rows.map((r) => r[i]); })();
const tick = (page) => page.evaluate((u) => fetch(`${u}/cdn-cgi/local/scheduled?cron=*+*+*+*+*`).then((r) => r.status), BASE);

const browser = await chromium.launch({ executablePath: chromePath() });
const WIDTHS = [[390, 844, '手机'], [768, 1024, '平板'], [1280, 900, 'PC']];
// UI_SHOTS=目录：在逐题核对、核答案的几个关键屏截图（给人看样子，不是断言）
const SHOTS = process.env.UI_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
// 整个在屏幕里（上下左右都不出界）
const inView = async (loc) => {
  const b = await loc.boundingBox({ timeout: 3000 }).catch(() => null);
  const v = loc.page().viewportSize();
  return Boolean(b) && b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height;
};
const shot = async (page, label, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-${name}.png` }); };
try {
  for (const [width, height, label] of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height }, ...(SHOTS ? { deviceScaleFactor: 2 } : {}) });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => { errors.push(String(e.message || e)); console.log(`    （页面报错：${e.message || e}）`); });
    page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text().slice(0, 160)); });
    page.on('dialog', (d) => d.accept());

    await page.goto(`${BASE}/admin/login`, { waitUntil: 'networkidle' });
    await page.fill('#username', 'admin');
    await page.fill('#password', 'adminpass123');
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => u.pathname.startsWith('/admin') && !u.pathname.endsWith('/login'), { timeout: 15000 });

    // 入口：试卷与校对 → 导入资料（拍照）
    await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
    const entry = page.locator('[data-testid="bank-import-photos"]');
    check(`${label}｜「试卷与校对」有「导入资料（拍照）」`, await shows(entry), true);
    await entry.click();
    check(`${label}｜导入页打开了`, await shows(page.locator('[data-testid="import-setup"]')), true);
    await page.selectOption('#imp-subject', 'pubeng');

    // PDF：在浏览器里拆成每页一张图，和照片一样质检（只在 PC 宽度测一遍，拆完去掉，不进后面的流程）
    if (width === 1280) {
      await page.setInputFiles('[data-testid="import-files"]', { name: '资料.pdf', mimeType: 'application/pdf', buffer: makePdf(2) });
      const pdfItems = page.locator('[data-testid="import-item"]');
      const pdfDone = async () => { for (let t = 0; t < 150; t++) { if ((await page.locator('[data-testid="import-qc"]').count()) === 2) return true; await page.waitForTimeout(100); } return false; };
      check('PC｜两页的 PDF 拆成 2 张图、都检查完了', `${await pdfDone()}/${await pdfItems.count()}`, 'true/2');
      check('PC｜拆出来的图按页命名、缩略图解得出来、质检清楚',
        `${(await pdfItems.nth(1).innerText()).includes('资料-第2页.jpg')}/${await decoded(pdfItems.first().locator('img'))}/${(await page.locator('[data-testid="import-qc"]').allInnerTexts()).join(',')}`, 'true/true/清楚,清楚');
      while (await pdfItems.count()) await pdfItems.first().locator('button:has-text("去掉")').click();
    }

    // 选三张：第 121 页、第 122 页（第 2 行会出乱码）、一张太小的
    const items = page.locator('[data-testid="import-item"]');
    const files = [
      // 第 2 题旁边写了 B、C，都没划掉（看不出哪个算数，不采用）；第 4 题写了 B 又划掉、旁边写 A（用户拍的题书第 177 题那样：
      // 没划掉的 A 当资料答案用。用户 2026-12-20：按划没划掉认，不按笔的颜色）
      { name: 'p121.jpg', mimeType: 'image/jpeg', buffer: await bookPage(page, 'STUBPAGE:121:0:hand2BandC:hand4BtoA') },
      { name: 'p122.jpg', mimeType: 'image/jpeg', buffer: await bookPage(page, 'STUBPAGE:122:0:garble') },
      { name: 'small.jpg', mimeType: 'image/jpeg', buffer: await bookPage(page, 'STUBPAGE:123:0', { w: 600, h: 800 }) },
    ];
    await page.setInputFiles('[data-testid="import-files"]', files);
    const qcDone = async () => { for (let t = 0; t < 100; t++) { if ((await page.locator('[data-testid="import-qc"]').count()) === 3) return true; await page.waitForTimeout(100); } return false; };
    check(`${label}｜三张都列出来、都检查完了`, `${await items.count()}/${await qcDone()}`, '3/true');
    const badges = await page.locator('[data-testid="import-qc"]').allInnerTexts();
    check(`${label}｜清楚的两张：清楚；太小的那张：要重拍`, badges.join(','), '清楚,清楚,要重拍');
    check(`${label}｜缩略图真的解出来了`, await decoded(items.first().locator('img')), true);
    check(`${label}｜有要重拍的：开始不了，说清楚`, `${await page.locator('[data-testid="import-start"]').isDisabled()}/${(await page.locator('[data-testid="import-problems"]').innerText()).includes('要重拍')}`, 'true/true');
    await items.nth(2).locator('button:has-text("去掉")').click();
    check(`${label}｜去掉那张之后可以开始`, await page.locator('[data-testid="import-start"]').isEnabled(), true);
    // 调顺序：把第 2 张挪上去再挪回来（顺序就是页序）
    await items.nth(1).locator('button[aria-label="上移"]').click();
    check(`${label}｜上移之后顺序变了`, (await items.first().innerText()).includes('p122.jpg'), true);
    await items.nth(1).locator('button[aria-label="上移"]').click();
    check(`${label}｜挪回来`, (await items.first().innerText()).includes('p121.jpg'), true);
    if (width === 390) check('手机｜导入页没有横向滚动', await noOverflow(page), true);

    await page.click('[data-testid="import-start"]');
    await page.waitForURL(/\/admin\/import\/imp-/, { timeout: 30000 });
    check(`${label}｜开始后到了任务页，在排队识别`, await shows(page.locator('[data-testid="import-progress"]')) && ['待识别', '识别中'].includes(await page.locator('[data-testid="import-status"]').innerText()), true);

    // 后台每分钟一次：测试替它触发；页面每 5 秒自己刷新进度
    await tick(page);
    const review = page.locator('[data-testid="import-review"]');
    check(`${label}｜识别、拆题完，页面自己变成核对`, await shows(review, 20000), true);

    // ---- 逐题核对（2026-12-21，用户："最好是一键校对。然后在校对完了这个题之后，立即进入下一个题"）：默认一屏一处可疑 ----
    const qcard = page.locator('[data-testid="queue-card"]');
    const qTitle = page.locator('[data-testid="queue-title"]');
    const qReason = page.locator('[data-testid="queue-reason"]');
    const progress = page.locator('[data-testid="queue-progress"]');
    const progressNums = async () => { const m = (await progress.innerText()).match(/还剩 (\d+) 处要看 · 已看 (\d+)/); return m ? [Number(m[1]), Number(m[2])] : null; };
    const pageCard = page.locator('[data-testid="queue-card"][data-kind="page"]');
    const p0 = await progressNums();
    check(`${label}｜默认逐题看：第一处是第 2 题（第 1 张只有它一处可疑：手写了「B」和「C」、都没划掉）`,
      `${await shows(qcard)}/${await qcard.getAttribute('data-kind')}/${/^第 2 题 · /.test(await qTitle.innerText())}/${/都没划掉/.test(await qReason.first().innerText())}/${/「B」和「C」/.test(await qReason.first().innerText())}`,
      'true/q/true/true/true');
    await shot(page, label, '1-逐题看');
    check(`${label}｜顶上写着还剩几处要看（不止 1 处）、已看 0；还没到入库那一步`, `${Boolean(p0) && p0[0] > 1}/${p0?.[1]}/${await page.locator('[data-testid="queue-commit"]').count()}`, 'true/0/0');
    check(`${label}｜卡片上写着书上手写的两个都没划、没采用`,
      (await page.locator('[data-testid="queue-handwritten"]').innerText()).includes('书上手写了 B / C，都没划掉，看不出哪个算数——没当资料答案用'), true);
    const qopts = page.locator('[data-testid="queue-opt"]');
    check(`${label}｜选项本身就是按钮（A–D）、都没选中（资料上没答案）`,
      `${(await qopts.evaluateAll((els) => els.map((e) => `${e.tagName}${e.dataset.letter}`))).join(',')}/${await page.locator('[data-testid="queue-opt"].picked').count()}`,
      'BUTTONA,BUTTONB,BUTTONC,BUTTOND/0');
    // 原文只给这道题那几行、标亮；「看整页」才是整页
    await page.locator('[data-testid="queue-source"] summary').click();
    const srcBox = page.locator('[data-testid="queue-source-text"]');
    const hl = srcBox.locator('[data-testid="source-hl"]');
    const p121Lines = TRUTH_PAGES.find((p) => p.page === 121).text.split('\n');
    const q2Line = p121Lines.find((l) => l.startsWith('2. '));
    const q5Line = p121Lines.find((l) => l.startsWith('5. '));
    check(`${label}｜原文：标亮的是第 2 题那几行（从题干那一行起），第 5 题不在里面`,
      `${await shows(hl.first())}/${(await hl.first().innerText()).startsWith(q2Line.slice(0, 20))}/${(await srcBox.innerText()).includes(q5Line.slice(0, 20))}`, 'true/true/false');
    await page.locator('[data-testid="queue-source-wide"]').click();
    check(`${label}｜「看整页」：整页都在`, (await srcBox.innerText()).includes(q5Line.slice(0, 20)), true);

    // 改题目：保存那一下网络断了一次（浏览器报 Failed to fetch）：自动重发，照样存上（2026-12，用户："有的时候保存 Failed to fetch"）。
    // 存上之后模型拿不准的那一条算看过了，自动到下一处
    let dropped = 0;
    const dropOnce = (route) => (route.request().method() === 'PATCH' && dropped < 1 ? (dropped++, route.abort('failed')) : route.continue());
    await page.route('**/api/admin/import/jobs/*/questions/*', dropOnce);
    await page.locator('[data-testid="queue-edit"]').click();
    await qcard.locator('[data-testid="review-stem"]').fill('改过的题干 ____ 。');
    const saveBtn = qcard.locator('[data-testid="review-save"]');
    check(`${label}｜改题目：保存按钮写着「改好了，下一题」`, (await saveBtn.innerText()).trim(), '改好了，下一题');
    await saveBtn.click();
    const toast = page.locator('[data-testid="queue-toast"]');
    check(`${label}｜保存时网络断了一次：自动重发、存上了，自动到下一处（第 2 张），撤销条写着改好了，没有报错`,
      `${await shows(pageCard)}/${dropped}/${(await toast.innerText()).includes('第 2 题：改好了')}/${await page.locator('.alert, [role="alert"]').filter({ hasText: '没成功' }).count()}/${(await progressNums())?.[1]}`,
      'true/1/true/0/1');
    await page.unroute('**/api/admin/import/jobs/*/questions/*', dropOnce);
    await page.locator('[data-testid="queue-undo"]').click();
    check(`${label}｜撤销：回到第 2 题、又是要看的；改过的题干还在；已看 0`,
      `${await shows(page.locator('[data-testid="queue-card"][data-kind="q"]'))}/${await shows(qReason.filter({ hasText: '都没划掉' }))}/${(await page.locator('[data-testid="queue-stem"]').innerText()).trim()}/${(await progressNums())?.[1]}`,
      'true/true/改过的题干 ____ 。/0');
    // 「没问题」：电脑上按 Enter，别的宽度点按钮
    const okBig = page.locator('[data-testid="queue-ok"]');
    check(`${label}｜「没问题」是大按钮（高 ≥ 44）、写着下一题`, `${((await okBig.boundingBox())?.height || 0) >= 44}/${(await okBig.innerText()).trim()}`, 'true/✓ 没问题，下一题');
    check(`${label}｜页面在最上面时「没问题」也整个在屏幕里（贴在底下，不用往下翻）`, await onScreenFromTop(page, okBig), true);
    if (width === 1280) { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press('Enter'); } else await okBig.click();
    check(`${label}｜「没问题」${width === 1280 ? '（按 Enter）' : ''}→ 到第 2 张：那一页本身的可疑处，原文里有问题的那一行标亮；已看 1`,
      `${await shows(pageCard)}/${/^第 2 张/.test(await qTitle.innerText())}/${/乱码|不一致/.test(await qReason.first().innerText())}/${(await page.locator('[data-testid="queue-page-text"] [data-testid="source-hl"]').count()) > 0}/${(await progressNums())?.[1]}`,
      'true/true/true/true/1');
    check(`${label}｜照片的页能重拍、能转去按页看这页`, `${await page.locator('[data-testid="queue-retake"]').count()}/${await page.locator('[data-testid="queue-to-page"]').isVisible()}`, '1/true');
    // 上一题：回到刚处理的第 2 题，标着已看过；「下一处」回来
    if (width === 1280) await page.keyboard.press('ArrowLeft'); else await page.locator('[data-testid="queue-back"]').click();
    check(`${label}｜上一题${width === 1280 ? '（按 ←）' : ''}：回到第 2 题，标着已看过，能重新标成要看`,
      `${await shows(page.locator('[data-testid="queue-done-badge"]'))}/${/^第 2 题/.test(await qTitle.innerText())}/${await page.locator('[data-testid="queue-reopen"]').isVisible()}/${(await okBig.innerText()).trim()}`,
      'true/true/true/下一处');
    await okBig.click();
    check(`${label}｜「下一处」→ 回到第 2 张`, await shows(pageCard), true);
    if (width === 390) check('手机｜逐题核对没有横向滚动', await noOverflow(page), true);

    // ---- 按页看（以前那种）：改了几道、勾选删除、整页"这页没问题" ----
    await page.locator('[data-testid="queue-to-page"]').click();
    const head = page.locator('[data-testid="review-head"]');
    check(`${label}｜「按页看这页」→ 按页看、停在第 2 张；还有可疑处，入库按钮按不了`,
      `${await shows(head.filter({ hasText: '第 2/2 张' }))}/${await page.locator('[data-testid="review-commit"]').isDisabled()}`, 'true/true');
    await page.locator('button', { hasText: '上一页' }).click();
    const qs1 = page.locator('[data-testid="review-question"]');
    const n1 = TRUTH_PAGES.find((p) => p.page === 121).questions.length;
    check(`${label}｜第 1 张（第 121 页）的题都列出来了；第 2 题的可疑处逐题核对时点过了：本页没有可疑处`,
      `${await shows(head.filter({ hasText: '第 1/2 张' }))}/${await qs1.count()}/${await shows(page.locator('[data-testid="review-clean"]'))}`, `true/${n1}/true`);
    const hw = page.locator('[data-testid="review-handwritten"]');
    const hwText = (await hw.allInnerTexts()).join(' | ');
    check(`${label}｜两个都没划的写明没采用；划掉了 B 的写明用的是没划掉的 A`,
      `${await hw.count()}/${await shows(hw.first())}/${hwText.includes('书上手写了 B / C，都没划掉，看不出哪个算数——没当资料答案用')}/${hwText.includes('书上手写的：A（划掉了 B），已经当资料答案用了')}`,
      '2/true/true/true');
    const q4 = qs1.filter({ has: page.locator('[data-testid="review-handwritten"]', { hasText: '划掉了 B' }) });
    check(`${label}｜划掉了 B 的那道，资料答案框里就是 A`, await q4.locator('[data-testid="review-answer"]').inputValue(), 'A');
    check(`${label}｜逐题核对里改的题干在按页看里也是改过的`, (await qs1.nth(1).locator('[data-testid="review-stem"]').inputValue()), '改过的题干 ____ 。');

    // 删题只打标记（用户 2026-12-20）：点「删掉这道」不弹确认、题还在、变灰、能撤销；勾选几道一起标；入库时才真的删
    // 标第 1 张的最后两道（第 16、17 题）：后面核答案用到的是第 2–7 题
    const dialogs = [];
    const onDialog = (d) => { dialogs.push(d.message()); };   // 第 88 行那个统一点「确定」，这里只记下弹了什么
    page.on('dialog', onDialog);
    const qA = qs1.nth(n1 - 2), qB = qs1.nth(n1 - 1);
    const total = page.locator('[data-testid="review-marked-total"]');
    await qB.locator('[data-testid="review-delete"]').click();
    check(`${label}｜点「删掉这道」：没弹确认、题还在、标成"已标记删除"、顶上记 1 道`,
      `${await shows(qB.locator('text=已标记删除，入库时删掉'))}/${dialogs.length}/${await qs1.count()}/${await qB.getAttribute('data-marked')}/${(await total.innerText()).includes('已标记删除 1 道')}`,
      `true/0/${n1}/1/true`);
    await qB.locator('[data-testid="review-undelete"]').click();
    check(`${label}｜点「撤销」：变回原样、顶上的计数没了`,
      `${await shows(qB.locator('[data-testid="review-stem"]'))}/${await qB.getAttribute('data-marked')}/${await total.count()}`, 'true/null/0');
    // 全选这一页 → 勾上的是这一页全部；取消勾选
    const picked = page.locator('[data-testid="review-picked"]');
    await page.locator('[data-testid="review-pick-page"]').check();
    check(`${label}｜全选这一页：勾上 ${n1} 道`, (await picked.innerText()).trim(), `已勾选 ${n1} 道`);
    await page.locator('[data-testid="review-batch"] button', { hasText: '取消勾选' }).click();
    check(`${label}｜取消勾选：一道都没勾`, `${(await picked.innerText()).includes('已勾选')}/${await page.locator('[data-testid="review-pick"]:checked').count()}`, 'false/0');
    // 勾两道 → 一起标记删除
    await qA.locator('[data-testid="review-pick"]').check();
    await qB.locator('[data-testid="review-pick"]').check();
    check(`${label}｜勾了两道`, (await picked.innerText()).trim(), '已勾选 2 道');
    await page.locator('[data-testid="review-delete-picked"]').click();
    check(`${label}｜「删除勾选的」：两道都标上了，还是没弹确认`,
      `${await shows(total.filter({ hasText: '已标记删除 2 道' }))}/${await qA.getAttribute('data-marked')}/${await qB.getAttribute('data-marked')}/${dialogs.length}/${(await picked.innerText()).includes('已勾选')}`,
      'true/1/1/0/false');
    // 刷新页面标记还在（存在服务端，不在页面上）；刷新之后默认又是逐题看
    await page.reload({ waitUntil: 'networkidle' });
    check(`${label}｜刷新之后标记还在、默认逐题看`,
      `${await shows(page.locator('[data-testid="review-marked-total"]', { hasText: '已标记删除 2 道' }))}/${await shows(qcard)}`, 'true/true');
    await page.locator('[data-testid="review-mode-pages"]').click();
    check(`${label}｜顶上的「按页看」打开的是逐题看停着的那一页（第 2 张）`, await shows(head.filter({ hasText: '第 2/2 张' })), true);
    await page.locator('button', { hasText: '上一页' }).click();
    await qA.locator('[data-testid="review-undelete"]').click();
    check(`${label}｜撤销其中一道：剩 1 道`, await shows(total.filter({ hasText: '已标记删除 1 道' })), true);

    // 「这页没问题」点完跳下一页（用户 2026-12-20：以前点了看不出变化）
    const pageOk = page.locator('[data-testid="review-page-ok"]');
    check(`${label}｜不是最后一页：按钮写着"看下一页"`, (await pageOk.innerText()).trim(), '这页没问题，看下一页');
    await pageOk.click();
    check(`${label}｜点完跳到第 2 张`,
      `${await shows(head.filter({ hasText: '第 2/2 张' }))}/${/^第 2 张/.test(await page.locator('[data-testid="review-page-title"]').innerText())}`, 'true/true');
    check(`${label}｜最后一页：按钮只写"这页没问题"`, (await pageOk.innerText()).trim(), '这页没问题');
    if (width === 390) check('手机｜按页看没有横向滚动', await noOverflow(page), true);

    // ---- 回到逐题看，剩下的一路「没问题」看完 → 入库并出答案 → 自动进第 2 步核答案 ----
    await page.locator('[data-testid="review-mode-queue"]').click();
    check(`${label}｜回到逐题看：停在还要看的第 2 张`, await shows(pageCard), true);
    const end = page.locator('[data-testid="queue-end"]');
    let clicks = 0;
    for (; clicks < 20 && !(await end.isVisible()); clicks++) {
      const key = await qcard.getAttribute('data-key', { timeout: 3000 }).catch(() => null);
      await okBig.click();
      for (let t = 0; t < 100; t++) {
        if (await end.isVisible() || (await qcard.getAttribute('data-key', { timeout: 300 }).catch(() => null)) !== key) break;
        await page.waitForTimeout(100);
      }
    }
    check(`${label}｜一路「没问题」看完（点了 ${clicks} 下）：最后一屏写着共几道、标记删除的入库时删掉，「入库并出答案」按得动；顶上写着都看完了`,
      `${await shows(end)}/${(await end.innerText()).includes(`共 ${N - 1} 道题（标记删除的 1 道入库时删掉）`)}/${await page.locator('[data-testid="queue-commit"]').isEnabled()}/${(await progress.innerText()).startsWith('要看的都看完了')}`,
      'true/true/true/true');
    await shot(page, label, '2-看完了');
    await page.click('[data-testid="queue-commit"]');
    const NC = N - 1;   // 标记删除的那道入库时删掉了
    check(`${label}｜入库、出完答案，自动进第 2 步核答案`,
      await page.waitForURL(/\/admin\/bank\/pubeng-imp[^/]*\/answers\?from=import/, { timeout: 30000 }).then(() => true).catch(() => false), true);
    page.off('dialog', onDialog);
    check(`${label}｜入库前确认一次要删几道`, dialogs.join(' | '), '入库时会删掉标记的 1 道题，删了就找不回来了。继续吗？');
    check(`${label}｜第 2 步：写着是导入的第 2 步，导入页的结果带过来了（入库 ${NC} 道、删掉 1 道、AI 出了 ${NC} 道）`,
      `${await shows(page.locator('[data-testid="answers-step"]'))}/${(await page.locator('[data-testid="answers-msg"]').innerText()).includes(`已入库 ${NC} 道题（删掉了标记的 1 道）；AI 生成了 ${NC} / ${NC} 道`)}`,
      'true/true');

    // ---- 第三期 D：核答案。第 121 页第 2 题书上手写了 B、C（都没划），替身出的答案一律是 A → 只有这一道有疑点
    //（第 4 题没划掉的 A 当了资料答案，和 AI 的一样，不算疑点） ----
    const card = page.locator('[data-testid="answers-card"]');
    const aprog = page.locator('[data-testid="answers-progress"]');
    const atoast = page.locator('[data-testid="answers-toast"]');
    const noFlag = page.locator('[data-testid="answers-no-flagged"]');
    check(`${label}｜核答案：一题一屏，有疑点的只有 1 题`, (await shows(card)) && /还剩 1 道有疑点的要看/.test(await aprog.innerText()), true);
    check(`${label}｜疑点说清书上手写 B / C、AI 答 A`, /「B \/ C」.*「A」/.test(await page.locator('[data-testid="answers-reason"]').first().innerText()), true);
    check(`${label}｜AI 的答案大字显示，选项里 A 标着`,
      `${(await page.locator('[data-testid="answers-ai"]').innerText()).trim()}/${await page.locator('[data-testid="answers-opt"].picked').getAttribute('data-letter')}`, 'A/A');
    const okBtn = page.locator('[data-testid="answers-ok"]');
    const box = await okBtn.boundingBox();
    check(`${label}｜「对，下一题」按钮看得见、够大（高 ≥ 44）`, Boolean(box) && box.height >= 44 && await okBtn.isVisible(), true);
    check(`${label}｜页面在最上面时「对，下一题」也整个在屏幕里`, await onScreenFromTop(page, okBtn), true);
    if (width === 390) check('手机｜核答案页没有横向滚动', await noOverflow(page), true);
    await shot(page, label, '3-核答案');
    // 点选项 B = 答案就是 B，确认并到下一题（没有了：有疑点的都核完了）；能撤销
    await page.locator('[data-testid="answers-opt"][data-letter="B"]').click();
    check(`${label}｜点选项 B → 改成 B 并确认、有疑点的都核完了`,
      `${await shows(noFlag)}/${(await atoast.innerText()).includes('第 2 题改成 B 并确认')}`, 'true/true');
    await page.locator('[data-testid="answers-undo"]').click();
    check(`${label}｜撤销 → 第 2 题回来了，答案还是 A、还要看`,
      `${await shows(card)}/${(await page.locator('[data-testid="answers-ai"]').innerText()).trim()}/${/还剩 1 道有疑点的要看/.test(await aprog.innerText())}`, 'true/A/true');
    if (width === 1280) { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press('b'); } else await page.locator('[data-testid="answers-opt"][data-letter="B"]').click();
    check(`${label}｜再选 B${width === 1280 ? '（按 B 键）' : ''} → 核完了`, await shows(noFlag), true);
    await page.locator('[data-testid="answers-back"]').click();
    const past = page.locator('[data-testid="answers-past"]');
    check(`${label}｜上一题：看得到刚才那一下（第 2 题改成 B），能撤销`,
      `${await shows(past)}/${(await past.innerText()).includes('第 2 题改成 B 并确认')}/${await page.locator('[data-testid="answers-past-undo"]').isVisible()}`, 'true/true/true');
    await page.locator('[data-testid="answers-resume"]').click();
    check(`${label}｜「回到要核的」→ 核完了那一屏`, await shows(noFlag), true);

    // 传一张原书答案页：第 3–7 题，第 3 题书上是 C（第 2 题刚改成 B，不放进去）
    await page.locator('[data-testid="answers-page-file"]').setInputFiles({ name: '答案页.jpg', mimeType: 'image/jpeg', buffer: await bookPage(page, 'STUBANS:3-7:A:C@3') });
    check(`${label}｜答案页比上 5 题、不一致 1 题`, await shows(page.locator('text=/比上 5 题：一致 4 题，不一致 1 题/'), 20000), true);
    check(`${label}｜第 3 题排到前面、疑点是和原书不一致`, (await shows(card)) && /原书上的答案是「C」/.test(await page.locator('[data-testid="answers-reason"]').first().innerText()), true);
    check(`${label}｜与原书一致率显示出来`, /一致 80\.0%/.test(await page.locator('[data-testid="answers-book-rate"]').innerText()), true);
    const restRow = page.locator('[data-testid="answers-rest"]');
    check(`${label}｜还有有疑点的时候，其余的折成一行（${NC} 题减去确认过的 5 道、有疑点的第 3 题）`, Number((await restRow.innerText()).match(/其余 (\d+) 题/)?.[1]), NC - 6);
    await okBtn.click();
    check(`${label}｜点「对」→ 核完了、第 3 题确认了`, `${await shows(noFlag)}/${(await atoast.innerText()).includes('第 3 题已确认（A）')}`, 'true/true');

    // 最后一步：其余没有疑点的一下全部确认并发布
    const cp = page.locator('[data-testid="answers-confirm-publish"]');
    check(`${label}｜其余没有疑点的（${NC} 题减去确认过的 6 道）一个大按钮：全部确认并发布`,
      `${Number((await cp.innerText()).match(/其余 (\d+) 道全部确认并发布/)?.[1])}/${((await cp.boundingBox())?.height || 0) >= 44}`, `${NC - 6}/true`);
    await cp.click();
    check(`${label}｜全部确认并发布 → 确认了 ${NC - 6} 题、发布了 ${NC} 道，写着已发布，${NC} 道都确认了`,
      `${await shows(page.locator(`text=/整组确认了 ${NC - 6} 题。已发布 ${NC} 道/`), 20000)}/${await shows(page.locator('[data-testid="answers-published"]'))}/${(await aprog.innerText()).includes(`已确认 ${NC} / 共 ${NC} 题`)}`,
      'true/true/true');
    await shot(page, label, '4-确认并发布了');

    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.locator('[data-testid="answers-checklist"]').click()]);
    const md = await dl.createReadStream().then(async (st) => { let t = ''; for await (const c of st) t += c; return t; });
    if (!/\.md$/.test(dl.suggestedFilename())) console.log(`    （下载的文件名：${dl.suggestedFilename()}）`);
    check(`${label}｜下载核对单：Markdown、每题一行`, `${/\.md$/.test(dl.suggestedFilename())}/${md.startsWith('# 答案核对单')}/${md.split('\n').filter((l) => /^\| (?!题 |---)/.test(l)).length}`, `true/true/${NC}`);
    // 第 2 题（逐题核对里改过题干的那道）：点选项 B 真的把答案改成了 B、确认了（不只是撤销条上这么写）
    check(`${label}｜核对单里第 2 题的答案是 B、已确认`, md.split('\n').some((l) => l.includes('改过的题干') && l.includes('| B | 已确认 |')), true);

    if (width !== 1280) await retireAll(page, page.url().match(/\/admin\/bank\/([^/]+)\/answers/)[1]);

    // ---- Word / Excel（2026-12）：只在 PC 宽度走一遍。读成文字、不用识别，资料上的答案读进核对页，入库后按资料出答案 ----
    if (width === 1280) {
      await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
      await page.locator('[data-testid="bank-import-photos"]').click();
      await page.selectOption('#imp-subject', 'pubeng');
      // 老格式 .doc：当场说清要另存为 .docx，不加进来
      await page.setInputFiles('[data-testid="import-files"]', { name: '老格式.doc', mimeType: 'application/msword',
        buffer: Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]) });
      // 认那条报错，不认页面上一直有的那句"请先另存为 .docx"的说明
      check('PC｜老版本 .doc：说清另存为 .docx、没加进来',
        `${await shows(page.locator('.alert', { hasText: /「老格式\.doc」.*另存为.*\.docx/ }))}/${await page.locator('[data-testid="import-doc"]').count()}`, 'true/0');
      // 页面读完就清空选择框（好再选同一个文件），所以在 change 那一刻记下进来的文件名
      await page.locator('[data-testid="import-files"]').evaluate((el) => {
        window.__picked = [];
        el.addEventListener('change', () => { window.__picked.push(...[...el.files].map((f) => f.name)); }, { capture: true });
      });
      await page.setInputFiles('[data-testid="import-files"]', [
        { name: '单元练习.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from(makeDocx(SAMPLE_DOCX_BODY, { numbering: true })) },
        { name: '选择题.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(makeXlsx(SAMPLE_XLSX_SHEETS)) },
      ]);
      // 先证明两份文件真的进了 input（setInputFiles 失败时不抛错，见 CLAUDE.md）
      check('PC｜两份文件进了选择框', await page.evaluate(() => window.__picked.join(',')), '单元练习.docx,选择题.xlsx');
      const docTiles = page.locator('[data-testid="import-doc"]');
      check('PC｜Word、Excel 各列成一块，写着分成几段、已读出（不是照片的"清楚"）',
        `${await shows(docTiles.nth(1))}/${await docTiles.count()}/${(await page.locator('[data-testid="import-doc-summary"]').allInnerTexts()).map((t) => /分成 1 段/.test(t)).join(',')}/${(await page.locator('[data-testid="import-qc"]').allInnerTexts()).join(',')}`,
        'true/2/true,true/注意,已读出');
      check('PC｜Word 里有图：提醒导入不了', /图/.test(await docTiles.first().innerText()), true);
      const start = page.locator('[data-testid="import-start"]');
      check('PC｜没有照片：按钮是「开始拆题」、按得动', `${(await start.innerText()).trim()}/${await start.isEnabled()}`, '开始拆题/true');
      await start.click();
      await page.waitForURL(/\/admin\/import\/imp-/, { timeout: 30000 });
      check('PC｜开始后直接是识别中（不排队识别）', (await page.locator('[data-testid="import-status"]').innerText()).trim(), '识别中');
      await tick(page);
      const review = page.locator('[data-testid="import-review"]');
      check('PC｜醒来一次就拆完，变成核对（默认逐题看、有要看的）', `${await shows(review, 20000)}/${await shows(page.locator('[data-testid="queue-card"]'))}`, 'true/true');
      // 这一段按页看（一段一段对资料答案）
      await page.locator('[data-testid="review-mode-pages"]').click();
      check('PC｜第 1 段写明来自哪个 Word', /第 1 段 · Word.*「单元练习\.docx」第 1\/1 段/.test(await page.locator('[data-testid="review-page-title"]').innerText()), true);
      const dq = page.locator('[data-testid="review-question"]');
      check(`PC｜Word 拆出 ${DOC_ANS.length} 道，资料答案（题后的和文末答案表的）都读进来了`,
        (await dq.locator('[data-testid="review-answer"]').evaluateAll((els) => els.map((e) => e.value))).join(','), DOC_ANS.join(','));
      check('PC｜题后的解析也读进来了', await dq.first().locator('[data-testid="review-explanation"]').inputValue(), DOC_EXPL);
      check('PC｜选择题的资料答案是单行框', await dq.first().locator('[data-testid="review-answer"]').evaluate((el) => el.tagName), 'INPUT');
      check('PC｜文档的段没有「重拍」', await page.locator('[data-testid="review-retake"]').count(), 0);
      await page.locator('[data-testid="review-next"]').click();
      check('PC｜第 2 段是 Excel，答案列读进来了（Word 的答案表没串过来）',
        `${/Excel.*「选择题\.xlsx」/.test(await page.locator('[data-testid="review-page-title"]').innerText())}/${(await dq.locator('[data-testid="review-answer"]').evaluateAll((els) => els.map((e) => e.value))).join(',')}`,
        `true/${XLSX_ANS.join(',')}`);
      // 最后一段点「这页没问题」，可疑处在第 1 段：留在原地、说还剩几处，「去第一处可疑」回到第 1 段
      const leftN = Number((await page.locator('[data-testid="review-head"]').innerText()).match(/还剩 (\d+) 处可疑/)?.[1]);
      await page.locator('[data-testid="review-page-ok"]').click();
      const allDone = page.locator('[data-testid="review-all-done"]');
      check('PC｜最后一段点完：留在第 2 段，说还有几处可疑没处理',
        `${leftN > 0}/${await shows(allDone)}/${/^第 2 段/.test(await page.locator('[data-testid="review-page-title"]').innerText())}/${(await allDone.innerText()).includes(`还有 ${leftN} 处可疑没处理`)}`, 'true/true/true/true');
      await page.locator('[data-testid="review-goto-issue"]').click();
      check('PC｜「去第一处可疑」→ 回到第 1 段，提示收起',
        `${await shows(page.locator('[data-testid="review-head"]', { hasText: '第 1/2 段' }))}/${await allDone.count()}`, 'true/0');
      // 带图的那道标了可疑（要看图）：只看有可疑处的页 → 这页没问题 → 入库
      await page.locator('[data-testid="review-only-issues"]').check();
      check('PC｜带图的题标成可疑（要看图）', await shows(page.locator('[data-testid="review-issue"]', { hasText: '要看图' })), true);
      await page.locator('[data-testid="review-page-ok"]').click();
      const commitBtn = page.locator('[data-testid="review-commit"]');
      check('PC｜可疑处清零、可以入库', (await shows(page.locator('[data-testid="review-head"]', { hasText: '还剩 0 处可疑' }))) && await commitBtn.isEnabled(), true);
      check('PC｜点完最后一处可疑：说都看完了、可以入库；按钮写着入库并出答案',
        `${(await page.locator('[data-testid="review-all-done"]').innerText()).trim()}/${(await commitBtn.innerText()).trim()}`, '都看完了，可以入库。/入库并出答案');
      await commitBtn.click();
      const ND = DOC_ANS.length + XLSX_ANS.length;
      check(`PC｜入库 ${ND} 道、AI 出答案时 ${ND} 道都按资料上的答案出`,
        await shows(page.locator(`text=/已入库 ${ND} 道题；AI 生成了 ${ND} \\/ ${ND} 道.*其中 ${ND} 道按资料上的答案出/`), 20000), true);

      // 翻译、简答、论述的资料答案是题后的大段文字（没写「答案」）：核对页用多行框、几行都在
      // （以前是单行框：一千多字的论述答案看不全，一改浏览器还把换行吞掉。2026-12，用户的复习资料）
      const LONG_ANS = ['I have been learning English for three years.', 'Every morning I read aloud for half an hour.', 'Now I can talk with foreign friends.'];
      await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
      await page.locator('[data-testid="bank-import-photos"]').click();
      await page.selectOption('#imp-subject', 'pubeng');
      await page.locator('[data-testid="import-files"]').evaluate((el) => {
        window.__picked = [];
        el.addEventListener('change', () => { window.__picked.push(...[...el.files].map((f) => f.name)); }, { capture: true });
      });
      await page.setInputFiles('[data-testid="import-files"]', { name: '段落翻译.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: Buffer.from(makeDocx(['一、段落翻译', { text: '【paragraph_translate】1. 把下面这段话译成英文。', bold: true }, ...LONG_ANS])) });
      check('PC｜段落翻译的 Word 进了选择框', await page.evaluate(() => window.__picked.join(',')), '段落翻译.docx');
      await page.locator('[data-testid="import-start"]').click();
      await page.waitForURL(/\/admin\/import\/imp-/, { timeout: 30000 });
      await tick(page);
      check('PC｜段落翻译拆完、进了核对', await shows(review, 20000), true);
      const paraJob = new URL(page.url()).pathname.split('/').pop();
      await page.locator('[data-testid="review-mode-pages"]').click();
      // 题目整行加粗：读出来的文字里标着【加粗】交给拆题，给人看的原文里去掉记号、加粗显示（2026-12-20）
      await page.locator('summary', { hasText: '看这一段的原文' }).click();
      const src = page.locator('[data-testid="source-text"]');
      check('PC｜原文里加粗的题目那一行加粗显示，看不到【加粗】记号',
        `${await shows(src.locator('strong', { hasText: '把下面这段话译成英文' }))}/${(await src.innerText().catch(() => '')).includes('加粗')}`, 'true/false');
      const longBox = page.locator('[data-testid="review-question"]').first().locator('[data-testid="review-answer"]');
      check('PC｜翻译题的资料答案：多行框、看得见、三行都在（换行没被吞掉）',
        `${await shows(longBox)}/${JSON.stringify(await longBox.evaluate((el) => [el.tagName, el.value, el.rows]))}`,
        `true/${JSON.stringify(['TEXTAREA', LONG_ANS.join('\n'), 3])}`);

      // 分批拆题：一批限流试满 3 次没拆成——页面上列出每一批拆好了没有、没拆成的原因；重拆按钮只拆没拆成的那批
      // （2026-12 用户："把已经拆过的题保留，只重新拆那些拆题失败的"）。任务用接口建：5 段文字、第 5 段带故障标记
      const api = (path, method = 'GET', body) => page.evaluate(async ([p, m, b]) => {
        const r = await fetch(`/api${p}`, { method: m, headers: { Authorization: `Bearer ${localStorage.getItem('eng1300_token')}`, 'Content-Type': 'application/json' },
          body: b ? JSON.stringify(b) : undefined });
        return r.json();
      }, [path, method, body]);
      const qs = (from) => Array.from({ length: 3 }, (_, i) => `${from + i}. 第${from + i}题：下面哪一项说法正确？\nA) 甲  B) 乙  C) 丙  D) 丁`).join('\n');
      const fj = (await api('/admin/import/jobs', 'POST', { subjectCode: 'pubeng', title: '分批拆题' })).id;
      for (let k = 1; k <= 5; k++) {
        await api(`/admin/import/jobs/${fj}/pages/${k}`, 'PUT', { text: qs((k - 1) * 3 + 1) + (k === 5 ? '\nSTUBSPLITFLAKY' : ''),
          source: { kind: 'docx', filename: '分批.docx', part: k, parts: 5 } });
      }
      await api(`/admin/import/jobs/${fj}/start`, 'POST', {});
      await fetch(`${STUB}/stats?reset=1`);
      await fetch(`${STUB}/stats?flaky=3&flakyStatus=500`);
      await page.goto(`${BASE}/admin/import/${fj}`, { waitUntil: 'networkidle' });
      await tick(page);
      const sp = page.locator('[data-testid="split-progress"]');
      const textOf = (loc) => loc.innerText({ timeout: 3000 }).catch(() => '');
      check('PC｜拆题中：写着分几批、拆好了几批，没拆成的那批说了原因、会自动再试',
        `${await shows(page.locator('[data-testid="split-done"]', { hasText: '1' }), 15000)}/${/分 2 批.*已拆好 1 批/.test(await textOf(sp))}/${/第 5 段：AI 服务报错（HTTP 500.*会自动再试/.test(await textOf(sp))}`,
        'true/true/true');
      await tick(page); await tick(page);
      const pieces = page.locator('[data-testid="split-pieces"] li');
      check('PC｜试满 3 次：任务失败，逐批列出——第 1–4 段已拆好、第 5 段没拆成（带原因）',
        `${await shows(page.locator('[data-testid="import-status"]', { hasText: '失败' }), 15000)}/${await shows(pieces.nth(1))}/${(await pieces.evaluateAll((els) => els.map((e) => e.dataset.status))).join(',')}/${/第 5 段.*没拆成.*HTTP 500.*第 3 次/.test(await textOf(pieces.nth(1)))}/${/第 1–4 段.*已拆好/.test(await textOf(pieces.nth(0)))}`,
        'true/true/已拆,失败/true/true');
      const rs = page.locator('[data-testid="resplit"]');
      check('PC｜重拆按钮写明只拆没拆成的 1 批、点得动', `${(await textOf(rs)).trim()}/${await rs.isEnabled().catch(() => false)}`, '重新拆题（只拆没拆成的 1 批）/true');
      await fetch(`${STUB}/stats?reset=1`);
      await rs.click();
      check('PC｜点了之后回到拆题中', await shows(page.locator('[data-testid="import-status"]', { hasText: '拆题中' }), 15000), true);
      await tick(page);
      const log = await (await fetch(`${STUB}/stats`)).json();
      check('PC｜只重拆了第 5 段那一批（1 次调用），拆完进逐段核对、15 道题都在',
        `${log.splitCalls}/${log.splitLog.map((c) => c.pages.join('+')).join(',')}/${await shows(review, 20000)}/${(await api(`/admin/import/jobs/${fj}`)).draft.sections.flatMap((x) => x.questions).length}`,
        '1/5/true/15');
      await page.locator('[data-testid="review-mode-pages"]').click();

      // 保存时网络一直不通：重试几次还不行，说清"没成功、填的内容还在"，改的字留在框里（不是一句 Failed to fetch）
      const stemBox = page.locator('[data-testid="review-question"]').first().locator('[data-testid="review-stem"]');
      const dropAll = (route) => (route.request().method() === 'PATCH' ? route.abort('failed') : route.continue());
      await page.route('**/api/admin/import/jobs/*/questions/*', dropAll);
      await stemBox.fill('断网时改的题干');
      await page.locator('[data-testid="review-question"]').first().locator('[data-testid="review-save"]').click();
      const netErr = page.locator('text=/保存没成功：网络没连上（自动重试了 3 次还是不行）.*填的内容还在/');
      check('PC｜保存一直断网：报"保存没成功、网络没连上、内容还在"，改的字还在框里，没有英文的 Failed to fetch',
        `${await shows(netErr, 20000)}/${await stemBox.inputValue()}/${await page.locator('text=Failed to fetch').count()}`, 'true/断网时改的题干/0');
      await page.unroute('**/api/admin/import/jobs/*/questions/*', dropAll);
      await api(`/admin/import/jobs/${fj}/abandon`, 'POST', {});

      // 限流（429）：页面说"服务商限流了，已经自动放慢、等它缓过来接着拆，不用点重新拆题"
      const bj = (await api('/admin/import/jobs', 'POST', { subjectCode: 'pubeng', title: '限流' })).id;
      await api(`/admin/import/jobs/${bj}/pages/1`, 'PUT', { text: `${qs(1)}\nSTUBSPLITFLAKY`, source: { kind: 'docx', filename: '限流.docx', part: 1, parts: 1 } });
      await api(`/admin/import/jobs/${bj}/start`, 'POST', {});
      await fetch(`${STUB}/stats?reset=1`);
      await fetch(`${STUB}/stats?flaky=3&flakyStatus=429`);
      await page.goto(`${BASE}/admin/import/${bj}`, { waitUntil: 'networkidle' });
      await tick(page);
      const busyNote = page.locator('[data-testid="split-busy"]');
      check('PC｜被限流：写着服务商限流、已经自动放慢、不用点重新拆题；那一批写着几分钟后再试；没有重拆按钮',
        `${await shows(busyNote, 15000)}/${/限流.*自动放慢.*不用点「重新拆题」/.test(await textOf(busyNote))}/${/1 分钟后再试/.test(await textOf(sp))}/${await page.locator('[data-testid="resplit"]').count()}`,
        'true/true/true/0');

      // 刷新进度时网络断了（自动重试几次都不行）：不停在报错上，写"正在重连"，网络好了接着刷
      let gets = 0;
      const dropGets = (route) => (route.request().method() === 'GET' ? (gets++, route.abort('failed')) : route.continue());
      await page.route(`**/api/admin/import/jobs/${bj}`, dropGets);
      const stale = page.locator('[data-testid="import-stale"]');
      check('PC｜刷新进度断网：写着正在重连，上一次刷到的进度还在页面上', `${await shows(stale, 25000)}/${await shows(busyNote, 1000)}`, 'true/true');
      await page.unroute(`**/api/admin/import/jobs/${bj}`, dropGets);
      check('PC｜网络好了：接着刷，"正在重连"那行没了（刷新没有停）', await stale.waitFor({ state: 'hidden', timeout: 25000 }).then(() => true).catch(() => false), true);
      check('PC｜（前提）刷新进度那几次确实被掐断了，而且自动重试过（不止 1 次）', gets > 1, true);
      await api(`/admin/import/jobs/${bj}/abandon`, 'POST', {});

      // 按采分点判的题（段落翻译、名词解释、简答、论述）在核答案页：逐点列出来、能就地改、能撤销（2026-12-22）。
      // 以前这一页只看 answer，这类题一律"还没有答案"、「对」点不了，「改」了也没改到判分用的采分点。
      // 用户在手机上核，所以在手机宽度走；替身拆的采分点不出自资料，正好排进有疑点的
      const paraIssues = (await api(`/admin/import/jobs/${paraJob}`)).issues.filter((i) => !i.resolved).map((i) => i.id);
      if (paraIssues.length) await api(`/admin/import/jobs/${paraJob}/issues/resolve`, 'POST', { ids: paraIssues });
      const paraExam = (await api(`/admin/import/jobs/${paraJob}/commit`, 'POST', {})).examId;
      await api(`/admin/bank/exams/${paraExam}/ai-answers`, 'POST', {});
      const paraPoints = async () => (await api(`/admin/bank/exams/${paraExam}`)).sections.flatMap((s) => s.questions)[0];
      const aiPts = (await paraPoints()).items.map((it) => it.answer);
      check('手机｜（前提）段落翻译入库了，AI 拆了不止一个采分点', Boolean(paraExam) && aiPts.length > 1, true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${BASE}/admin/bank?course=pubeng-main`, { waitUntil: 'networkidle' });
      const goPara = page.locator(`[data-testid="list-answers"][href="/admin/bank/${paraExam}/answers"]`);
      await goPara.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await shot(page, '手机', 'list');
      check('手机｜章节列表里这一章（答案没确认）默认的按钮是「核答案」', await shows(goPara), true);
      await goPara.click({ timeout: 3000 }).catch(() => {});
      const pCard = page.locator('[data-testid="answers-card"]');
      const pList = page.locator('[data-testid="answers-points"] li');
      check('手机｜采分点一条条列出来、和库里的一样，「对」点得动',
        `${await shows(pCard)}/${(await pList.allInnerTexts()).map((t) => t.trim()).join('|')}/${await page.locator('[data-testid="answers-ok"]').isEnabled({ timeout: 3000 }).catch(() => false)}`,
        `true/${aiPts.join('|')}/true`);
      check('手机｜疑点说清哪几个采分点资料里找不到；资料上的答案展开着、能对着看',
        `${(await textOf(page.locator('[data-testid="answers-reason"]').first())).includes(`第 ${aiPts.map((_, k) => k + 1).join('、')} 个采分点在资料答案里找不到`)}/${await shows(page.locator('[data-testid="answers-reference"] .passage', { hasText: LONG_ANS[1] }))}`, 'true/true');
      await shot(page, '手机', 'points-card');
      await page.locator('[data-testid="answers-fix"]').click();
      const pRows = page.locator('.points-editor .point-row');
      check('手机｜点「改」：每个采分点一个框；改的时候没有「对」（按下去确认的是改之前的）',
        `${await shows(pRows.first())}/${await pRows.count()}/${await page.locator('[data-testid="answers-ok"]').count()}`, `true/${aiPts.length}/0`);
      await pRows.nth(0).locator('textarea').fill(LONG_ANS[0]);
      await pRows.nth(1).locator('button', { hasText: '删除这一点' }).click();
      await page.locator('.points-editor button', { hasText: '加一个采分点' }).click();
      check('手机｜新加的一点还空着时存不了', await page.locator('[data-testid="answers-fix-save"]').isDisabled(), true);
      await pRows.last().locator('textarea').fill(LONG_ANS[2]);
      check('手机｜改采分点那一屏不横向滚动', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await shot(page, '手机', 'points-edit');
      // 几个采分点加起来比一屏长：滚到最上面，保存也整个在屏幕里、按得到；平时那份只读的列表收起来了
      await page.evaluate(() => window.scrollTo(0, 0));
      check('手机｜改采分点时保存贴在屏幕底下、整个看得见；只读的采分点列表收起来',
        `${await inView(page.locator('[data-testid="answers-fix-save"]'))}/${await pList.count()}`, 'true/0');
      await page.locator('[data-testid="answers-fix-save"]').click();
      const pToast = page.locator('[data-testid="answers-toast"]');
      const edited = [LONG_ANS[0], ...aiPts.slice(2), LONG_ANS[2]];
      check('手机｜存完自动确认：说改了哪一题', `${await shows(pToast.filter({ hasText: '已改并确认' }))}/${await shows(page.locator('[data-testid="answers-no-flagged"]'))}`, 'true/true');
      const afterFix = await paraPoints();
      check('手机｜库里判分用的采分点真的改了：第 1 点换了字、第 2 点删了、多了新加的一点，已确认',
        `${afterFix.items.map((it) => it.answer).join('|')}/${afterFix.answer_state}`, `${edited.join('|')}/已确认`);
      await page.locator('[data-testid="answers-undo"]').click();
      check('手机｜撤销：这道题回到眼前', await shows(pCard), true);
      const undone = await paraPoints();
      check('手机｜  采分点改回原来那几条（删掉的加回来排在最后）、退回待核',
        `${undone.items.map((it) => it.answer).join('|')}/${undone.answer_state}`, `${[aiPts[0], ...aiPts.slice(2), aiPts[1]].join('|')}/待核`);
      await page.locator('[data-testid="answers-ok"]').click();
      check('手机｜点「对」：说确认了几个采分点，这一章核完了、给「发布」',
        `${await shows(pToast.filter({ hasText: `已确认（${aiPts.length} 个采分点）` }))}/${await shows(page.locator('[data-testid="answers-publish"]'))}`, 'true/true');
      await shot(page, '手机', 'points-done');
      // 核完一章接着核下一章：前面 Word 那一章的答案还没确认
      const nextBtn = page.locator('[data-testid="answers-next-exam"]');
      check('手机｜下一章的按钮整个在屏幕里（章名长就折行，不顶出去）', `${await inView(nextBtn)}/${await noOverflow(page)}`, 'true/true');
      const nextHref = await nextBtn.getAttribute('href', { timeout: 5000 }).catch(() => null);
      const wantNext = (await api('/admin/bank/exams?courseCode=pubeng-main')).exams
        .filter((x) => x.exam_id !== paraExam && x.missing_answer_count > 0).map((x) => `/admin/bank/${x.exam_id}/answers`);
      check('手机｜给了下一章的入口，是这门课里另一个还没核完的', `${wantNext.length > 0}/${wantNext.includes(nextHref)}`, 'true/true');
      await nextBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForURL((u) => u.pathname === nextHref, { timeout: 5000 }).catch(() => {});
      check('手机｜到了下一章：上一章的撤销条没带过来', `${new URL(page.url()).pathname === nextHref}/${await shows(page.locator('[data-testid="answers-head"]'))}/${await pToast.count()}`, 'true/true/0');
      // 核完回到章节列表：「已确认答案」是满的（以前那一栏叫「已校对」，核完、发布了还是 0，用户 2026-12-22 要改的）
      await page.goto(`${BASE}/admin/bank?course=pubeng-main`, { waitUntil: 'networkidle' });
      const paraRow = page.locator('table.table tbody tr').filter({ has: page.locator(`[data-testid="list-bank"][href="/admin/bank/${paraExam}"]`) });
      await paraRow.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      check('手机｜核完回到章节列表：这一章已确认 1 / 1，不再给「核答案」',
        `${(await paraRow.locator('td[data-label="已确认答案"]').innerText({ timeout: 3000 }).catch(() => '没有')).trim()}／${await paraRow.locator('[data-testid="list-answers"]').count()}`, '1 / 1／0');
      await shot(page, '手机', 'list-after');
      await page.setViewportSize({ width: 1280, height: 900 });

      // 模型把选项丢了（2026-12 用户的 Word 资料：62 处「选项不齐，认出 0 个」）。拆题时已经自动从原文找回；
      // 这次上线之前拆好的草稿选项是空的，核对页上一键找回。在手机宽度上点（用户是在手机上核对的）
      const oj = (await api('/admin/import/jobs', 'POST', { subjectCode: 'pubeng', title: '找回选项' })).id;
      await api(`/admin/import/jobs/${oj}/pages/1`, 'PUT', { text: ['一、单项选择题',
        '1. 学习过程中，下面不属于学习者因素的是（ ）', 'A. 已有知识  B. 学习动机  C. 教室灯光  D. 认知风格', '答案：C',
        '2. 下列关于记忆叙述正确的是（ ）', 'A. 记忆只有一种  B. 遗忘先快后慢', 'C. 复述没有作用  D. 记忆与理解无关',
        '3. 这道题原文里没有选项（ ）', '答案：A'].join('\n'), source: { kind: 'docx', filename: '复习资料.docx', part: 1, parts: 1 } });
      await api(`/admin/import/jobs/${oj}/start`, 'POST', {});
      await fetch(`${STUB}/stats?reset=1`);
      await fetch(`${STUB}/stats?dropOptions=1`);
      await page.goto(`${BASE}/admin/import/${oj}`, { waitUntil: 'networkidle' });
      await tick(page);
      check('PC｜拆完进核对', await shows(review, 20000), true);
      const ojQs = (await api(`/admin/import/jobs/${oj}`)).draft.sections.flatMap((x) => x.questions);
      check('PC｜拆题时模型没给选项，已经从原文找回：第 1、2 题四个选项，第 3 题（原文没有）空的',
        ojQs.map((x) => (x.options || []).length).join(','), '4,4,0');
      for (const x of ojQs.slice(0, 2)) await api(`/admin/import/jobs/${oj}/questions/${x.id}`, 'PATCH', { options: null });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${BASE}/admin/import/${oj}`, { waitUntil: 'networkidle' });
      await page.locator('[data-testid="review-mode-pages"]').click();
      const fillRow = page.locator('[data-testid="fill-options-row"]');
      const fillBtn = page.locator('[data-testid="fill-options"]');
      check('手机｜选项空着的草稿：写着 3 道选择题的选项不齐，「从原文找回选项」看得见、在屏幕里、点得动（高 44px）',
        `${await shows(fillRow, 15000)}/${/3 道选择题的选项不齐/.test(await textOf(fillRow))}/${await fillBtn.isEnabled({ timeout: 3000 }).catch(() => false)}/${await fillBtn.evaluate((el) => { const r = el.getBoundingClientRect(); return r.right <= window.innerWidth && r.height >= 44; }, null, { timeout: 3000 }).catch(() => false)}`,
        'true/true/true/true');
      await fillBtn.click({ timeout: 3000 }).catch(() => {});
      const fillMsg = page.locator('text=/从原文找回了 2 道题的选项；还有 1 道在原文里没找到/');
      const optBox = page.locator('[data-testid="review-question"]').first().locator('textarea[placeholder^="选项"]');
      check('手机｜点了：说找回了 2 道、1 道原文里没有；第 1 题的选项框里是原文的四个；不齐的只剩 1 道',
        `${await shows(fillMsg, 15000)}/${(await optBox.inputValue().catch(() => '')).split('\n').join('|')}/${/1 道选择题的选项不齐/.test(await textOf(fillRow))}`,
        'true/A. 已有知识|B. 学习动机|C. 教室灯光|D. 认知风格/true');
      await page.setViewportSize({ width: 1280, height: 900 });
      await api(`/admin/import/jobs/${oj}/abandon`, 'POST', {});
    }

    check(`${label}｜整个过程没有页面报错`, errors.join(' | ') || '无', '无');
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
