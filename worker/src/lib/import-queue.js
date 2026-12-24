// AI 拆题导入的后台排队（改进阶段 2 第三期，PRD P3-C2 / P3-C5）。cron 每分钟叫醒一次 processImportTick。
//
// 一次醒来做两件事：
//   ① 认领几页「待识别」的页（起始 4 页、并发 2），从 KV 取图、读图模型识别；当场能查的几条（乱码、几乎没认出字、
//      比别的页少很多）命中了，趁图还在用另一个提示词再识别一遍、留下两次不一致的地方；然后**立刻删图**（P3-C5）；
//   ② 一个任务的页全有了结果，就分批拆题（import-split.js）：分好批记进 import_split_chunks，
//      每批拆好立刻存下；所有批都拆好才合并成草稿、进「待核对」。没拆成的批下一分钟自动再试、太长的切两半，
//      试到上限还不行才记失败——拆好的批留着，「重新拆题」只拆没拆成的（2026-12 用户要的）。
//
// 认领一律是带条件的 UPDATE（状态还是原来那个才改），两次醒来撞在一起（上一次拆题拖过了一分钟）也不会重复识别、重复拆题。
// 卡在「识别中」超过 10 分钟的页、卡在「拆题中」超过 10 分钟的批（上一次醒来中途被杀了）放回去。
import { chat, costOf, mapLimit, resolveSettings } from './ai.js';
import { pageQuickIssues, altDiffs } from './import-checks.js';
import { assignIds, chunkPages, piecePages, textBefore, halvePiece, splitPiece, splitFailure, assembleSplit,
  SPLIT_MAX_ATTEMPTS, SPLIT_MAX_BUSY, busyBackoffSec } from './import-split.js';
import { dropLines, extractWordLists, hasMoreThanHeadings, wordSections } from './import-words.js';
import { ensureSpellType } from './words.js';
import { SPELL_TYPE } from './word-sense.js';

export const IMPORT_LIMITS = {
  maxPages: 50,          // 一次导入最多 50 页（用户 2026-11-10 定）
  perTick: 4,            // 每次醒来最多识别几页（免费计划一次最多 50 个子请求，读图一页十几到几十秒）
  concurrency: 2,
  maxAttempts: 3,        // 单页失败重试 2 次
  imageTtl: 86400,       // KV 里的图 1 天自动过期兜底
  maxImageBytes: 4 * 1024 * 1024,
  ocrTimeoutMs: 90000,
};

export const SPLIT_LIMITS = {
  // 所有任务加起来同时在拆的批。服务商按每分钟的请求数、token 数限流，一批要写好几千 token：
  // 以前 3 批一起拆，线上常被限流（2026-12）。限流过的批还没拆好时只拆 1 批（busyNow），等它过了再回到 2
  concurrency: 2,
  // 一次醒来最多领几批：免费计划一次醒来的子请求有上限（50），一批要领 1 次、调 AI 1 次、记账 1 次、存结果 1 次，
  // 加上分批、收尾那几次查询，6 批大约 45 次。多的下一分钟接着拆（拆好的都存着）
  perTick: 6,
  budgetMs: 4 * 60000,     // 一次醒来拆了这么久就不再领新的批，留给下一次（cron 一次最长 15 分钟）
  staleMinutes: 10,        // 「拆题中」超过这么久没动静的批放回去（上一次醒来中途被杀了）
};

export const IMPORT_OCR_PROMPT = [
  '请把这张图片里的文字完整、逐字识别出来，按原来的换行输出纯文本。',
  '- 第一行单独写书上印的页码，格式是「【页码】123」；看不到页码就写「【页码】无」。',
  '- 题号、选项字母照原样写出；选项分两栏、三栏排的，一行一行从左往右写，每个选项前面的字母照原样写（不用排成 A、B、C、D 的顺序）。',
  // 手写的分清楚（2026-12，用户拍的英语题书：黑笔写了答案、红笔改过、红笔注了生词意思，还拍进了旁边一页的边）
  '- 印的字照原样写。手写的字（做题人写的答案）不要混进印的句子里：写在这道题题号那一行的末尾，'
    + '格式是「【手写：A】」；写在题目空格里、括号里、题号旁边的手写答案都这样写。',
  // 哪个算数看划没划掉，不看颜色（用户 2026-12-20："根据编辑者的意图，看他是不是把这个答案划掉了或者涂掉了"）
  '- 一处手写写一个【手写：…】。写了又被划掉、涂掉、打了叉、擦掉（还看得出写的什么）的也写出来，后面注「（划掉）」，'
    + '例如原来写 B、划掉、旁边又写了 A，就写「【手写：B（划掉）】【手写：A】」；在原来的字上直接描成另一个字的，原来那个也算划掉。'
    + '涂得看不出写的什么的写「【手写：□（划掉）】」。'
    + '哪个算数只看有没有被划掉、涂掉，不看是什么颜色的笔写的；没划掉的都照样写，不要替写的人挑。',
  '- 手写的注释（生词的中文意思之类）写成「【批注：…】」，跟在它注的那个词或选项后面。',
  '- 照片边上拍进来的旁边一页、从纸背面透过来的字，不是这一页的内容，不要写。',
  '- 表格按行写，同一行的格子之间用空格隔开；公式照原样写（可以用 LaTeX）。',
  '- 看不清的字写 □，不要猜，不要补全，也不要改正原文里的错；',
  '- 不要加任何解释，不要用 Markdown。',
].join('\n');

// 第二遍：换一种说法，让模型换一条路读（两次一致的地方大概率是对的，不一致的地方给人看）
export const IMPORT_OCR_PROMPT_ALT = [
  '这是一页书的照片。请一行一行地抄下图片上的全部文字，保持原来的分行。',
  '- 第一行写「【页码】」加书上印的页码，没有页码写「【页码】无」。',
  '- 每个字都按图片上的样子抄，拿不准的字写 □；不要解释、不要总结、不要用 Markdown。',
  '- 手写的答案写成「【手写：A】」放在那道题题号那一行的末尾，一处手写一个；被划掉、涂掉、打了叉的也写出来，后面注「（划掉）」，'
    + '例如「【手写：B（划掉）】【手写：A】」，不管是什么颜色的笔写的；手写的注释写成「【批注：…】」。',
  '- 旁边一页拍进来的边、纸背面透过来的字不要抄。',
].join('\n');

/** 从识别结果里取出第一行的【页码】，正文去掉那一行。 */
export function takePrintedPage(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const i = lines.findIndex((l) => l.trim());
  const m = i >= 0 ? lines[i].match(/^\s*【\s*页码\s*】\s*(\d{1,4}|无)?/) : null;
  if (!m) return { printedPage: null, body: lines.join('\n').trim() };
  lines.splice(i, 1);
  return { printedPage: m[1] && m[1] !== '无' ? Number(m[1]) : null, body: lines.join('\n').trim() };
}

export const imageKey = (jobId, pageNo, stamp) => `import/${jobId}/${pageNo}/${stamp}`;

async function ocrOnce(env, settings, image, prompt, subjectId) {
  const r = await chat(env, {
    purpose: 'PARSING', feature: 'import_ocr', settings, subjectId, maxTokens: 4000, timeoutMs: IMPORT_LIMITS.ocrTimeoutMs,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }, { type: 'text', text: prompt }] }],
  });
  return { ...takePrintedPage(r.content), cost: costOf(settings, r.usage) };
}

async function recognizePage(env, page, settings, minChars) {
  const db = env.DB;
  const image = page.image_key ? await env.IMPORT_IMAGES.get(page.image_key) : null;
  if (!image) {
    // 图没了（过期、被放弃时删了）：这一页没法再识别，等重拍
    await db.prepare(
      `UPDATE import_pages SET status = '失败', error = ?, image_key = NULL, updated_at = datetime('now')
        WHERE job_id = ? AND page_no = ?`
    ).bind('照片已经不在了（超过一天没识别，或者任务放弃过），请重拍这一页', page.job_id, page.page_no).run();
    return;
  }
  let first;
  try {
    first = await ocrOnce(env, settings, image, IMPORT_OCR_PROMPT, page.subject_id);
  } catch (e) {
    const attempts = Number(page.attempts || 0) + 1;
    const giveUp = attempts >= IMPORT_LIMITS.maxAttempts;
    const msg = `${e.code || 'ai_failed'}${e.detail ? `：${JSON.stringify(e.detail).slice(0, 160)}` : ''}`;
    if (giveUp) await env.IMPORT_IMAGES.delete(page.image_key);
    await db.prepare(
      `UPDATE import_pages SET status = ?, attempts = ?, error = ?, image_key = CASE WHEN ? THEN NULL ELSE image_key END,
              updated_at = datetime('now') WHERE job_id = ? AND page_no = ?`
    ).bind(giveUp ? '失败' : '待识别', attempts, msg, giveUp ? 1 : 0, page.job_id, page.page_no).run();
    return;
  }
  let cost = first.cost ?? 0;
  const quick = pageQuickIssues(first.body, { minChars });
  let alt = null;
  let diffs = [];
  if (quick.length) {
    // 图还在，换个说法再读一遍；第二遍失败不影响第一遍的结果
    try {
      alt = await ocrOnce(env, settings, image, IMPORT_OCR_PROMPT_ALT, page.subject_id);
      cost += alt.cost ?? 0;
      diffs = altDiffs(first.body, alt.body);
    } catch { alt = null; }
  }
  // 识别完（含第二遍）立刻删图，不等核对、不等入库（P3-C5）
  await env.IMPORT_IMAGES.delete(page.image_key);
  await db.batch([
    db.prepare(
      `UPDATE import_pages SET status = '已识别', text = ?, text_alt = ?, printed_page = ?, issues_json = ?, image_key = NULL,
              attempts = attempts + 1, cost_yuan = cost_yuan + ?, error = NULL, updated_at = datetime('now')
        WHERE job_id = ? AND page_no = ?`
    ).bind(first.body, alt ? alt.body : null, first.printedPage ?? alt?.printedPage ?? null,
      JSON.stringify({ quick, altDiffs: diffs }), cost, page.job_id, page.page_no),
    db.prepare(`UPDATE import_jobs SET cost_yuan = cost_yuan + ?, updated_at = datetime('now') WHERE job_id = ?`)
      .bind(cost, page.job_id),
  ]);
}

/** 本学科的题型声明（拆题提示、体检、入库都要）。 */
export async function subjectTypes(db, subjectId) {
  const { results } = await db.prepare(
    `SELECT type_code, name, input_widget, answer_shape, grading_strategy FROM subject_question_types
      WHERE subject_id = ? ORDER BY sort_order, type_code`
  ).bind(subjectId).all();
  return results.map((t) => ({ code: t.type_code, name: t.name, widget: t.input_widget, answerShape: t.answer_shape,
    strategy: t.grading_strategy }));
}

async function sectionTypesOf(db, subjectId) {
  const { results } = await db.prepare(
    `SELECT DISTINCT s.type FROM sections s JOIN exams e ON e.exam_id = s.exam_id
       JOIN courses co ON co.course_code = e.course_code WHERE co.subject_id = ? ORDER BY s.type LIMIT 30`
  ).bind(subjectId).all();
  return results.map((r) => r.type).filter(Boolean);
}

/**
 * 这一轮要拆的页（重拍的只拆重拍那几页），按页序。
 * 要认单词表的任务（import_job_words）：先按规则把单词行取出来（lists），剩下的文字才交给 AI（toSplit）。
 * 认的时候看全部页——一个 unit 的单词表会跨页，标题在前一页——再挑出这一轮那几页的。
 * 只在分批时认一次（plan）存下来，后面每次醒来照用：两千来行认一遍要几毫秒，免费档一次总共 10 毫秒。
 */
async function splitPagesOf(db, job, { plan = false } = {}) {
  const [pageRes, modeRes] = await db.batch([
    db.prepare(
      `SELECT p.page_no, p.printed_page, p.text, p.status, ps.kind, ps.filename, ps.part, ps.parts
         FROM import_pages p LEFT JOIN import_page_sources ps ON ps.job_id = p.job_id AND ps.page_no = p.page_no
        WHERE p.job_id = ? ORDER BY p.page_no`
    ).bind(job.job_id),
    db.prepare('SELECT mode, found_json FROM import_job_words WHERE job_id = ?').bind(job.job_id),
  ]);
  const wordsRow = modeRes.results[0];
  const mode = wordsRow?.mode || 'off';
  const draft = job.draft_json ? JSON.parse(job.draft_json) : null;
  const only = draft?.resplitPages?.length ? new Set(draft.resplitPages.map(Number)) : null;
  let all = pageRes.results.filter((p) => p.status === '已识别')
    .map((p) => ({ pageNo: p.page_no, printedPage: p.printed_page, text: p.text,
      source: p.kind ? { kind: p.kind, filename: p.filename, part: p.part, parts: p.parts } : null }));
  let words = { lists: [], repeated: 0 };
  const before = new Map(all.map((p) => [p.pageNo, p.text]));
  if (mode !== 'off') {
    let x = !plan && wordsRow.found_json ? JSON.parse(wordsRow.found_json) : null;
    if (!x) {
      const { lists, repeated, gone } = extractWordLists(all);
      x = { lists, repeated, gone };
      await db.prepare('UPDATE import_job_words SET found_json = ? WHERE job_id = ?').bind(JSON.stringify(x), job.job_id).run();
    }
    all = dropLines(all, x.gone);
    words = { repeated: x.repeated,
      lists: x.lists.map((l) => ({ ...l, words: l.words.filter((w) => !only || only.has(w.pageNo)) })).filter((l) => l.words.length) };
  }
  const pages = all.filter((p) => !only || only.has(p.pageNo));
  // 取走单词之后只剩标题的页不用再交给 AI；本来就没有单词的页照旧
  const toSplit = mode === 'only' ? [] : pages.filter((p) => p.text === before.get(p.pageNo) || hasMoreThanHeadings(p.text));
  return { draft, only, mode, words, pages, toSplit, pageMap: new Map(pages.map((p) => [p.pageNo, p])), order: pages.map((p) => p.pageNo) };
}

const failJob = (db, jobId, message) => db.prepare(
  `UPDATE import_jobs SET status = '失败', error = ?, updated_at = datetime('now') WHERE job_id = ? AND status = '拆题中'`
).bind(message, jobId).run();

/** 分批：这一轮的页按 chunkPages 分好，一批一行（上一轮的批先清掉）。没有页可拆的直接收尾或记失败。 */
async function planSplit(env, job) {
  const db = env.DB;
  const ctx = await splitPagesOf(db, job, { plan: true });
  if (!ctx.pages.length && !ctx.only) return failJob(db, job.job_id, '一页都没有识别出来，拆不了题。请检查「图片解析 AI」的配置，或重拍后重试');
  const stmts = [db.prepare('DELETE FROM import_split_chunks WHERE job_id = ?').bind(job.job_id)];
  if (ctx.mode === 'only' && !ctx.words.lists.length && !ctx.only) {
    return failJob(db, job.job_id, '没有认出单词表（要一行一个：英文单词、词性、中文意思，连着 3 行以上）。资料里要是有题，请重新导入、选「单词和题目都要」');
  }
  const chunks = chunkPages(ctx.toSplit);
  for (const chunk of chunks) {
    stmts.push(db.prepare(
      `INSERT INTO import_split_chunks (job_id, page_from, off_from, off_to, pages_json, status) VALUES (?, ?, 0, NULL, ?, '待拆')`
    ).bind(job.job_id, chunk[0].pageNo, JSON.stringify(chunk.map((p) => p.pageNo))));
  }
  await db.batch(stmts);
  // 没东西要 AI 拆，直接收尾：重拍的页一页都没识别出来（去掉这几页原来的题）；只要单词的；整份就是单词表的
  if (!chunks.length) await finishSplit(env, job.job_id, new Map());
}

/** 页都有结果的任务：认领（同时到的只有一个改得成）、分批。 */
async function claimAndPlan(env, job) {
  const r = await env.DB.prepare(
    `UPDATE import_jobs SET status = '拆题中', updated_at = datetime('now') WHERE job_id = ? AND status = '识别中'`
  ).bind(job.job_id).run();
  if (r.meta.changes) await planSplit(env, job);
}

/** 只要单词、又没有照片的任务：不用 AI，点了开始当场做完，不等下一分钟的 cron。回最后的状态。 */
export async function planNow(env, jobId) {
  const load = () => env.DB.prepare('SELECT * FROM import_jobs WHERE job_id = ?').bind(jobId).first();
  await claimAndPlan(env, await load());
  return (await load()).status;
}

/** 一批的标签（页面、失败原因里用）：第 3 页 / 第 3–4 段 / 第 5 页的一部分 */
export function pieceLabel(piece, pageMap) {
  const unit = pageMap.get(piece.pages[0])?.source ? '段' : '页';
  const a = piece.pages[0];
  const b = piece.pages.at(-1);
  const part = piece.pages.length === 1 && (piece.offFrom || piece.offTo != null) ? '的一部分' : '';
  return `第 ${a}${a !== b ? `–${b}` : ''} ${unit}${part}`;
}

const pieceOf = (row) => ({ pages: JSON.parse(row.pages_json), offFrom: row.off_from, offTo: row.off_to });
const keyOf = (row) => `${row.job_id}|${row.page_from}|${row.off_from}`;

async function splitContext(env, jobId, cache) {
  if (cache.has(jobId)) return cache.get(jobId);
  const db = env.DB;
  const job = await db.prepare('SELECT * FROM import_jobs WHERE job_id = ?').bind(jobId).first();
  const subject = await db.prepare('SELECT name FROM subjects WHERE subject_id = ?').bind(job.subject_id).first();
  const ctx = { job, subjectName: subject?.name || '', ...(await splitPagesOf(db, job)),
    types: await subjectTypes(db, job.subject_id), sectionTypes: await sectionTypesOf(db, job.subject_id) };
  cache.set(jobId, ctx);
  return ctx;
}

/**
 * 领一批（一条语句：挑、判上限、改状态一起做，两次醒来撞在一起也不会领到同一批）：
 * 全局在拆的不超过 limit（平常 SPLIT_LIMITS.concurrency，限流过的没拆好时 1）；skip 里是这次醒来刚失败过的
 *（下一分钟再试，不当场连着试）；限流的批 next_try_at 没到不领。
 */
function claimPiece(db, skip, limit) {
  return db.prepare(
    `UPDATE import_split_chunks SET status = '拆题中', updated_at = datetime('now')
      WHERE rowid = (SELECT c.rowid FROM import_split_chunks c JOIN import_jobs j ON j.job_id = c.job_id
                      WHERE c.status = '待拆' AND j.status = '拆题中'
                        AND (c.next_try_at IS NULL OR c.next_try_at <= datetime('now'))
                        AND c.job_id || '|' || c.page_from || '|' || c.off_from NOT IN (SELECT value FROM json_each(?))
                      ORDER BY j.created_at, c.page_from, c.off_from LIMIT 1)
        AND status = '待拆'
        AND (SELECT COUNT(*) FROM import_split_chunks c JOIN import_jobs j ON j.job_id = c.job_id
              WHERE c.status = '拆题中' AND j.status = '拆题中') < ?
      RETURNING *`
  ).bind(JSON.stringify([...skip]), limit).first();
}

/** 有被限流过、还没拆好的批：服务商那边还紧，这次醒来只拆 1 批 */
async function busyNow(db) {
  const r = await db.prepare(
    `SELECT 1 AS x FROM import_split_chunks c JOIN import_jobs j ON j.job_id = c.job_id
      WHERE c.rate_hits > 0 AND c.status IN ('待拆', '拆题中') AND j.status = '拆题中' LIMIT 1`
  ).first();
  return Boolean(r);
}

/**
 * 拆一批、存下结果；没拆成的：太长的切两半、限流的往后排（不算次数）、别的下一分钟再试、试到上限记失败。
 * 返回 { busy }：这批被服务商限流了，这次醒来别再领新的批。
 */
async function runPiece(env, row, settings, cache, skip) {
  const db = env.DB;
  const ctx = await splitContext(env, row.job_id, cache);
  const piece = pieceOf(row);
  const where = [row.job_id, row.page_from, row.off_from];
  const addCost = (cost) => db.prepare(`UPDATE import_jobs SET cost_yuan = cost_yuan + ?, updated_at = datetime('now') WHERE job_id = ?`)
    .bind(cost || 0, row.job_id);
  try {
    const r = await splitPiece(env, {
      subjectId: ctx.job.subject_id, subjectName: ctx.subjectName, types: ctx.types, sectionTypes: ctx.sectionTypes,
      pages: piecePages(piece, ctx.pageMap), before: textBefore(piece, ctx.order, ctx.pageMap), settings,
    });
    await db.batch([
      db.prepare(
        `UPDATE import_split_chunks SET status = '已拆', result_json = ?, error = NULL, attempts = attempts + 1, cost_yuan = cost_yuan + ?,
                updated_at = datetime('now') WHERE job_id = ? AND page_from = ? AND off_from = ? AND status = '拆题中'`
      ).bind(JSON.stringify({ sections: r.sections, answerKey: r.answerKey, continuation: r.continuation }), r.cost, ...where),
      addCost(r.cost),
    ]);
    return { busy: false };
  } catch (e) {
    const f = splitFailure(e);
    const attempts = Number(row.attempts || 0) + 1;
    const halves = f.shrink ? halvePiece(piece, ctx.pageMap) : null;
    if (halves) {
      // 前一半就地改这一行（页号、起点没变），后一半新加一行；都从 0 次重新算
      const note = `${f.reason}，切成两半再拆`;
      await db.batch([
        db.prepare(
          `UPDATE import_split_chunks SET pages_json = ?, off_to = ?, status = '待拆', attempts = 0, next_try_at = NULL, error = ?,
                  cost_yuan = cost_yuan + ?, updated_at = datetime('now') WHERE job_id = ? AND page_from = ? AND off_from = ? AND status = '拆题中'`
        ).bind(JSON.stringify(halves[0].pages), halves[0].offTo, note, e.cost || 0, ...where),
        db.prepare(
          `INSERT INTO import_split_chunks (job_id, page_from, off_from, off_to, pages_json, status, error) VALUES (?, ?, ?, ?, ?, '待拆', ?)`
        ).bind(row.job_id, halves[1].pages[0], halves[1].offFrom, halves[1].offTo, JSON.stringify(halves[1].pages), note),
        addCost(e.cost),
      ]);
      return { busy: false };
    }
    if (f.busy) {
      // 限流、过载：不算重试次数，按 1、2、4…分钟往后排；被拒满 SPLIT_MAX_BUSY 次才记失败
      const hits = Number(row.rate_hits || 0) + 1;
      const giveUp = hits >= SPLIT_MAX_BUSY;
      const waitSec = busyBackoffSec(hits, e.retryAfterMs);
      skip.add(keyOf(row));
      const note = giveUp ? `${f.reason}，等了 ${hits} 回还是不行` : `${f.reason}，${Math.ceil(waitSec / 60)} 分钟后再试（第 ${hits} 回）`;
      await db.batch([
        db.prepare(
          `UPDATE import_split_chunks SET status = ?, rate_hits = ?, next_try_at = datetime('now', ?), error = ?, cost_yuan = cost_yuan + ?,
                  updated_at = datetime('now') WHERE job_id = ? AND page_from = ? AND off_from = ? AND status = '拆题中'`
        ).bind(giveUp ? '失败' : '待拆', hits, `+${waitSec} seconds`, note, e.cost || 0, ...where),
        addCost(e.cost),
      ]);
      return { busy: true };
    }
    const giveUp = attempts >= SPLIT_MAX_ATTEMPTS;
    if (!giveUp) skip.add(keyOf(row));
    await db.batch([
      db.prepare(
        `UPDATE import_split_chunks SET status = ?, attempts = ?, error = ?, cost_yuan = cost_yuan + ?, updated_at = datetime('now')
          WHERE job_id = ? AND page_from = ? AND off_from = ? AND status = '拆题中'`
      ).bind(giveUp ? '失败' : '待拆', attempts, `${f.reason}（第 ${attempts} 次）`, e.cost || 0, ...where),
      addCost(e.cost),
    ]);
    return { busy: false };
  }
}

/** 一个任务的批都有了结果：全拆好就合并成草稿进「待核对」；有没拆成的记失败，拆好的留着。 */
async function finishSplit(env, jobId, cache) {
  const db = env.DB;
  const { results: rows } = await db.prepare(
    'SELECT * FROM import_split_chunks WHERE job_id = ? ORDER BY page_from, off_from'
  ).bind(jobId).all();
  if (rows.some((r) => r.status === '待拆' || r.status === '拆题中')) return false;
  const ctx = await splitContext(env, jobId, cache);
  const failed = rows.filter((r) => r.status === '失败');
  if (failed.length) {
    const list = failed.map((r) => `${pieceLabel(pieceOf(r), ctx.pageMap)}：${r.error}`).join('；');
    const ok = rows.length - failed.length;
    await failJob(db, jobId, `有 ${failed.length} 批没拆成（${list}）。${ok ? `另外 ${ok} 批已经拆好、留着，` : ''}`
      + `点「重新拆题」只重拆没拆成的${failed.length > 1 ? '这几' : '这一'}批`);
    return true;
  }
  const split = assembleSplit(rows.map((r) => JSON.parse(r.result_json)), ctx.pages, ctx.types);
  const { answerKeyUnmatched } = split;
  // 单词表排在最前面：夹在 AI 拆的大题中间，跨大题连着编的题号会被它打断
  const sections = [...wordSections(ctx.words.lists), ...split.sections];
  if (ctx.words.lists.length && !ctx.types.some((t) => t.code === SPELL_TYPE)) await ensureSpellType(db, ctx.job);
  const { draft, only } = ctx;
  let next;
  if (!only) {
    assignIds(sections);
    next = { sections, resolved: [], edited: {}, nextId: sections.reduce((n, s) => n + s.questions.length, 0) + 1,
      answerKeyUnmatched: answerKeyUnmatched || [], ...(ctx.words.repeated ? { wordsRepeated: ctx.words.repeated } : {}) };
  } else {
    // 重拍：去掉这几页原来的题，新拆出来的题按大题类别 + 标题放回原来那一部分（没有就加在最后）
    next = { ...draft, resplitPages: [] };
    let n = draft.nextId || 1;
    for (const s of next.sections) s.questions = s.questions.filter((q) => !only.has(q.pageNo));
    for (const ns of sections) {
      for (const q of ns.questions) q.id = `q${n++}`;
      const hit = next.sections.find((s) => s.type === ns.type && (s.title || '') === (ns.title || ''));
      if (hit) {
        hit.questions.push(...ns.questions);
        hit.questions.sort((a, b) => a.pageNo - b.pageNo || (a.no ?? 0) - (b.no ?? 0));
        if (ns.passage && !hit.passage) hit.passage = ns.passage;
        if (hit.words) hit.questions.forEach((q, i) => { q.no = i + 1; });   // 单词的题号是我们编的，重新数一遍
      } else next.sections.push(ns);
    }
    next.sections = next.sections.filter((s) => s.questions.length);
    next.nextId = n;
    // 重拍的那几页上要是有答案表，对不上的接在原来的后面（编号按位置算，原来那些点过的"没问题"不受影响）
    next.answerKeyUnmatched = [...(draft.answerKeyUnmatched || []), ...(answerKeyUnmatched || [])];
  }
  await db.prepare(
    `UPDATE import_jobs SET status = '待核对', draft_json = ?, error = NULL, updated_at = datetime('now')
      WHERE job_id = ? AND status = '拆题中'`
  ).bind(JSON.stringify(next), jobId).run();
  return true;
}

/** 拆题这一半：放回卡住的批 → 页全有结果的任务分批 → 领批来拆（有时限）→ 批都有结果的任务收尾。 */
async function splitTick(env, done) {
  const db = env.DB;
  await db.prepare(
    `UPDATE import_split_chunks SET status = '待拆', updated_at = datetime('now') WHERE status = '拆题中' AND updated_at < datetime('now', ?)`
  ).bind(`-${SPLIT_LIMITS.staleMinutes} minutes`).run();

  // 页全有结果的任务：分批，进「拆题中」。一次醒来分一份（分批本身不调 AI，很快；一份一份来是为了先到先拆）
  const { results: ready } = await db.prepare(
    `SELECT j.* FROM import_jobs j
      WHERE j.status = '识别中'
        AND NOT EXISTS (SELECT 1 FROM import_pages p WHERE p.job_id = j.job_id AND p.status IN ('待识别', '识别中'))
      ORDER BY j.created_at LIMIT 1`
  ).all();
  // 「拆题中」却一批都没有、十分钟没动的（旧版本整份一次拆、中途被杀，卡在这里的）：重新分批
  const { results: orphans } = await db.prepare(
    `SELECT j.* FROM import_jobs j WHERE j.status = '拆题中' AND j.updated_at < datetime('now', ?)
        AND NOT EXISTS (SELECT 1 FROM import_split_chunks c WHERE c.job_id = j.job_id)`
  ).bind(`-${SPLIT_LIMITS.staleMinutes} minutes`).all();
  for (const job of ready) await claimAndPlan(env, job);
  for (const job of orphans) await planSplit(env, job);

  const pending = await db.prepare(
    `SELECT DISTINCT c.job_id FROM import_split_chunks c JOIN import_jobs j ON j.job_id = c.job_id WHERE c.status = '待拆' AND j.status = '拆题中'`
  ).all();
  const cache = new Map();
  if (pending.results.length) {
    const settings = await resolveSettings(env, 'TEXT_PARSING');
    if (!settings) {
      for (const { job_id } of pending.results) {
        await failJob(db, job_id, '「文字解析 AI」和「图片解析 AI」都没配，拆不了题。到 AI 配置页配好后点「重新拆题」');
      }
    } else {
      // 一轮一轮来：一轮领到并发上限那么多批、一起拆，拆完再领下一轮（切出来的两半下一轮就能领到）。
      // 这一轮里有批被限流了：这次醒来不再领新的批（再领也是被拒，白占它的等待次数）
      const skip = new Set();
      const started = Date.now();
      const limit = (await busyNow(db)) ? 1 : SPLIT_LIMITS.concurrency;
      let claimed = 0;
      let busy = false;
      while (!busy && claimed < SPLIT_LIMITS.perTick && Date.now() - started < SPLIT_LIMITS.budgetMs) {
        const round = [];
        while (round.length < limit && claimed < SPLIT_LIMITS.perTick) {
          const row = await claimPiece(db, skip, limit);
          if (!row) break;
          round.push(row);
          claimed++;
        }
        if (!round.length) break;
        await Promise.all(round.map(async (row) => {
          const r = await runPiece(env, row, settings, cache, skip);
          if (r?.busy) busy = true;
          done.splitCalls++;
        }));
      }
    }
  }

  // 批都有了结果的任务收尾（这次拆的、上一次醒来拆完还没收尾的都算）
  const { results: splitting } = await db.prepare(
    `SELECT j.job_id FROM import_jobs j WHERE j.status = '拆题中' AND EXISTS (SELECT 1 FROM import_split_chunks c WHERE c.job_id = j.job_id)`
  ).all();
  for (const { job_id } of splitting) {
    if (await finishSplit(env, job_id, cache)) done.split.push(job_id);
  }
}

/** cron 每分钟一次。返回这次做了什么（测试、日志用）。 */
export async function processImportTick(env, opts = {}) {
  const db = env.DB;
  const perTick = opts.perTick ?? IMPORT_LIMITS.perTick;
  const done = { recognized: 0, split: [], splitCalls: 0 };
  if (!env.IMPORT_IMAGES) return done;

  // 上一次醒来中途被杀、卡在「识别中」的页放回去
  await db.prepare(
    `UPDATE import_pages SET status = '待识别' WHERE status = '识别中' AND updated_at < datetime('now', '-10 minutes')`
  ).run();

  const { results: queued } = await db.prepare(
    `SELECT p.job_id, p.page_no, p.image_key, p.attempts, j.subject_id
       FROM import_pages p JOIN import_jobs j ON j.job_id = p.job_id
      WHERE p.status = '待识别' AND j.status IN ('待识别', '识别中')
      ORDER BY j.created_at, p.page_no LIMIT ?`
  ).bind(perTick).all();
  const claimed = [];
  for (const p of queued) {
    const r = await db.prepare(
      `UPDATE import_pages SET status = '识别中', updated_at = datetime('now') WHERE job_id = ? AND page_no = ? AND status = '待识别'`
    ).bind(p.job_id, p.page_no).run();
    if (r.meta.changes) claimed.push(p);
  }
  if (claimed.length) {
    for (const jobId of new Set(claimed.map((p) => p.job_id))) {
      await db.prepare(`UPDATE import_jobs SET status = '识别中', updated_at = datetime('now') WHERE job_id = ? AND status = '待识别'`)
        .bind(jobId).run();
    }
    const settings = await resolveSettings(env, 'PARSING');
    if (!settings) {
      for (const p of claimed) {
        await db.prepare(`UPDATE import_pages SET status = '待识别', error = ? WHERE job_id = ? AND page_no = ?`)
          .bind('「图片解析 AI」还没配，配好后会接着识别', p.job_id, p.page_no).run();
      }
    } else {
      // "字数偏少"的线：同一任务已识别各页字数中位数的一半（3 页以上才判）
      const minCharsOf = new Map();
      for (const jobId of new Set(claimed.map((p) => p.job_id))) {
        const { results } = await db.prepare(`SELECT length(text) AS n FROM import_pages WHERE job_id = ? AND status = '已识别'`).bind(jobId).all();
        const xs = results.map((r) => Number(r.n || 0)).filter((n) => n > 0).sort((a, b) => a - b);
        minCharsOf.set(jobId, xs.length >= 3 ? Math.floor(xs[Math.floor(xs.length / 2)] / 2) : 0);
      }
      await mapLimit(claimed, IMPORT_LIMITS.concurrency, (p) => recognizePage(env, p, settings, minCharsOf.get(p.job_id)));
      done.recognized = claimed.length;
    }
  }

  await splitTick(env, done);
  return done;
}
