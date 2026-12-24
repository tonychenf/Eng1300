// 背单词的浏览器检查，由 ui-words.sh 准备好服务后调用。单词、课文名都是编的，不抄用户的资料。
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';
import { makeDocx } from './lib/office-fixtures.mjs';

const BASE = process.env.UI_BASE;
const [SUBJECTS, USERS, PASSES] = ['UI_SUBJECTS', 'UI_USERS', 'UI_PASSES'].map((k) => process.env[k].split(' '));
let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (String(got) === String(want)) { console.log(`  OK   ${desc}`); pass++; }
  else { console.log(`  FAIL ${desc}（期望 ${want}, 实际 ${got}）`); fail++; }
};
const text = async (loc, timeout = 5000) => (await loc.innerText({ timeout }).catch(() => '（没出现）')).replace(/\s+/g, ' ').trim();
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const until = async (fn, ms = 10000) => { for (let t = 0; t < ms; t += 100) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const SHOTS = process.env.UI_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page, label, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-${name}.png` }); };

// 两个 unit 7 + 3 个词，最后一份汇总重复 2 个；还有一道选择题（选「只要单词」就不管它）
const UNIT1 = { lantern: '灯笼；提灯', harbor: '港口', meadow: '草地', kettle: '水壶', pebble: '鹅卵石', orchard: '果园', ladder: '梯子' };
const UNIT2 = { candle: '蜡烛', bridge: '桥', whistle: '口哨' };
const row = ([w, zh]) => `${w}   n.  ${zh}`;
const DOC = makeDocx([
  { text: 'Unit 1 (Book 3)', bold: true }, 'The Old Lighthouse', 'Ⅰ. Words', ...Object.entries(UNIT1).map(row),
  { text: 'Unit 2 (Book 3)', bold: true }, 'A Walk in the Hills', 'Ⅰ. Words', ...Object.entries(UNIT2).map(row),
  '一、选择题', '1. He looked ____ the child while his mother was at work.', 'A. after', 'B. for', 'C. at', 'D. up',
  '重点词汇', 'lantern  n.  灯笼', 'candle  n  蜡烛', 'bridge  n.  桥',
]);
const ANSWER = Object.fromEntries(Object.entries({ ...UNIT1, ...UNIT2 }).map(([w, zh]) => [zh, w]));

const browser = await chromium.launch({ executablePath: chromePath() });
const WIDTHS = [[390, 844, '手机'], [768, 1024, '平板'], [1280, 900, 'PC']];

async function oneWidth([width, height, label], i) {
  const errors = [];
  const open = async () => {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { errors.push(String(e.message || e)); console.log(`    （${label}页面报错：${e.message || e}）`); });
    page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text().slice(0, 160)); });
    return page;
  };
  const login = async (page, user, pw) => {
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#username', user);
    await page.fill('#password', pw);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  };
  const tall = async (loc) => { const b = await loc.boundingBox(); return Boolean(b) && b.height >= 44 && b.x >= 0 && b.x + b.width <= width; };

  // ================= 后台：从 Word 里认出单词，只导单词 =================
  const adm = await open();
  const dialogs = [];
  adm.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  const T = (id) => adm.locator(`[data-testid="${id}"]`);
  await login(adm, 'admin', 'adminpass123');
  await adm.goto(`${BASE}/admin/import/new?subject=${SUBJECTS[i]}`, { waitUntil: 'networkidle' });
  await adm.setInputFiles('[data-testid="import-files"]', { name: '单词.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: DOC });
  const box = T('import-words');
  check(`${label}｜选好 Word 当场说认出几组、几个（重复抄的只算一次）`, await text(box.locator('strong').first()), '认出了单词表：2 组，共 10 个单词');
  await T('word-list').first().locator('summary').click();
  check(`${label}｜  点开一组看得到每个词`, `${await text(T('word-list').first().locator('summary'))}/${await text(T('word-item').first())}`, 'Unit 1 (Book 3) The Old Lighthouse 7 个/lantern n. 灯笼；提灯');
  check(`${label}｜  默认单词和题目都要`, `${await T('import-words-both').isChecked()}/${await text(T('import-start'))}`, 'true/开始拆题');
  await T('import-words-only').check();
  check(`${label}｜选「只要单词」→ 按钮说导入几个、不花钱`, `${await text(T('import-start'))}/${/只要单词，不花钱/.test(await text(T('import-estimate')))}`, '导入这 10 个单词/true');
  check(`${label}｜  选项按得到；页面不横向滚动`, `${await tall(box.locator('.words-scope-item').nth(1))}/${await noOverflow(adm)}`, 'true/true');
  await box.scrollIntoViewIfNeeded();
  await shot(adm, label, '1-导入-认出单词');
  await T('import-start').click();
  check(`${label}｜点了就好：不弹窗、不排队，直接到核对`, `${await until(async () => /待核对/.test(await text(T('import-status'), 500)), 20000)}/${dialogs.length}`, 'true/0');
  check(`${label}｜核对页：没有要一个个看的，说清几组几个、重复的留了一份`,
    `${await text(T('queue-progress'))}/${await text(T('review-words').locator('p').first())}`, '要看的都看完了 · 已看 0/单词表 2 组，要加 10 个单词：答案就是资料上的英文，不用一个个核。资料里重复的 3 个只留了一份。');
  const list1 = T('review-words').locator('[data-testid="word-list"]').first();
  await list1.locator('summary').click();
  const dropBtn = list1.locator('[data-testid="word-item"]').nth(6).locator('[data-testid="word-drop"]');
  check(`${label}｜  每个词旁边有「不要」，按得到`, `${await text(dropBtn)}/${await tall(dropBtn)}`, '不要/true');
  await dropBtn.click();
  check(`${label}｜  不要 ladder → 剩 9 个`, `${await until(async () => /要加 9 个单词/.test(await text(T('review-words').locator('p').first())))}/${await text(list1.locator('[data-testid="word-list-count"]'))}`, 'true/要 6 / 7 个');
  check(`${label}｜  不横向滚动`, await noOverflow(adm), true);
  await shot(adm, label, '2-核对单词');
  check(`${label}｜入库按钮写着几个单词`, await text(T('queue-commit')), '入库 9 个单词');
  await T('queue-commit').click();
  await adm.waitForURL(/\/answers/, { timeout: 30000 }).catch(() => {});
  check(`${label}｜入库 → 直接到最后一步，一个按钮全部确认并发布`, await text(T('answers-confirm-publish'), 10000), '其余 9 道全部确认并发布');
  await T('answers-confirm-publish').click();
  check(`${label}｜发布了，告诉人去哪儿背`, /这一章已发布。学员打开这门课、点「背单词」，就能背这 9 个单词。/.test(await text(T('answers-published'), 20000)), true);
  await shot(adm, label, '3-发布完');
  check(`${label}｜弹窗两次：入库前说要删标记的那 1 个，全部确认并发布前问一声`, `${dialogs.length}/${/标记的 1 道/.test(dialogs[0])}/${/其余 9 道.*发布这一章/.test(dialogs[1])}`, '2/true/true');
  await adm.context().close();

  // ================= 学员：背 =================
  const page = await open();
  const S = (id) => page.locator(`[data-testid="${id}"]`);
  await login(page, USERS[i], PASSES[i]);
  await page.goto(`${BASE}/app/${SUBJECTS[i]}`, { waitUntil: 'networkidle' });
  const tile = page.locator(`main a[href="/app/${SUBJECTS[i]}/words"]:visible, #root a[href="/app/${SUBJECTS[i]}/words"]:visible`).first();
  check(`${label}｜学员首页有「背单词」`, /背单词/.test(await text(tile)), true);
  await shot(page, label, '4-学员首页');
  await tile.click();
  await S('words-unit').first().waitFor({ timeout: 10000 }).catch(() => {});
  check(`${label}｜一个 unit 一行，写着记住几个；默认选中头一个`,
    `${await S('words-unit').count()}/${await text(S('words-unit').first())}/${await S('words-unit').first().locator('input').isChecked()}/${await text(S('words-start'))}`,
    '2/Unit 1 (Book 3) The Old Lighthouse 记住 0 / 6/true/开始背（6 个）');
  check(`${label}｜  「记住 0 / 6」在一行里`, await S('words-unit').first().locator('.words-unit-count').evaluate((el) => el.getBoundingClientRect().height < 30), true);
  check(`${label}｜  每行按得到、不横向滚动`, `${await tall(S('words-unit').first())}/${await noOverflow(page)}`, 'true/true');
  await shot(page, label, '5-选单词');
  await S('words-start').click();
  await S('words-input').waitFor({ timeout: 10000 }).catch(() => {});
  const zh = async () => (await text(S('words-meaning'))).replace(/^n\. ?/, '');
  const left = async () => text(S('words-left'));
  check(`${label}｜一屏一个词：有中文、有词性，输入框已经能打字`,
    `${await left()}/${/^n\. ?/.test(await text(S('words-meaning')))}/${(await zh()) in ANSWER}/${await until(() => S('words-input').evaluate((el) => el === document.activeElement), 3000)}`, '还剩 6 个 / 共 6 个/true/true/true');
  check(`${label}｜  页面上没有露出英文`, new RegExp(Object.keys(UNIT1).join('|')).test(await text(page.locator('#root'))), false);
  check(`${label}｜  输入框字号不小于 16（iOS 不会自动放大）、按钮够高`, `${await S('words-input').evaluate((el) => parseFloat(getComputedStyle(el).fontSize) >= 16)}/${await tall(S('words-submit'))}/${await tall(S('words-giveup'))}`, 'true/true/true');
  await shot(page, label, '6-背单词');

  // 写对：回车就到下一个
  const first = await zh();
  await page.keyboard.type(ANSWER[first]);
  await page.keyboard.press('Enter');
  check(`${label}｜写对按回车 → 直接下一个，上面留一行刚才那个`, `${await until(async () => (await left()) === '还剩 5 个 / 共 6 个')}/${(await zh()) !== first}/${(await text(S('words-last'))).startsWith(`✓ ${ANSWER[first]}`)}`, 'true/true/true');

  // 写错：给正确写法；再按回车继续；过几个词又考到它
  const missed = await zh();
  await page.keyboard.type(`${ANSWER[missed].slice(0, -1)}zz`);
  await page.keyboard.press('Enter');
  check(`${label}｜写错 → 给正确写法和自己写的，数目不减`,
    `${await until(async () => (await S('words-right').count()) === 1)}/${(await S('words-right').locator('.words-answer').getAttribute('aria-label').catch(() => ''))}/${(await text(S('words-right'))).includes(`你写的：${ANSWER[missed].slice(0, -1)}zz`)}/${await left()}`,
    `true/${ANSWER[missed]}/true/还剩 5 个 / 共 6 个`);
  await shot(page, label, '7-写错了');
  await page.keyboard.press('Enter');
  check(`${label}｜再按回车 → 换下一个词，不是马上又考它`, `${await until(async () => (await S('words-right').count()) === 0)}/${(await zh()) !== missed}`, 'true/true');

  // 不会：看答案
  const gave = await zh();
  await S('words-giveup').click();
  check(`${label}｜点「不会」→ 直接给答案，输入框还拿着光标（手机键盘不收）`,
    `${await until(async () => (await S('words-right').locator('.words-answer').getAttribute('aria-label', { timeout: 500 }).catch(() => '')) === ANSWER[gave])}/${await S('words-input').evaluate((el) => el === document.activeElement)}`, 'true/true');
  await S('words-submit').click();
  await until(async () => (await S('words-right').count()) === 0);

  // 中途退出，回来接着背
  await S('words-exit').click();
  check(`${label}｜先到这里 → 回到选单词，说上一轮还剩几个；已经记住的记上了`,
    `${/上一轮还没背完 共 6 个，还剩 5 个/.test(await text(S('words-resume')))}/${await text(S('words-unit').first())}`, 'true/Unit 1 (Book 3) The Old Lighthouse 记住 1 / 6 写错过 2 个');
  await shot(page, label, '8-接着背');
  await S('words-continue').click();
  await S('words-input').waitFor({ timeout: 10000 }).catch(() => {});

  // 一直背完：按看到的中文写，记下顺序
  const seen = [];
  for (let n = 0; n < 12 && !(await S('words-summary').count()); n++) {
    const w = await zh();
    seen.push(w);
    const before = await left();
    await page.keyboard.type(ANSWER[w] || 'zz');
    await page.keyboard.press('Enter');
    await until(async () => (await S('words-summary').count()) > 0 || (await left()) !== before);
  }
  check(`${label}｜接着背完：写错的两个又考到了，一共考 5 次`, `${seen.length}/${seen.includes(missed)}/${seen.includes(gave)}`, '5/true/true');
  check(`${label}｜小结：一次写对几个、写错过哪几个`,
    `${/共 6 个，一次写对 4 个，写错过 2 个/.test(await text(S('words-summary')))}/${(await text(S('words-summary').locator('ul'))).includes(ANSWER[missed]) && (await text(S('words-summary').locator('ul'))).includes(ANSWER[gave])}`, 'true/true');
  await shot(page, label, '9-小结');
  await S('words-again').click();
  check(`${label}｜「再背这 2 个」→ 新一轮只有这两个`, await until(async () => (await left()) === '还剩 2 个 / 共 2 个'), true);
  for (let n = 0; n < 2; n++) { const w = await zh(); const b = await left(); await page.keyboard.type(ANSWER[w]); await page.keyboard.press('Enter'); await until(async () => (await S('words-summary').count()) > 0 || (await left()) !== b); }
  check(`${label}｜  都写对 → 说全部一次写对`, /全部一次写对/.test(await text(S('words-summary'))), true);
  await page.goto(`${BASE}/app/${SUBJECTS[i]}/words`, { waitUntil: 'networkidle' });
  check(`${label}｜回来看：第一组全记住了，默认选到还没背的第二组；没有"上一轮没背完"`,
    `${await text(S('words-unit').first())}/${await text(S('words-start'))}/${await S('words-resume').count()}`, 'Unit 1 (Book 3) The Old Lighthouse 全记住了/开始背（3 个）/0');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await shot(page, label, '10-进度');
  check(`${label}｜页面没报错`, errors.join('；'), '');
  await page.context().close();
}

await Promise.all(WIDTHS.map((w, i) => oneWidth(w, i)));
await browser.close();
console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
