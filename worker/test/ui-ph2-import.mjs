// 改进阶段 2 第三期·AI 拆题导入页的浏览器检查，由 ui-ph2-import.sh 准备好服务后调用。
// 替身看不懂图：测试照片是在浏览器里画出来的一页"书"（JPEG），末尾接一段标记（STUBPAGE:<转写稿页码>:…），
// JPEG 解码器不管文件尾巴，页面原样上传（已经是 JPEG、长边不超过 2400），替身按标记回那一页的转写稿。
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';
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
try {
  for (const [width, height, label] of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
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
    check(`${label}｜识别、拆题完，页面自己变成逐页核对`, await shows(review, 20000), true);
    const head = page.locator('[data-testid="review-head"]');
    check(`${label}｜顶上写着第几张、还剩几处可疑（有）`, /第 1\/2 张 · 还剩 [1-9]\d* 处可疑/.test(await head.innerText()), true);
    check(`${label}｜还有可疑处：入库按钮按不了`, await page.locator('[data-testid="review-commit"]').isDisabled(), true);
    const qs1 = page.locator('[data-testid="review-question"]');
    check(`${label}｜第 1 张（第 121 页）的题都列出来了`, await qs1.count(), TRUTH_PAGES.find((p) => p.page === 121).questions.length);
    const hw = page.locator('[data-testid="review-handwritten"]');
    const hwText = (await hw.allInnerTexts()).join(' | ');
    check(`${label}｜两个都没划的写明没采用；划掉了 B 的写明用的是没划掉的 A`,
      `${await hw.count()}/${await shows(hw.first())}/${hwText.includes('书上手写了 B / C，都没划掉，看不出哪个算数——没当资料答案用')}/${hwText.includes('书上手写的：A（划掉了 B），已经当资料答案用了')}`,
      '2/true/true/true');
    const q4 = qs1.filter({ has: page.locator('[data-testid="review-handwritten"]', { hasText: '划掉了 B' }) });
    check(`${label}｜划掉了 B 的那道，资料答案框里就是 A`, await q4.locator('[data-testid="review-answer"]').inputValue(), 'A');
    // 第 2 题看不出哪个算数：第 1 张只有这一处可疑，就标在那道题上；看过了点「没问题」
    const q2Issue = qs1.locator('[data-testid="review-issue"]', { hasText: '都没划掉' });
    check(`${label}｜第 1 张只有一处可疑：第 2 题手写了「B」和「C」、都没划掉`,
      `${await shows(q2Issue)}/${await page.locator('[data-testid="review-page"] [data-testid="review-issue"]').count()}/${/「B」和「C」/.test(await q2Issue.innerText())}`, 'true/1/true');
    await q2Issue.locator('[data-testid="review-issue-ok"]').click();
    check(`${label}｜点了「没问题」：第 1 张没有可疑处了`, await shows(page.locator('[data-testid="review-clean"]')), true);

    // 改一道题的题干。保存那一下网络断了一次（浏览器报 Failed to fetch）：自动重发，照样存上
    //（2026-12，用户："有的时候保存 Failed to fetch"）
    let dropped = 0;
    const dropOnce = (route) => (route.request().method() === 'PATCH' && dropped < 1 ? (dropped++, route.abort('failed')) : route.continue());
    await page.route('**/api/admin/import/jobs/*/questions/*', dropOnce);
    await qs1.first().locator('[data-testid="review-stem"]').fill('改过的题干 ____ 。');
    await qs1.first().locator('[data-testid="review-save"]').click();
    const savedNote = page.locator('[data-testid="review-question"]').first().locator('text=改过：stem');
    check(`${label}｜保存时网络断了一次：自动重发、存上了，标出改过，没有报错`,
      `${await shows(savedNote)}/${dropped}/${await page.locator('.alert, [role="alert"]').filter({ hasText: '没成功' }).count()}`, 'true/1/0');
    await page.unroute('**/api/admin/import/jobs/*/questions/*', dropOnce);
    check(`${label}｜改过的字还在`, await qs1.first().locator('[data-testid="review-stem"]').inputValue(), '改过的题干 ____ 。');

    // 删题只打标记（用户 2026-12-20）：点「删掉这道」不弹确认、题还在、变灰、能撤销；勾选几道一起标；入库时才真的删
    // 标第 1 张的最后两道（第 16、17 题）：后面核答案用到的是第 2–7 题
    const dialogs = [];
    const onDialog = (d) => { dialogs.push(d.message()); };   // 第 88 行那个统一点「确定」，这里只记下弹了什么
    page.on('dialog', onDialog);
    const n1 = TRUTH_PAGES.find((p) => p.page === 121).questions.length;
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
    // 刷新页面标记还在（存在服务端，不在页面上）
    await page.reload({ waitUntil: 'networkidle' });
    check(`${label}｜刷新之后标记还在`, await shows(page.locator('[data-testid="review-marked-total"]', { hasText: '已标记删除 2 道' })), true);
    await qA.locator('[data-testid="review-undelete"]').click();
    check(`${label}｜撤销其中一道：剩 1 道`, await shows(total.filter({ hasText: '已标记删除 1 道' })), true);

    // 「这页没问题」点完跳下一页（用户 2026-12-20：以前点了看不出变化）
    const pageOk = page.locator('[data-testid="review-page-ok"]');
    check(`${label}｜不是最后一页：按钮写着"看下一页"`, (await pageOk.innerText()).trim(), '这页没问题，看下一页');
    await pageOk.click();
    check(`${label}｜点完跳到第 2 张`,
      `${await shows(page.locator('[data-testid="review-head"]', { hasText: '第 2/2 张' }))}/${/^第 2 张/.test(await page.locator('[data-testid="review-page-title"]').innerText())}`, 'true/true');
    check(`${label}｜最后一页：按钮只写"这页没问题"`, (await pageOk.innerText()).trim(), '这页没问题');

    // 只看有可疑处的页 → 第 2 张（乱码、两次识别不一致）
    await page.locator('[data-testid="review-only-issues"]').check();
    check(`${label}｜只看有可疑处的页：跳到第 2 张`, await shows(page.locator('[data-testid="review-head"]', { hasText: '第 2/2 张' })), true);
    check(`${label}｜可疑处标出来了（黄底、带原因）`, (await page.locator('[data-testid="review-issue"]').count()) > 0 && /乱码|不一致/.test(await page.locator('[data-testid="review-issue"]').first().innerText()), true);
    await page.locator('[data-testid="review-page-ok"]').click();
    check(`${label}｜这页没问题 → 可疑处清零、可以入库`,
      (await shows(page.locator('[data-testid="review-head"]', { hasText: '还剩 0 处可疑' }))) && await page.locator('[data-testid="review-commit"]').isEnabled(), true);
    check(`${label}｜最后一页点完留在原地，说都看完了、入库时删掉标记的 1 道`,
      `${(await page.locator('[data-testid="review-all-done"]').innerText()).trim()}/${(await page.locator('[data-testid="review-commit"]').innerText()).trim()}`,
      '都看完了，可以入库（入库时删掉标记的 1 道）。/入库（删掉标记的 1 道）');
    if (width === 390) check('手机｜核对页没有横向滚动', await noOverflow(page), true);

    await page.click('[data-testid="review-commit"]');
    const done = page.locator('[data-testid="import-done"]');
    check(`${label}｜入库了，给出去校对页的链接`, await shows(done, 20000), true);
    page.off('dialog', onDialog);
    check(`${label}｜入库前确认一次要删几道`, dialogs.join(' | '), '入库时会删掉标记的 1 道题，删了就找不回来了。继续吗？');
    const NC = N - 1;   // 标记删除的那道入库时删掉了
    check(`${label}｜入库 ${NC} 道题（删掉了标记的 1 道）、AI 接着出了答案`, await shows(page.locator(`text=/已入库 ${NC} 道题（删掉了标记的 1 道）；AI 生成了 ${NC} \\/ ${NC} 道/`), 20000), true);
    await done.locator('a').click();
    check(`${label}｜点过去是这一章的校对页`, await page.waitForURL(/\/admin\/bank\/pubeng-imp/, { timeout: 10000 }).then(() => true).catch(() => false), true);

    // ---- 第三期 D：核答案。第 121 页第 2 题书上手写了 B、C（都没划），替身出的答案一律是 A → 只有这一道有疑点
    //（第 4 题没划掉的 A 当了资料答案，和 AI 的一样，不算疑点） ----
    await page.locator('[data-testid="bank-answers-link"]').click();
    const card = page.locator('[data-testid="answers-card"]');
    check(`${label}｜核答案：一题一屏，有疑点的只有 1 题`, (await shows(card)) && /有疑点 1 题/.test(await page.locator('[data-testid="answers-head"]').innerText()), true);
    check(`${label}｜疑点说清书上手写 B / C、AI 答 A`, /「B \/ C」.*「A」/.test(await page.locator('[data-testid="answers-reason"]').first().innerText()), true);
    check(`${label}｜AI 的答案大字显示`, (await page.locator('[data-testid="answers-ai"]').innerText()).trim(), 'A');
    const okBtn = page.locator('[data-testid="answers-ok"]');
    const box = await okBtn.boundingBox();
    check(`${label}｜「对」按钮看得见、够大（高 ≥ 44）`, Boolean(box) && box.height >= 44 && await okBtn.isVisible(), true);
    if (width === 390) check('手机｜核答案页没有横向滚动', await noOverflow(page), true);
    await page.locator('[data-testid="answers-fix"]').click();
    await page.locator('[data-testid="answers-fix-choices"] button', { hasText: 'B' }).click();
    check(`${label}｜「改」成 B → 这题已改并确认、没有有疑点的了`, (await shows(page.locator('text=第 2 题已改并确认'))) && await shows(page.locator('[data-testid="answers-no-flagged"]')), true);

    // 传一张原书答案页：第 3–7 题，第 3 题书上是 C（第 2 题刚改成 B，不放进去）
    await page.locator('[data-testid="answers-page-file"]').setInputFiles({ name: '答案页.jpg', mimeType: 'image/jpeg', buffer: await bookPage(page, 'STUBANS:3-7:A:C@3') });
    check(`${label}｜答案页比上 5 题、不一致 1 题`, await shows(page.locator('text=/比上 5 题：一致 4 题，不一致 1 题/'), 20000), true);
    check(`${label}｜第 3 题排到前面、疑点是和原书不一致`, (await shows(card)) && /原书上的答案是「C」/.test(await page.locator('[data-testid="answers-reason"]').first().innerText()), true);
    check(`${label}｜与原书一致率显示出来`, /一致 80\.0%/.test(await page.locator('[data-testid="answers-book-rate"]').innerText()), true);
    await okBtn.click();
    check(`${label}｜点「对」→ 第 3 题确认了`, await shows(page.locator('text=第 3 题已确认')), true);

    const rest = page.locator('[data-testid="answers-rest"]');
    const restN = Number((await rest.innerText()).match(/其余 (\d+) 题/)?.[1]);
    check(`${label}｜其余没有疑点的折成一行（${NC} 题减去确认过的 6 道）`, restN, NC - 6);
    await page.locator('[data-testid="answers-confirm-rest"]').click();
    // 提示先出来、数据随后重读：等"其余"那一行没了再看顶上的计数
    const restGone = await rest.waitFor({ state: 'detached', timeout: 15000 }).then(() => true).catch(() => false);
    check(`${label}｜整组确认 → 全部确认`, (await shows(page.locator(`text=整组确认了 ${NC - 6} 题`))) && restGone && /已确认 (\d+) \/ 共 \1 题/.test(await page.locator('[data-testid="answers-head"]').innerText()), true);

    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.locator('[data-testid="answers-checklist"]').click()]);
    const md = await dl.createReadStream().then(async (st) => { let t = ''; for await (const c of st) t += c; return t; });
    if (!/\.md$/.test(dl.suggestedFilename())) console.log(`    （下载的文件名：${dl.suggestedFilename()}）`);
    check(`${label}｜下载核对单：Markdown、每题一行`, `${/\.md$/.test(dl.suggestedFilename())}/${md.startsWith('# 答案核对单')}/${md.split('\n').filter((l) => /^\| (?!题 |---)/.test(l)).length}`, `true/true/${NC}`);

    // ---- Word / Excel（2026-12）：只在 PC 宽度走一遍。读成文字、不用识别，资料上的答案读进核对页，入库后按资料出答案 ----
    if (width === 1280) {
      await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
      await page.locator('[data-testid="bank-import-photos"]').click();
      await page.selectOption('#imp-subject', 'pubeng');
      // 老格式 .doc：当场说清要另存为 .docx，不加进来
      await page.setInputFiles('[data-testid="import-files"]', { name: '老格式.doc', mimeType: 'application/msword',
        buffer: Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]) });
      check('PC｜老版本 .doc：说清另存为 .docx、没加进来',
        `${await shows(page.locator('text=/另存为.*\\.docx/'))}/${await page.locator('[data-testid="import-doc"]').count()}`, 'true/0');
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
      check('PC｜醒来一次就拆完，变成逐段核对', await shows(review, 20000), true);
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
