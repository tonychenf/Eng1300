// 组卷改版的浏览器检查，由 ui-papers.sh 准备好服务后调用。
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { chromePath } from './lib/chrome.mjs';

const BASE = process.env.UI_BASE;
const PASSES = process.env.UI_PASSES.split(' ');
const KEYS = JSON.parse(process.env.UI_KEYS);
let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (String(got) === String(want)) { console.log(`  OK   ${desc}`); pass++; }
  else { console.log(`  FAIL ${desc}（期望 ${want}, 实际 ${got}）`); fail++; }
};
const text = async (loc, timeout = 8000) => (await loc.innerText({ timeout }).catch(() => '（没出现）')).replace(/\s+/g, ' ').trim();
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
const until = async (fn, ms = 10000) => { for (let t = 0; t < ms; t += 100) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const SHOTS = process.env.UI_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ executablePath: chromePath() });
const WIDTHS = [[390, 844, '手机'], [768, 1024, '平板'], [1280, 900, 'PC']];

async function oneWidth([width, height, label], i) {
  const errors = [];
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-${name}.png` }); };
  const open = async (user, pw) => {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(String(e.message || e)));
    page.on('dialog', (d) => d.accept());
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('#username', user);
    await page.fill('#password', pw);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    return page;
  };
  // 看得见的按钮、选项都够大、没跑出屏幕
  const small = (page, sel) => page.locator(sel).evaluateAll((els, w) => els.filter((e) => e.offsetParent !== null).map((e) => { const b = e.getBoundingClientRect(); return [e.textContent.trim().slice(0, 12), b]; })
    .filter(([, b]) => b.height < 43.5 || b.left < 0 || b.right > w + 0.5).map(([t, b]) => `${t}:${Math.round(b.height)}`).join(','), width);

  // ================= 老师：从题库里挑题出一张卷 =================
  const adm = await open('admin', 'adminpass123');
  const T = (id) => adm.locator(`[data-testid="${id}"]`);
  const TITLE = `第${i + 1}次周测`;
  await adm.goto(`${BASE}/admin/papers/new?course=pubeng-main`, { waitUntil: 'networkidle' });
  const pane = async (name) => { if (width < 1024) await adm.locator('.paper-panes button', { hasText: name }).click(); };
  check(`${label}｜出卷页：说清有几道题答案没核、给去核的入口`, `${/还有 3 道题的答案没核/.test(await text(T('paper-unusable')))}/${await T('paper-unusable').locator('a').count()}`, 'true/1');
  check(`${label}｜  没选题时不能发布，按钮上写着为什么`, `${await text(T('paper-publish'))}/${await T('paper-publish').isDisabled()}`, '还没有选题/true');
  const pool = T('paper-pool').locator('[data-testid="unit-row"]');
  check(`${label}｜  题库一打开就列出来 20 份`, await until(async () => (await pool.count()) === 20), true);
  // 按题型筛、搜词
  await T('pool-type').selectOption({ label: (await T('pool-type').locator('option', { hasText: '拼写单词' }).innerText()) });
  check(`${label}｜  只看拼写单词`, await until(async () => { const t = await pool.locator('.tiny.muted').allInnerTexts(); return t.length === 20 && t.every((x) => x.startsWith('拼写单词')); }), true);
  const spell = Object.entries(KEYS).filter(([, v]) => v.qt === 'spell_word');
  const word = spell[i * 3][1].answer;
  await T('pool-search').fill(word);
  check(`${label}｜  搜「${word}」：搜到的比 20 份少`, await until(async () => { const n = await pool.count(); return n > 0 && n < 20; }), true);
  await pool.first().locator('button').click();
  const nowIn = () => text(width < 1024 ? T('pane-paper') : T('paper-picked').locator('.small').first());
  check(`${label}｜  点「选」→ 变成「取消」、这张卷 1 题`, `${await text(pool.first().locator('button'))}/${/1 题/.test(await nowIn())}`, '取消/true');
  await T('pool-search').fill('');
  await until(async () => (await pool.count()) === 20);
  await T('pool-type').selectOption({ label: (await T('pool-type').locator('option', { hasText: '单项选择' }).innerText()) });
  await adm.fill('[aria-label="随机补几道"]', '3');
  await T('pool-draw').click();
  check(`${label}｜  随机补 3 道单项选择`, await text(T('pool-drawn')), '补了 3 道题');
  await shot(adm, '1-老师从题库里挑');
  check(`${label}｜  不横向滚动、按钮都够大`, `${await noOverflow(adm)}/${await small(adm, '.paper-split button, .paper-split select, .sticky-actions button')}`, 'true/');
  // 没存就走开，回来还在
  await adm.goto(`${BASE}/admin/papers`, { waitUntil: 'networkidle' });
  await adm.goto(`${BASE}/admin/papers/new?course=pubeng-main`, { waitUntil: 'networkidle' });
  await pane('这张卷');
  check(`${label}｜  没存就走开，回来接着改：4 题都在`, `${/^4 题/.test(await text(T('paper-picked').locator('.small').first()))}/${await adm.locator('text=接着上次没存的改').count()}`, 'true/1');
  check(`${label}｜  没起名字不能发布`, await text(T('paper-publish')), '给卷子起个名字');
  await adm.fill('#paper-title', TITLE);
  check(`${label}｜  时长、分值都没填也能发布`, await text(T('paper-publish')), '发布给学员（4 题）');
  await shot(adm, '2-这张卷');
  await T('paper-publish').click();
  await adm.waitForURL(/\/admin\/papers$/, { timeout: 10000 }).catch(() => {});
  const mine = T('paper-row').filter({ hasText: TITLE });
  check(`${label}｜  发布后回到列表：几题、不限时、按百分比`, /已发布.*4 题 · 不限时 · 按答对的百分比/.test(await text(mine)), true);
  await shot(adm, '3-卷子列表');
  check(`${label}｜  列表不横向滚动、按钮都够大`, `${await noOverflow(adm)}/${await small(adm, '.paper-row .btn')}`, 'true/');

  // ================= 学员 =================
  const page = await open(`PAPER${i}`, PASSES[i]);
  const S = (id) => page.locator(`[data-testid="${id}"]`);
  const goNew = () => page.goto(`${BASE}/app/pubeng/exam/new`, { waitUntil: 'networkidle' });
  // 把作答页上的题按标准答案答对前 n 道（按题干认题）
  const answerRight = async (n) => {
    let done = 0;
    const secs = page.locator('.sec-nav button');
    for (let s = 0; s < await secs.count() && done < n; s++) {
      await secs.nth(s).click();
      await page.waitForTimeout(120);
      const cards = page.locator('.q-card');
      for (let k = 0; k < await cards.count() && done < n; k++) {
        const card = cards.nth(k);
        if (!(await card.isVisible())) continue;
        const stem = (await card.locator('.q-stem').innerText()).replace(/\s+/g, '');
        const key = Object.keys(KEYS).find((x) => stem.startsWith(x));
        if (!key || !['spell_word', 'single_choice'].includes(KEYS[key].qt)) continue;
        if (KEYS[key].qt === 'spell_word') await card.locator('input.input').first().fill(KEYS[key].answer);
        else await card.locator('label.choice', { has: page.locator('.key', { hasText: `${KEYS[key].answer}.` }) }).click();
        done++;
      }
    }
    await page.waitForTimeout(900);
    return done;
  };
  const submit = async () => { await page.click('text=交卷'); await page.waitForURL(/\/report/, { timeout: 20000 }).catch(() => {}); await S('total-score').waitFor({ timeout: 10000 }).catch(() => {}); };

  // ── 什么都不填 ──
  await goNew();
  const card = S('paper-card').filter({ hasText: TITLE });
  check(`${label}｜学员看得到老师出的卷子`, `${/4 题 · 不限时/.test(await text(card))}/${await text(card.locator('.btn'))}`, 'true/开始考');
  check(`${label}｜什么都不填就能开考：默认 30 题`, `${await text(S('exam-start'))}/${await S('exam-start').isEnabled()}`, '开始考试（30 题）/true');
  check(`${label}｜  不给学员看"答案没核"`, await S('paper-unusable').count(), 0);
  const nums = async () => page.locator('[data-testid="type-rows"] .stepper input').evaluateAll((els) => els.map((e) => Number(e.value)));
  check(`${label}｜  每种几道当场写着、不止一种`, (await nums()).filter((n) => n > 0).length > 3, true);
  check(`${label}｜  不横向滚动、按钮都够大`, `${await noOverflow(page)}/${await small(page, '.paper-form button, .paper-form label.words-unit, .seg button, .paper-card .btn')}`, 'true/');
  await shot(page, '4-学员组卷页');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${label}-4b-学员组卷页整页.png`, fullPage: true });

  // ── 考老师的卷子 ──
  await card.locator('.btn').click();
  await page.waitForURL(/\/take/, { timeout: 10000 }).catch(() => {});
  check(`${label}｜点「开始考」直接进卷子：写着卷名、不限时`, `${await until(async () => /已答 0\/4/.test(await text(page.locator('.exam-bar'))))}/${(await text(page.locator('.exam-bar'))).includes(TITLE)}/${await text(page.locator('.timer'))}`, 'true/true/不限时');
  check(`${label}｜  答对 3 道`, await answerRight(3), 3);
  await shot(page, '5-作答');
  await goNew();
  check(`${label}｜没交就走开 → 组卷页最上面能接着考，说做了几题`, /「第.次周测」还没交.*做了 3 \/ 4 题/.test(await text(S('exam-resume'))), true);
  await S('exam-resume').locator('.btn').click();
  await page.waitForURL(/\/take/, { timeout: 10000 }).catch(() => {});
  check(`${label}｜  答过的都在`, await until(async () => /已答 3\/4/.test(await text(page.locator('.exam-bar')))), true);
  await submit();
  check(`${label}｜成绩是百分比：75%，答对 3 / 4 题`, `${await text(S('total-score'))}/${(await text(page.locator('body'))).includes('答对 3 / 4 题')}`, '75%/true');
  const body = await text(page.locator('.card').first());
  check(`${label}｜  成绩那块不写"分"`, /[\d.] ?分(?!钟)/.test(body), false);
  await shot(page, '6-成绩');
  await goNew();
  check(`${label}｜回到组卷页：这张卷写着上次 75%、能再考一次`, `${/考过 1 次，上次 75%/.test(await text(card))}/${await text(card.locator('.btn'))}/${await S('exam-resume').count()}`, 'true/再考一次/0');

  // ── 只从两份资料里选、按题型调 ──
  await S('scope-some').click();
  check(`${label}｜选「只从几份资料里选」、还没勾 → 按钮说先勾`, `${await text(S('exam-start'))}/${await S('exam-start').isDisabled()}`, '先勾几份资料/true');
  const exams = S('scope-exams').locator('label');
  await exams.nth(0).click(); await exams.nth(1).click();
  const inScope = (await S('scope-exams').locator('label.on .words-unit-count').allInnerTexts()).reduce((n, t) => n + parseInt(t, 10), 0);
  check(`${label}｜  勾两份：能选的题就是这两份的`, (await page.locator('[data-testid="type-rows"] .type-name .tiny').allInnerTexts()).reduce((n, t) => n + Number((t.match(/（(\d+) 题）/) || t.match(/有 (\d+)/))[1]), 0), inScope);
  await shot(page, '7-按资料选');
  await page.locator('.chips button', { hasText: '全部题目' }).click();
  // 自己定：只要 4 道拼写、3 道单项选择
  for (const el of await page.locator('[data-testid="type-rows"] li').all()) {
    const name = (await text(el.locator('.type-name'))).split(' ')[0];
    const want = name.startsWith('拼写单词') ? 4 : name.startsWith('单项选择') ? 3 : 0;
    await el.locator('.stepper input').fill(String(want));
  }
  const spellRow = page.locator('[data-testid="type-rows"] li', { hasText: '拼写单词' });
  await spellRow.locator('button', { hasText: '+' }).click();
  check(`${label}｜自己调每种几道：4 + 1 拼写、3 选择 → 8 题`, await text(S('exam-start')), '开始考试（8 题）');
  await S('exam-start').click();
  await page.waitForURL(/\/take/, { timeout: 10000 }).catch(() => {});
  check(`${label}｜  上卷的就是 8 题`, await until(async () => /已答 0\/8/.test(await text(page.locator('.exam-bar')))), true);
  await answerRight(8);
  await submit();
  check(`${label}｜  全答对 → 100%`, `${await text(S('total-score'))}/${(await text(page.locator('body'))).includes('答对 8 / 8 题')}`, '100%/true');

  // ── 填时长、填分值 ──
  await goNew();
  check(`${label}｜回来记得上次怎么组的`, await text(S('exam-start')), '开始考试（8 题）');
  await page.locator('.paper-more summary').click();
  await page.fill('#minutes', '20');
  await page.click('text=我来填每题几分');
  check(`${label}｜选了自己填分值、没填 → 说哪种没填`, /还没填每题几分/.test(await text(S('exam-start'))), true);
  for (const [k, v] of [['拼写单词', '2'], ['单项选择', '5']]) await page.locator('[data-testid="type-rows"] li', { hasText: k }).locator('.type-score input').fill(v);
  check(`${label}｜  填齐了能开考；不横向滚动`, `${await text(S('exam-start'))}/${await noOverflow(page)}`, '开始考试（8 题）/true');
  await shot(page, '8-填分值');
  await S('exam-start').click();
  await page.waitForURL(/\/take/, { timeout: 10000 }).catch(() => {});
  check(`${label}｜  填了时长就有倒计时`, await until(async () => /^(20:00|19:\d\d)$/.test(await text(page.locator('.timer')))), true);
  await answerRight(8);
  await submit();
  check(`${label}｜  填了分值就按分：25 / 25`, /25 ?\/ 25/.test(await text(page.locator('.score-big'))), true);

  // ── 历史、首页 ──
  await page.goto(`${BASE}/app/pubeng/history`, { waitUntil: 'networkidle' });
  const hist = await text(page.locator('.content, main').first());
  check(`${label}｜历史：百分比的写百分比、有分值的写分`, `${hist.includes('答对 3 / 4 题，75%')}/${hist.includes('答对 8 / 8 题，100%')}/${hist.includes('25 / 25')}/${hist.includes(TITLE)}`, 'true/true/true/true');
  await shot(page, '9-历史');

  await page.goto(`${BASE}/app/pubeng`, { waitUntil: 'networkidle' });
  const scores = await page.locator('.list-score').allInnerTexts();
  check(`${label}｜首页最近几次：百分比的写百分比、有分值的写分`, scores.slice(0, 3).join('、'), '25、100%、75%');
  check(`${label}｜  老师的卷子写卷名`, await until(async () => (await text(page.locator('body'))).includes(TITLE)), true);
  await shot(page, '11-首页');
  await page.goto(`${BASE}/app/pubeng/assessment`, { waitUntil: 'networkidle' });
  const ability = await text(page.locator('.content, main').first());
  check(`${label}｜能力评估：按得分率推算，写百分比、不写"预测几分"`, `${/按最近几次的得分率推算 [\d.]+% – [\d.]+%/.test(ability)}/${/历次模考得分率/.test(ability)}/${/预测 \d/.test(ability)}`, 'true/true/false');
  check(`${label}｜  不横向滚动`, await noOverflow(page), true);
  await shot(page, '12-能力评估');

  // ── 按真题结构那种还在 ──
  await goNew();
  await S('exam-tab-template').click();
  check(`${label}｜「按真题结构」还在：列出各部分`, `${(await page.locator('.paper-parts li').count()) > 5}/${/开始考试/.test(await text(S('exam-start')))}`, 'true/true');
  await shot(page, '10-按真题结构');

  // ── 老师撤回，学员就看不到了 ──
  await adm.reload({ waitUntil: 'networkidle' });
  await mine.locator('button', { hasText: '撤回' }).click();
  check(`${label}｜老师撤回`, await until(async () => /草稿/.test(await text(mine))), true);
  check(`${label}｜  列表写着考过 1 次`, /考过 1 次/.test(await text(mine)), true);
  await goNew();
  check(`${label}｜  学员看不到这张卷了`, await card.count(), 0);
  check(`${label}｜页面没报错`, errors.join('；'), '');
  await page.context().close(); await adm.context().close();
}

await Promise.all(WIDTHS.map((w, i) => oneWidth(w, i).catch((e) => { fail++; console.log(`  FAIL ${w[2]}｜走不下去：${String(e.message || e).slice(0, 300)}`); })));
await browser.close();
console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
