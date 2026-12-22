// 多选题、改题型、回到刚才那道、「确认校对无误，下一题」的浏览器检查，由 ui-multi-choice.sh 准备好服务后调用。
// 每种宽度用自己的一章题、自己的一个学员。库里的样子一律从接口读，不看页面自己写的字。
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';

const BASE = process.env.UI_BASE;
const ADMIN = process.env.UI_ADMIN;
const [USERS, PASSES, EXAMS, PRACS] = ['UI_USERS', 'UI_PASSES', 'UI_EXAMS', 'UI_PRACS'].map((k) => process.env[k].split(' '));
let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (String(got) === String(want)) { console.log(`  OK   ${desc}`); pass++; }
  else { console.log(`  FAIL ${desc}（期望 ${want}, 实际 ${got}）`); fail++; }
};
const shows = (loc, timeout = 10000) => loc.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
const text = async (loc, timeout = 5000) => (await loc.innerText({ timeout }).catch(() => '（没出现）')).trim();
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
// 整个在屏幕里（上下左右都不出界）
const inView = async (loc) => {
  const b = await loc.boundingBox({ timeout: 5000 }).catch(() => null);
  const v = loc.page().viewportSize();
  return Boolean(b) && b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width + 1 && b.y + b.height <= v.height + 1;
};
const until = async (fn, ms = 10000) => { for (let t = 0; t < ms; t += 100) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const api = async (path, method = 'GET', body) => {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
};
const SHOTS = process.env.UI_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page, label, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-${name}.png` }); };

const browser = await chromium.launch({ executablePath: chromePath() });
const WIDTHS = [[390, 844, '手机'], [768, 1024, '平板'], [1280, 900, 'PC']];

async function oneWidth([width, height, label], i) {
  const EX = `mc-${i}`;
  const Q = (n) => `${EX}-q${n}`;
  const inDb = async (n) => (await api(`/admin/bank/exams/${EX}`)).sections.flatMap((s) => s.questions).find((q) => q.question_id === Q(n));
  // 题型:答案:答案状态:题目状态:已校对
  const state = async (n) => { const q = await inDb(n); return `${q.question_type}:${q.answer ?? '-'}:${q.answer_state}:${q.status}:${q.reviewed ? 1 : 0}`; };
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(String(e.message || e)); console.log(`    （${label}页面报错：${e.message || e}）`); });
  page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text().slice(0, 160)); });
  let dialogs = [];
  let accept = true;
  page.on('dialog', (d) => { dialogs.push(d.message()); if (accept) d.accept(); else d.dismiss(); });
  const T = (id) => page.locator(`[data-testid="${id}"]`);
  const login = async (user, password) => {
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#username', user);
    await page.fill('#password', password);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  };
  await login('admin', 'adminpass123');

  // ================= 核答案 =================
  await page.goto(`${BASE}/admin/bank/${EX}/answers`, { waitUntil: 'networkidle' });
  const card = T('answers-card');
  const on = async (id) => (await page.locator(`[data-testid="${id}"].picked, [data-testid="${id}"].on`).evaluateAll((els) => els.map((e) => e.dataset.letter))).join('');
  const isCard = (n) => until(async () => (await card.getAttribute('data-qid', { timeout: 300 }).catch(() => '')) === Q(n));
  check(`${label}｜核答案：单选题、资料答案「A、B、D」——一打开就按多选放好、ABD 都勾着`,
    `${await isCard(1)}/${await T('answers-choices').getAttribute('data-many')}/${await on('answers-opt')}`, 'true/1/ABD');
  check(`${label}｜  疑点说清可能是多选题`, /多选/.test((await T('answers-reason').allInnerTexts()).join('；')), true);
  const okBtn = T('answers-ok');
  check(`${label}｜  大按钮写明要改成多选、答案是什么，整个在屏幕里`, `${await text(okBtn)}/${await inView(okBtn)}`, '✓ 改成多选，答案 ABD，下一题/true');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await shot(page, label, '1-核答案-多选');
  await okBtn.click();
  check(`${label}｜点一下 → 到下一道（第 2 题）；库里题型、答案一起改了、已确认`, `${await isCard(2)}/${await state(1)}`, 'true/multi_choice:ABD:已确认:草稿:0');
  check(`${label}｜  撤销条说清改了什么`, await text(T('answers-toast').locator('span').first()), '第 1 题改成「多项选择」，改成 ABD 并确认');
  await T('answers-undo').click();
  check(`${label}｜撤销 → 回到第 1 题，题型、答案都改回去、退回待核`, `${await isCard(1)}/${await state(1)}`, 'true/single_choice:A:待核:草稿:0');
  await okBtn.click();
  await isCard(2);
  // 第 2 题：现在 AB、资料 BD。点一下取消 A、再点上 D；电脑上用键盘
  const tap = async (L) => { if (width === 1280) { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press(L.toLowerCase()); } else await page.locator(`[data-testid="answers-opt"][data-letter="${L}"]`).click(); };
  check(`${label}｜多选题：现在的答案 AB 勾着，按钮上写着确认的是 AB`, `${await on('answers-opt')}/${await text(okBtn)}`, 'AB/✓ 答案 AB，下一题');
  await tap('A'); await tap('D');
  check(`${label}｜点选项是勾上 / 取消（${width === 1280 ? '键盘' : '点'}）：勾着 BD，按钮跟着变，还没存`,
    `${await on('answers-opt')}/${await text(okBtn)}/${await state(2)}`, 'BD/✓ 答案 BD，下一题/multi_choice:AB:待核:草稿:0');
  // 离开再进来：停在第 2 题。前面的第 1 题这时也有疑点、没确认（在别处改成了 AB、退回待核）——不然第 2 题本来就排第一，断不出记没记位置
  await api(`/admin/bank/questions/${Q(1)}`, 'PATCH', { answer: 'AB', answerState: '待核' });
  check(`${label}｜（前提）第 1 题现在排在最前面`, (await api(`/admin/bank/exams/${EX}/answer-queue`)).flagged[0].questionId, Q(1));
  await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
  await page.goto(`${BASE}/admin/bank/${EX}/answers`, { waitUntil: 'networkidle' });
  check(`${label}｜离开核答案再进来：还停在第 2 题，不是从最前面的第 1 题开始`, await isCard(2), true);
  await api(`/admin/bank/questions/${Q(1)}`, 'PATCH', { answer: 'ABD', answerState: '已确认' });
  await page.reload({ waitUntil: 'networkidle' });
  await isCard(2);
  // 换回单选：几个字母的清掉，点一个就是答案
  await T('answers-flip').click();
  check(`${label}｜「其实是单选题」：换成单选、原来勾的两个清掉，没选之前按不动大按钮`,
    `${await T('answers-choices').getAttribute('data-many')}/${await on('answers-opt')}/${await okBtn.isDisabled()}`, '0//true');
  await T('answers-flip').click();
  await tap('B'); await tap('D');
  await okBtn.click();
  check(`${label}｜再换回多选、勾 BD、确认 → 库里 BD 已确认；到下一道要看的（第 6 题，还没有答案）`, `${await isCard(6)}/${await state(2)}`, 'true/multi_choice:BD:已确认:草稿:0');

  // ================= 核答案：先跳过，后面再核 =================
  const SK = `sk-${i}`;
  const skCard = (n) => until(async () => (await card.getAttribute('data-qid', { timeout: 300 }).catch(() => '')) === `${SK}-q${n}`);
  // 库里 5 道题的答案:答案状态:题目状态
  const skDb = async () => (await api(`/admin/bank/exams/${SK}`)).sections.flatMap((s) => s.questions).sort((a, b) => a.ord - b.ord)
    .map((q) => `${q.answer ?? '-'}:${q.answer_state}:${q.status}`).join(' ');
  const [NONE, C0] = ['-:缺答案:草稿', 'C:待核:草稿'];
  const optSel = (L) => page.locator(`[data-testid="answers-opt"][data-letter="${L}"]`);
  const doSkip = async () => { if (width === 1280) { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press('ArrowRight'); } else await T('answers-skip').click(); };
  const left = async () => (await text(T('answers-progress'))).split(' · ')[0];
  await page.goto(`${BASE}/admin/bank/${SK}/answers`, { waitUntil: 'networkidle' });
  const skipB = await T('answers-skip').boundingBox().catch(() => null);
  check(`${label}｜核答案有「跳过」：在大按钮旁边、整个在屏幕里、够大；没有答案按不动大按钮的题也能跳过`,
    `${await skCard(1)}/${await inView(T('answers-skip'))}/${(skipB?.height || 0) >= 44 && (skipB?.width || 0) >= 44}/${await okBtn.isDisabled()}/${await T('answers-skip').isEnabled()}`, 'true/true/true/true/true');
  await shot(page, label, '10-核答案-跳过');
  await doSkip();
  check(`${label}｜跳过第 1 题（${width === 1280 ? '键盘 →' : '点'}）：到第 2 题，写明跳过了 1 道，库里一点没动`,
    `${await skCard(2)}/${await left()}/${await skDb()}`, `true/还剩 2 道有疑点的要看，另有 1 道跳过的/${[NONE, NONE, NONE, C0, C0].join(' ')}`);
  await T('answers-undo').click();
  check(`${label}｜跳过也能撤销：回到第 1 题，不算跳过了`, `${await skCard(1)}/${await left()}`, 'true/还剩 3 道有疑点的要看');
  await doSkip();
  await skCard(2);
  await optSel('B').click();
  check(`${label}｜第 2 题核完：到第 3 题，不回头去问跳过的`, await skCard(3), true);
  await optSel('D').click();
  const resume = T('answers-resume-skipped');
  check(`${label}｜别的看完了：说还有 1 道跳过的，给「接着核」，也给「其余的确认并发布」`,
    `${await shows(resume)}/${await text(resume)}/${await text(T('answers-confirm-publish'))}/${await inView(T('answers-confirm-publish'))}`, 'true/接着核跳过的 1 道/其余 2 道全部确认并发布/true');
  await shot(page, label, '11-核答案-还有跳过的');
  dialogs = [];
  await T('answers-confirm-publish').click();
  await until(async () => /已发布 4 道/.test(await text(T('answers-msg'), 500)));
  check(`${label}｜不核跳过的、先发布别的：问的时候说清跳过的不发布；4 道发布了，跳过的那道没动`,
    `${/跳过的 1 道不动，也不发布/.test(dialogs.join())}/${await skDb()}`, `true/${NONE} B:已确认:已发布 D:已确认:已发布 C:已确认:已发布 C:已确认:已发布`);
  await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
  await page.goto(`${BASE}/admin/bank/${SK}/answers`, { waitUntil: 'networkidle' });
  check(`${label}｜离开再进来：还记得跳过了 1 道`, `${await shows(resume)}/${await left()}`, 'true/还剩 1 道跳过的没核');
  await resume.click();
  check(`${label}｜「接着核」：到第 1 题`, `${await skCard(1)}/${await left()}`, 'true/还剩 1 道有疑点的要看');
  await optSel('A').click();
  check(`${label}｜核完跳过的：这一章已经发布过，说清还有 1 道没发布、给按钮`, await until(async () => (await text(T('answers-publish'), 500)) === '发布这 1 道'), true);
  await T('answers-publish').click();
  check(`${label}｜  点一下：5 道都发布了，页面说已发布`, `${await shows(T('answers-published'))}/${await skDb()}`,
    'true/A:已确认:已发布 B:已确认:已发布 D:已确认:已发布 C:已确认:已发布 C:已确认:已发布');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);

  // ================= 校对页：列表位置 =================
  await page.goto(`${BASE}/admin/bank/${EX}`, { waitUntil: 'networkidle' });
  const row = (n) => page.locator(`button[data-qid="${Q(n)}"]`);
  const editor = T('bank-editor');
  const onEditor = (n) => until(async () => (await editor.getAttribute('data-qid', { timeout: 300 }).catch(() => '')) === Q(n));
  await row(15).scrollIntoViewIfNeeded();
  await row(15).click();
  check(`${label}｜（前提）从列表点开了第 15 题，从题目开头看起`, `${await onEditor(15)}/${await until(() => inView(page.locator('#questionType')), 3000)}`, 'true/true');
  await page.locator('button', { hasText: '返回列表' }).click();
  const backAt = async (n) => `${await shows(row(n))}/${await until(() => inView(row(n)), 3000)}/${await row(n).locator('[data-testid="last-seen"]').count()}/${await page.locator('[data-testid="last-seen"]').count()}`;
  check(`${label}｜回到列表：停在第 15 题那里（整个在屏幕里）、标着「刚才看到这里」，不是从第一题开始`, await backAt(15), 'true/true/1/1');
  check(`${label}｜  （前提）列表比一屏长，第 1 题在屏幕外`, await inView(row(1)), false);
  await shot(page, label, '2-回到列表');
  await page.reload({ waitUntil: 'networkidle' });
  check(`${label}｜刷新、重新打开这一章：还是第 15 题`, await backAt(15), 'true/true/1/1');
  await page.goto(`${BASE}/admin/bank`, { waitUntil: 'networkidle' });
  const chap = page.locator(`tr[data-exam="${EX}"]`);
  check(`${label}｜章节列表：标着刚才看的那一章、在屏幕里`, `${await chap.evaluate((e) => e.classList.contains('last-seen'))}/${await until(() => inView(chap), 3000)}/${await page.locator('tr.last-seen').count()}`, 'true/true/1');

  // ================= 一个按钮：确认校对无误，下一题 =================
  await page.goto(`${BASE}/admin/bank/${EX}`, { waitUntil: 'networkidle' });
  await row(3).scrollIntoViewIfNeeded();
  await row(3).click();
  await onEditor(3);
  const done = T('bank-done');
  check(`${label}｜「✓ 确认校对无误，下一题」一打开就整个在屏幕里、够大（不用翻到表单最后）`,
    `${await text(done)}/${await inView(done)}/${((await done.boundingBox())?.height || 0) >= 44}`, '✓ 确认校对无误，下一题/true/true');
  const bar = page.locator('.review-actions');
  check(`${label}｜  那一排按钮在一行里（手机上不折成两行）`, ((await bar.boundingBox())?.height || 999) < 80, true);
  check(`${label}｜  （前提）第 3 题现在是待核、草稿、没校对`, await state(3), 'multi_choice:AC:待核:草稿:0');
  await shot(page, label, '3-确认校对无误');
  await done.click();
  check(`${label}｜点一下：答案已确认、题目已发布、标记已校对都存上了，直接到了第 4 题`, `${await onEditor(4)}/${await state(3)}`, 'true/multi_choice:AC:已确认:已发布:1');
  check(`${label}｜  第 4 题从头看起，写着第几道、还剩几道`, `${await until(() => inView(page.locator('#questionType')), 3000)}/${/4 \/ 20 · 还剩 19 道没弄完/.test(await text(T('bank-place')))}`, 'true/true');
  // 第 4 题：改了答案直接点，改的也一起存
  await page.locator('[data-testid="bank-opt"][data-letter="D"]').click();
  await done.click();
  check(`${label}｜第 4 题点字母 D 再点按钮：D 存上了，到第 5 题`, `${await onEditor(5)}/${await state(4)}`, 'true/single_choice:D:已确认:已发布:1');

  // ================= 改题型：简答 → 多选 =================
  await page.locator('#questionType').selectOption('multi_choice');
  check(`${label}｜改题型成多选：说清楚答案栏换了，采分点那几栏没了`, `${await shows(T('type-moved'))}/${await page.locator('.points-editor, [data-testid="points-editor"]').count()}`, 'true/0');
  for (const [k, t] of ['甲', '乙', '丙'].entries()) {
    await T('bank-opt-add').click();
    await page.getByLabel(`选项 ${'ABC'[k]}`, { exact: true }).fill(`${'ABC'[k]}. ${t}`);
  }
  await page.locator('[data-testid="bank-opt"][data-letter="C"]').click();
  await page.locator('[data-testid="bank-opt"][data-letter="A"]').click();
  check(`${label}｜  加三个选项、点 C 和 A：答案 AC`, await text(T('bank-answer')), 'AC');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await shot(page, label, '4-改题型');
  // 没存就想走：问一句；不走就还在
  accept = false; dialogs = [];
  await T('bank-next').click();
  check(`${label}｜  没存就点「下一题」：先问一句，不走就还在这一题`, `${dialogs.length}/${await onEditor(5)}/${await text(T('bank-answer'))}`, '1/true/AC');
  accept = true;
  await done.click();
  const q5 = await (async () => { await onEditor(6); return inDb(5); })();
  check(`${label}｜存上了：多选、答案 AC、三个选项、采分点没了，已确认已发布，到了第 6 题`,
    `${await onEditor(6)}/${await state(5)}/${(q5.options || []).join('|')}/${(q5.items || []).length}`, 'true/multi_choice:AC:已确认:已发布:1/A. 甲|B. 乙|C. 丙/0');

  // 第 6 题没有答案：存不了，原因看得见，留在这一题
  await done.click();
  const err = T('bank-error');
  check(`${label}｜没有答案的题：说清为什么存不了、就写在按钮旁边看得见，还在这一题、库里没动`,
    `${await shows(err)}/${await until(() => inView(err), 2000)}/${await onEditor(6)}/${await state(6)}`, 'true/true/true/single_choice:-:缺答案:草稿:0');
  await shot(page, label, '5-没有答案存不了');
  await page.locator('button', { hasText: width === 390 ? '返回列表' : /^取消$/ }).click();
  check(`${label}｜不改了，回到列表：停在第 6 题（一路「下一题」过来的，位置跟着走）`, await backAt(6), 'true/true/1/1');
  // 其余的都弄完，只剩第 6 题和第 20 题：第 20 题存完绕回第 6 题；第 6 题也弄完 → 回列表最上面说一声
  for (const n of [1, 2, ...Array.from({ length: 13 }, (_, k) => k + 7)]) await api(`/admin/bank/questions/${Q(n)}`, 'PATCH', { answerState: '已确认', status: '已发布', reviewed: true });
  await page.reload({ waitUntil: 'networkidle' });
  await row(20).scrollIntoViewIfNeeded();
  await row(20).click();
  await onEditor(20);
  await done.click();
  check(`${label}｜最后一题点完：绕回前面还没弄完的第 6 题`, `${await onEditor(6)}/${/还剩 1 道没弄完/.test(await text(T('bank-place')))}`, 'true/true');
  await page.locator('[data-testid="bank-opt"][data-letter="B"]').click();
  await done.click();
  check(`${label}｜全部弄完：回到列表最上面，说这一章都校对完了`,
    `${await shows(page.locator('text=/这一章的题都校对完了/'))}/${await inView(page.locator('text=/这一章的题都校对完了/'))}/${await state(6)}`, 'true/true/single_choice:B:已确认:已发布:1');
  await shot(page, label, '6-都校对完了');

  // 从核答案过来改题型的，弄完回去接着核
  await api(`/admin/bank/questions/${Q(7)}`, 'PATCH', { answerState: '待核' });
  await page.goto(`${BASE}/admin/bank/${EX}?q=${Q(7)}&from=answers`, { waitUntil: 'networkidle' });
  check(`${label}｜从核答案过来的：按钮写着回去接着核`, `${await onEditor(7)}/${await text(done)}`, 'true/✓ 确认校对无误，接着核');
  await done.click();
  check(`${label}｜  点完回到核答案页`, await page.waitForURL(new RegExp(`/admin/bank/${EX}/answers`), { timeout: 10000 }).then(() => true).catch(() => false), true);

  // ================= 学员：练习、模考、报告、错题本 =================
  await ctx.clearCookies();
  await page.evaluate(() => localStorage.clear());
  await login(USERS[i], PASSES[i]);
  await page.goto(`${BASE}/app/mc01/practice/${PRACS[i]}/run`, { waitUntil: 'networkidle' });
  const qc = page.locator('.q-card').first();
  await shows(qc);
  const KEY = { 学员多选一: 'ABD', 学员多选二: 'AC' };
  const which = async (c) => (await text(c.locator('.q-stem'))).replace(/\s/g, '');
  const pick = async (c, letters) => { for (const L of letters) await c.locator('label.choice', { has: page.locator('.key', { hasText: `${L}.` }) }).click(); };
  const ticked = async (c) => (await c.locator('label.choice.picked .key').allInnerTexts()).join('').replace(/\./g, '');
  const k1 = await which(qc);
  check(`${label}｜练习：多选题是勾选框、写着"少选也不得分"`, `${await qc.locator('input[type=checkbox]').count()}/${/少选/.test(await text(qc.locator('.many-hint')))}`, '4/true');
  await pick(qc, [...KEY[k1]].reverse());
  check(`${label}｜  能同时勾几个`, await ticked(qc), KEY[k1]);
  await shot(page, label, '7-学员练习多选');
  await page.click('button:has-text("提交答案")');
  check(`${label}｜  全勾对了：答对了`, await shows(page.locator('.badge.ok', { hasText: '答对了' })), true);

  await page.goto(`${BASE}/app/mc01/exam/${EXAMS[i]}/take`, { waitUntil: 'networkidle' });
  const cards = page.locator('.q-card');
  await shows(cards.first());
  const at = [await which(cards.nth(0)), await which(cards.nth(1))];
  const cardOf = (stem) => cards.nth(at.indexOf(stem));
  await pick(cardOf('学员多选一'), 'AB');       // 漏选 D
  await pick(cardOf('学员多选二'), 'CBA');
  await pick(cardOf('学员多选二'), 'B');        // 再点一下取消
  check(`${label}｜模考：两道多选各勾各的、点错了能取消`, `${await ticked(cardOf('学员多选一'))}/${await ticked(cardOf('学员多选二'))}`, 'AB/AC');
  await page.click('text=交卷');
  await page.waitForURL(/\/report/, { timeout: 20000 }).catch(() => {});
  await shows(cards.first(), 3000) || await page.locator('button:has-text("第")').last().click({ timeout: 3000 }).catch(() => {});
  await shows(cards.first());
  const rep = page.locator('.q-card', { hasText: '学员多选一' });
  check(`${label}｜报告：漏选的 D 标着「漏选」，勾对的 A、B 没有；这道 0 分`,
    `${(await rep.locator('label.choice', { has: page.locator('.missed-opt') }).locator('.key').allInnerTexts()).join('')}/${(await rep.locator('label.choice.right .key').allInnerTexts()).join('')}/${await rep.locator('.badge.danger').count() > 0}`, 'D./A.B.D./true');
  await rep.scrollIntoViewIfNeeded().catch(() => {});
  await shot(page, label, '8-报告-漏选');
  check(`${label}｜  全对的那道 10 分，总分 10 / 20`, /10 \/ 20/.test((await text(page.locator('body'))).replace(/\s+/g, ' ')), true);
  await page.goto(`${BASE}/app/mc01/wrongbook`, { waitUntil: 'networkidle' });
  const wb = page.locator('.card', { hasText: '学员多选一' }).first();
  await shows(wb);
  await wb.locator('button').first().click();
  check(`${label}｜错题本：A、B、D 三个都标成正确选项，漏选的 D 单独标出来`,
    `${(await wb.locator('.choice.right .key').allInnerTexts()).join('')}/${(await wb.locator('.choice', { has: page.locator('.missed-opt') }).locator('.key').allInnerTexts()).join('')}`, 'A.B.D./D.');
  if (width === 390) check('手机｜学员这几页都不横向滚动', await noOverflow(page), true);
  check(`${label}｜整个过程没有页面报错`, errors.join(' | ') || '无', '无');
  await ctx.close();
}

// ================= 导入核对页的多选（手机宽度走一遍；cron 只能一份一份来，不和上面的并着跑） =================
async function importReview() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(String(e.message || e)); console.log(`    （导入页报错：${e.message || e}）`); });
  const T = (id) => page.locator(`[data-testid="${id}"]`);
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#username', 'admin'); await page.fill('#password', 'adminpass123');
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  const jid = (await api('/admin/import/jobs', 'POST', { subjectCode: 'mc01', title: '多选导入' })).id;
  await api(`/admin/import/jobs/${jid}/pages/1`, 'PUT', { source: { kind: 'docx', filename: '多选.docx', part: 1, parts: 1 }, text: ['一、单项选择题',
    '1. 大题写单选、答案有两个（ ）', 'A) 甲  B) 乙  C) 丙  D) 丁', '答案：A、C',
    '二、多项选择题', '1. 真的多选（ ）', 'A) 甲  B) 乙  C) 丙  D) 丁', '答案：BD', '2. 选项丢了的（ ）', '答案：AB'].join('\n') });
  await api(`/admin/import/jobs/${jid}/start`, 'POST', {});
  for (let k = 0; k < 2; k++) await fetch(`${BASE}/cdn-cgi/local/scheduled?cron=*+*+*+*+*`);
  const draft = async () => (await api(`/admin/import/jobs/${jid}`)).draft.sections.flatMap((s) => s.questions);
  const brief = (qs) => qs.map((q) => `${q.questionType}:${q.answer}`).join(' ');
  const got = await draft();
  check('手机｜（前提）拆题后三道都是多选', brief(got), 'multi_choice:AC multi_choice:BD multi_choice:AB');
  // 加多选题型之前拆的草稿：都按单选放着
  for (const q of got) await api(`/admin/import/jobs/${jid}/questions/${q.id}`, 'PATCH', { questionType: 'single_choice' });
  await page.goto(`${BASE}/admin/import/${jid}`, { waitUntil: 'networkidle' });
  const old = brief(await draft());
  check('手机｜（前提）改回了单选', old, 'single_choice:AC single_choice:BD single_choice:AB');
  check('手机｜导入核对：有选项不齐的题，页面照样打得开（以前这里整页白屏）', `${await shows(T('fill-options-row'))}/${await shows(T('settle-choices'))}`, 'true/true');
  await T('settle-choices').click();
  await until(async () => !(await T('settle-choices').isVisible()));
  check('手机｜「都按资料改题型」点一下：三道都成了多选', brief(await draft()), 'multi_choice:AC multi_choice:BD multi_choice:AB');
  const qOf = async (stem) => (await draft()).find((q) => q.stem.includes(stem));
  const qcard = T('queue-card');
  await until(async () => (await qcard.innerText({ timeout: 300 }).catch(() => '')).includes('答案有两个'));
  const picked = async () => (await page.locator('[data-testid="queue-opt"].picked').evaluateAll((els) => els.map((e) => e.dataset.letter))).join('');
  check('手机｜这道的 A、C 都勾着、能多选', `${await T('queue-choices').getAttribute('data-many')}/${await picked()}`, '1/AC');
  await shot(page, '手机', '9-导入核对-多选');
  await page.locator('[data-testid="queue-opt"][data-letter="D"]').click();
  check('手机｜勾上 D：大按钮跟着变成资料答案 ACD', /ACD/.test(await text(T('queue-ok'))), true);
  await T('queue-ok').click();
  check('手机｜点一下：存成 ACD、到下一处', `${await until(async () => (await qOf('答案有两个')).answer === 'ACD')}/${await until(async () => !(await qcard.innerText({ timeout: 300 }).catch(() => '')).includes('答案有两个'))}`, 'true/true');
  check('手机｜导入核对没有页面报错', errors.join(' | ') || '无', '无');
  await ctx.close();
}

try {
  // 三种宽度各用自己的数据，可以一起跑
  await Promise.all([...WIDTHS.map((w, i) => oneWidth(w, i)), importReview()]);
} finally {
  await browser.close();
}
console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
