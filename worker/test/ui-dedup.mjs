// 查重的浏览器检查，由 ui-dedup.sh 准备好服务后调用。每种宽度用自己的一门课。库里的样子一律从接口读，不看页面自己写的字。
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';

const BASE = process.env.UI_BASE;
const ADMIN = process.env.UI_ADMIN;
const [SUBJECTS, OLDS, JOBS_B, JOBS_C] = ['UI_SUBJECTS', 'UI_OLDS', 'UI_JOBS_B', 'UI_JOBS_C'].map((k) => process.env[k].split(' '));
let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (String(got) === String(want)) { console.log(`  OK   ${desc}`); pass++; }
  else { console.log(`  FAIL ${desc}（期望 ${want}, 实际 ${got}）`); fail++; }
};
const text = async (loc, timeout = 5000) => (await loc.innerText({ timeout }).catch(() => '（没出现）')).replace(/\s+/g, ' ').trim();
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const until = async (fn, ms = 10000) => { for (let t = 0; t < ms; t += 100) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const api = async (path) => (await fetch(`${BASE}/api${path}`, { headers: { Authorization: `Bearer ${ADMIN}` } })).json();
const SHOTS = process.env.UI_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page, label, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-${name}.png` }); };

const browser = await chromium.launch({ executablePath: chromePath() });
const WIDTHS = [[390, 844, '手机'], [768, 1024, '平板'], [1280, 900, 'PC']];

async function oneWidth([width, height, label], i) {
  const [subject, OLD, B, C] = [SUBJECTS[i], OLDS[i], JOBS_B[i], JOBS_C[i]];
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(String(e.message || e)); console.log(`    （${label}页面报错：${e.message || e}）`); });
  page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text().slice(0, 160)); });
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  const T = (id) => page.locator(`[data-testid="${id}"]`);
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#username', 'admin');
  await page.fill('#password', 'adminpass123');
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  // ================= 导入核对：改过几处的同一份 =================
  await page.goto(`${BASE}/admin/import/${B}`, { waitUntil: 'networkidle' });
  const sum = T('dup-summary');
  check(`${label}｜一打开就说：2 道已经有了，入库时不再加、不用核对`, await text(sum), '2 道已经有了（题目、答案都一样），入库时不再加，也不用核对');
  check(`${label}｜要看的 3 处：答案不一样的、差一个字的两道；没有"题号跳了"`, await text(T('queue-progress')), '还剩 3 处要看 · 已看 0');
  const reason = T('queue-reason');
  check(`${label}｜第一处是第 2 题：说清和哪份卷的哪道题一样、两边答案各是什么`,
    /第 2 题和题库里《期末卷》第 2 题是同一道题，答案不一样：这份是「B\. 给予惩罚」，题库里是「A\. 撤去厌恶刺激」/.test(await text(reason)), true);
  check(`${label}｜  能点过去看题库里那道`, await T('queue-bank-link').getAttribute('href', { timeout: 3000 }).catch(() => ''), `/admin/bank/${OLD}?q=${OLD}-q002`);
  await shot(page, label, '1-导入核对');
  await T('dup-list').locator('summary').click();
  const item = T('dup-item');
  check(`${label}｜名单点开：两道，写着第几题、和哪一道一样`,
    `${await item.count()}/${/^第 1 题 · 学习者有意识.* 和《期末卷》第 1 题一样/.test(await text(item.nth(0)))}/${/^第 3 题 · 提出最近发展区.* 和《期末卷》第 3 题一样（这份资料没写答案，按题目认的）/.test(await text(item.nth(1)))}`, '2/true/true');
  const box = await T('dup-keep').first().boundingBox();
  check(`${label}｜「还是要加」按得到（高 44 以上、不出界）；页面不横向滚动`, `${Boolean(box) && box.height >= 44 && box.x + box.width <= width}/${await noOverflow(page)}`, 'true/true');
  await shot(page, label, '2-重复的名单');
  await T('dup-keep').first().click();
  check(`${label}｜第 1 题「还是要加」→ 剩 1 道不加，另外 1 道要加`, await until(async () => /^1 道已经有了.*；另外 1 道说了还是要加$/.test(await text(sum))), true);
  check(`${label}｜  名单里它还在，按钮变成「不加了」；点回去又不加`,
    `${await text(T('dup-keep').first())}/${await T('dup-keep').first().click().then(() => until(async () => /^2 道已经有了/.test(await text(sum))))}`, '不加了/true');

  // 差一两个字的：一下全不要
  check(`${label}｜差一两个字的有 2 道，一个按钮一起不要`, `${await text(T('near-row').locator('span').first())}/${await text(T('near-drop'))}`, '2 道和题库里的几乎一样，只差一两个字（多半是拍照认错的）/这 2 道都不要');
  await T('near-drop').click();
  check(`${label}｜  点了 → 只剩 1 处要看，那两道标记成删除，那一行没了`,
    `${await until(async () => /还剩 1 处/.test(await text(T('queue-progress'))))}/${/已标记删除 2 道/.test(await text(T('review-marked-total')))}/${await T('near-row').count()}`, 'true/true/0');

  // 按页看：重复的题只留一行
  await T('review-mode-pages').click();
  const row = page.locator('[data-testid="review-question"][data-dup="1"]');
  check(`${label}｜按页看：重复的两道各只留一行，写着和哪道一样`, `${await until(async () => (await row.count()) === 2)}/${/已经有了，和《期末卷》第 1 题一样，入库时不再加/.test(await text(row.first()))}`, 'true/true');
  await T('review-pick-page').check();
  check(`${label}｜  「全选这一页」只勾要加的（第 2、6 题），不勾重复的`, await text(T('review-picked')), '已勾选 2 道');
  await T('review-pick-page').uncheck();
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await shot(page, label, '3-按页看');
  await T('review-mode-queue').click();

  // 答案不一样的那道：看过了、要加 → 看完了，入库
  await T('queue-ok').click();
  const end = T('queue-end');
  check(`${label}｜第 2 题点「没问题」→ 看完了：说清加几道、不加几道`, `${await until(async () => (await end.count()) === 1)}/${/共 2 道题（标记删除的 2 道入库时删掉）；2 道已经有了，不再加。/.test(await text(end))}`, 'true/true');
  await T('queue-commit').click();
  await page.waitForURL(/\/answers/, { timeout: 30000 }).catch(() => {});
  const EXAM = page.url().match(/\/admin\/bank\/([^/]+)\/answers/)?.[1];
  const got = await api(`/admin/bank/exams/${EXAM}`);
  check(`${label}｜入库之后：库里这一份只有 2 道——答案不一样的那道和新的那道`,
    (got.sections || []).flatMap((s) => s.questions).map((q) => q.stem.slice(0, 6)).join(','), '下列关于负强,这一道题库里');
  check(`${label}｜  页面上说了几道没有重复加`, await until(async () => /已入库 2 道题（删掉了标记的 2 道；2 道已经有了、没有重复加）/.test(await text(page.locator('main, #root').first()))), true);

  // ================= 导入核对：一字不差的同一份 =================
  await page.goto(`${BASE}/admin/import/${C}`, { waitUntil: 'networkidle' });
  check(`${label}｜一字不差的同一份：说题库里都有了，没有入库按钮`,
    `${/没有要加的题 这份资料里的题，题库里都已经有了（5 道）。/.test(await text(end))}/${await T('queue-commit').count()}`, 'true/0');
  await shot(page, label, '4-整份都有了');
  await T('review-mode-pages').click();
  check(`${label}｜  按页看：入库按不动，写着没有要加的题`, `${await T('review-commit').isDisabled()}/${await text(T('review-commit'))}`, 'true/没有要加的题');
  await row.first().locator('[data-testid="review-dup-keep"]').click();
  check(`${label}｜  在这里点一道「还是要加」→ 能入库了`, await until(async () => !(await T('review-commit').isDisabled())), true);

  // ================= 上传题库文件 =================
  const o = (...x) => x.map((t, k) => `${'ABCD'[k]}. ${t}`);
  const file = { groupId: 'x', label: '文件卷', answerState: '待核', answerSource: 'OFFICIAL', sections: [{ type: '单项选择题', order: 1, questions: [
    { order: 1, questionType: 'single_choice', stem: '提出最近发展区理论的心理学家是哪一位', options: o('皮亚杰', '维果茨基', '布鲁纳', '奥苏贝尔'), answer: 'B' },
    { order: 2, questionType: 'single_choice', stem: '先前学习对后继学习产生的影响在心理学上叫做', options: o('顺向迁移', '逆向迁移', '负迁移', '零迁移'), answer: 'C' },
    { order: 3, questionType: 'single_choice', stem: '文件里新的一道', options: o('东', '南', '西', '北'), answer: 'D' }] }] };
  const pick = async (json) => {
    await page.goto(`${BASE}/admin/bank/import?subject=${subject}`, { waitUntil: 'networkidle' });
    await page.setInputFiles('#imp-file', { name: 'f.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(json)) });
    check(`${label}｜（前提）文件真的进了选择框`, await page.locator('#imp-file').evaluate((el) => el.files.length), 1);
    await page.getByRole('button', { name: '试解析（不入库）' }).click();
  };
  await pick(file);
  const dup = T('imp-dup');
  check(`${label}｜上传题库文件，试解析：1 道已经有了、剩 2 道；答案不一样的说出来`,
    `${/^1 道题库里已经有了（题目、答案都一样）， ?不再加；要加的是剩下的 2 道。$/.test(await text(T('imp-dup-summary')))}/${/还有 1 处和题库里的很像.*第 2 题和题库里《期末卷》第 4 题是同一道题，答案不一样/.test(await text(dup))}`, 'true/true');
  await dup.scrollIntoViewIfNeeded();
  await shot(page, label, '5-上传试解析');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await T('imp-commit').click();
  check(`${label}｜  确认入库 → 只加了 2 道`, await until(async () => /已入库 2 道题/.test(await text(page.locator('main, #root').first()))), true);
  await pick({ ...file, sections: [{ ...file.sections[0], questions: [file.sections[0].questions[0], file.sections[0].questions[2]] }] });
  await dup.waitFor({ timeout: 10000 }).catch(() => {});
  check(`${label}｜整份都有了：按不动，写着没有要加的题`, `${await T('imp-commit').isDisabled()}/${await text(T('imp-commit'))}`, 'true/没有要加的题');
  await T('imp-keep-dup').check();
  check(`${label}｜  勾上"也加进去" → 能按了`, `${await T('imp-commit').isDisabled()}/${await text(T('imp-commit'))}`, 'false/确认入库');
  await T('imp-commit').click();
  check(`${label}｜  确认入库 → 2 道都加进去了`, await until(async () => /已入库 2 道题/.test(await text(page.locator('main, #root').first()))), true);

  check(`${label}｜弹窗只有入库前那一次（要删标记的 2 道）`, dialogs.length === 1 && /标记的 2 道/.test(dialogs[0]), true);
  check(`${label}｜页面没报错`, errors.join('；'), '');
  await ctx.close();
}

await Promise.all(WIDTHS.map((w, i) => oneWidth(w, i)));
await browser.close();
console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
