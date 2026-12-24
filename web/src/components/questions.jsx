import { RichText } from './rich-text.jsx';
import { pct } from '../lib/score.js';
import { answerLetters, letterOf as optionLetter, toggleLetter } from '../../../worker/src/lib/choice.js';
// 题目渲染。作答页与成绩报告共用，靠 review 开关切换只读与可作答。

export { optionLetter };

export function optionText(opt) {
  return String(opt).replace(/^\s*[A-Z]\s*[.、．)]\s*/, '');
}

// 同一部分内所有题共用一组长选项（段落大意、填句补文、填词补文），
// 就把选项库提到部分开头显示一次，每题只留一排字母按钮，免得同样的
// 五到十二条长句在一页里重复十遍。
//
// 阈值取 5：阅读判断只有 True/False/Not Given 三条、阅读理解选择四条且
// 每题各不相同，这两类直接把选项排在题目下面更好读。
const SHARED_MIN_OPTIONS = 5;

export function sharedOptionsOf(section) {
  const qs = section.questions.filter((q) => q.options?.length);
  if (qs.length < 2) return null;
  if (qs[0].options.length < SHARED_MIN_OPTIONS) return null;
  const first = JSON.stringify(qs[0].options);
  return qs.every((q) => JSON.stringify(q.options) === first) ? qs[0].options : null;
}

export function OptionBank({ options }) {
  return (
    <div className="card card-pad" style={{ background: '#fafbfc', marginBottom: 12 }}>
      <div className="tiny muted" style={{ marginBottom: 6 }}>选项库</div>
      <div className="stack" style={{ fontSize: 14 }}>
        {options.map((o, i) => (
          <div key={i}>
            <strong>{optionLetter(o, i)}.</strong> <RichText text={optionText(o)} />
          </div>
        ))}
      </div>
    </div>
  );
}

// 得分单元分两类（§6.4.5）：BLANK / OPTION 是学生逐个填的**输入单元**，
// SCORE_POINT / STEP 是学生写一整段、判分时才拆的**判定单元**。
// 只有输入单元会改变作答控件的形状。
// 一题多空：一空一个输入框，答案存成 {"单元序号":"答案"} 的 JSON。
// 用序号不用数组下标——题目改版加删空之后下标会整体错位，而且不报错。
function parseItemAnswer(raw) {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

const INPUT_KINDS = ['BLANK', 'OPTION'];
const JUDGE_KINDS = ['SCORE_POINT', 'STEP'];
const inputItemsOf = (q) => (q.items || []).filter((it) => INPUT_KINDS.includes(it.kind));
const judgeItemsOf = (q) => (q.items || []).filter((it) => JUDGE_KINDS.includes(it.kind));

/**
 * 这道题用哪种作答控件。以学科的题型声明为准（服务端带来的 inputWidget），其次看得分单元。
 *
 * 以前按题型名猜：不是作文、不是 fill_text 就当选择题。生化的名词解释、问答没有选项，
 * 按选择题渲染时 options 是 null，一 map 就整页白屏（2026-10-04 浏览器实测）。
 * 最后一条兜底同理：没声明控件、也没有选项的题给一个文本框，绝不按选择题渲染。
 */
function widgetOf(q) {
  if (inputItemsOf(q).length) return 'blanks';
  if (q.questionType === 'essay') return 'essay';   // 英语作文：按词数统计、写作提示
  // 题型声明了控件就照声明（改进阶段 2 P1-X6）。以前"有采分点就走大框"排在看声明之前，
  // 公共英语的词组翻译声明的是单行（0018），照样给了一个 160px 高的大文本框。
  // 声明单行、但按采分点判的题（词组翻译）：单行输入、判完像整段作答那样显示逐点结果。
  if (q.inputWidget === 'textarea') return 'long';
  if (q.inputWidget === 'text' && judgeItemsOf(q).length) return 'line';
  if (q.inputWidget === 'text' || q.questionType === 'fill_text') return 'text';
  if (judgeItemsOf(q).length) return 'long';
  if (q.options?.length) return 'choice';
  return 'long';
}

// 选项多而短（段落填空的 15 个词库选项）时排成网格：竖排一长串，手机上要划好几屏（P1-X2）
const GRID_MIN_OPTIONS = 8;
const GRID_MAX_CHARS = 20;
function gridOptions(q) {
  const opts = q.options || [];
  return opts.length >= GRID_MIN_OPTIONS && opts.every((o) => optionText(o).length <= GRID_MAX_CHARS);
}

/**
 * 这道题算不算作答了。
 *
 * 多单元题的作答是一串 JSON，一个空都没填时它长这样：{"1":"","2":""}——
 * 直接判字符串非空的话，一道全空的填空题会被算成"已答"，答题卡显示 51/51，
 * 学生按提示交了卷才发现空着。
 */
export function hasAnswer(q, value) {
  const raw = value ?? '';
  if (!inputItemsOf(q).length) return Boolean(String(raw).trim());
  const obj = parseItemAnswer(String(raw));
  return Object.values(obj).some((v) => String(v ?? '').trim());
}

/**
 * 一道题。
 * review=false 时可作答；review=true 时只读并标出对错。
 */
export function Question({ q, compact, value, onChange, review, pendingLabel }) {
  const answered = review ? q.userAnswer : value;
  const blanks = inputItemsOf(q);
  const widget = widgetOf(q);

  return (
    <div className="q-card">
      <div style={{ display: 'flex', alignItems: 'flex-start' }}>
        <span className="q-num">{q.ord}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* "给定词"只属于英语的词形改写（题干就是那个词）。生化的填空题干是一句带＿的话，
              有一空一框的得分单元，走下面普通题干——以前它也被套上"给定词："加粗。 */}
          {widget === 'text' && q.questionType === 'fill_text' ? (
            <div className="q-stem">
              给定词：<strong className="mono"><RichText text={q.stem} assets={q.assets} /></strong>
            </div>
          ) : (
            <div className="q-stem" style={{ whiteSpace: 'pre-wrap' }}>
              {/* 题干里可能有 ![图] 和 $公式$（§6.4.6）。没有标记的题走 RichText
                  里那条"原样一个 span"的分支，DOM 与改造前一样。 */}
              <RichText text={q.stem} assets={q.assets} />
            </div>
          )}

          {review ? <Verdict q={q} pendingLabel={pendingLabel} /> : null}
        </div>
      </div>

      <div style={{ marginTop: 10 }}>
        {widget === 'blanks' ? (
          <MultiBlank q={q} items={blanks} value={answered} onChange={onChange} review={review} />
        ) : widget === 'essay' ? (
          <Essay q={q} value={answered} onChange={onChange} review={review} />
        ) : widget === 'long' || widget === 'line' ? (
          <LongAnswer q={q} value={answered} onChange={onChange} review={review} single={widget === 'line'} />
        ) : widget === 'text' ? (
          <FillBlank q={q} value={answered} onChange={onChange} review={review} />
        ) : compact ? (
          <LetterRow q={q} value={answered} onChange={onChange} review={review} />
        ) : gridOptions(q) ? (
          <div className="choice-grid">
            <ChoiceList q={q} value={answered} onChange={onChange} review={review} />
          </div>
        ) : (
          <ChoiceList q={q} value={answered} onChange={onChange} review={review} />
        )}
      </div>

      {review && q.itemResults?.length && !blanks.length ? <ItemBreakdown q={q} /> : null}

      {review && q.explanation ? (
        <details style={{ marginTop: 10 }}>
          <summary className="small muted" style={{ cursor: 'pointer', minHeight: 32 }}>查看解析</summary>
          <div className="passage" style={{ marginTop: 6 }}>{q.explanation}</div>
        </details>
      ) : null}
    </div>
  );
}

function Verdict({ q, pendingLabel = '待批改' }) {
  if (q.isCorrect === null || q.isCorrect === undefined) {
    // 英语作文批完 is_correct 仍是 NULL（作文不分对错），以前批完了还显示"待批改"
    if (q.aiJudged && q.score !== null && q.score !== undefined) {
      return <span className="badge info" style={{ marginTop: 6 }}>AI 批改 {q.percent ? `得分率 ${pct(q.score / q.points)}` : `${q.score} 分`}</span>;
    }
    return <span className="badge gray" style={{ marginTop: 6 }}>{pendingLabel}</span>;
  }
  // 练习不计分（score 是 0），只写"答对"；以前显示"答对 +0"
  if (q.isCorrect === 1) return <span className="badge ok" style={{ marginTop: 6 }}>答对{q.score && !q.percent ? ` +${q.score}` : ''}</span>;
  // 部分分（§6.4.5）：答错但拿到分的题，只写"答错"会让学生以为这题 0 分。
  // 学科不给部分分时 scoreRate 只会是 0 或 1，这一支走不到。
  if (q.scoreRate > 0 && q.scoreRate < 1) {
    return (
      <span className="row" style={{ marginTop: 6, gap: 6 }}>
        <span className="badge warn">{q.percent ? '答对一部分' : `部分得分 +${q.score}`}</span>
        <span className="tiny muted">得分率 {Math.round(q.scoreRate * 100)}%</span>
      </span>
    );
  }
  // 一空一框的题，每个空下面已经写着标准答案；这里再写一遍，单空题（拼写单词）一屏就出现两三次（P1-X3）
  return (
    <span className="row" style={{ marginTop: 6, gap: 6 }}>
      <span className="badge danger">答错</span>
      {q.correctAnswer && !inputItemsOf(q).length ? <span className="tiny muted">正确答案 {q.correctAnswer}</span> : null}
    </span>
  );
}

// 候选池（"从这几个里任填 N 个"）和无序并列的空：各空没有自己的答案、也不分先后，
// 按位置在某一空旁边标"正确答案 X"是错的（学生把 X 填在了另一空上照样算对）。
// 这类组在组的最后一空下面写一行"第 1、2 空可填：……"，组里有一空没对才写（2026-10-07）。
const GROUP_KEY_KINDS = ['POOL', 'UNORDERED'];

function MultiBlank({ q, items, value, onChange, review }) {
  const current = parseItemAnswer(review ? q.userAnswer : value);
  // 只有一个空的题（拼写单词）不标"第 1 空"：本来就只有一个框，标出来像是还有第 2 空（P1-X3）
  const single = items.length === 1;
  const resultOf = (ord) => {
    for (const g of q.itemResults || []) {
      const hit = (g.items || []).find((x) => x.ord === ord);
      if (hit) return hit;
    }
    return null;
  };
  const groupOf = (ord) => (q.answerKey || []).find((g) => GROUP_KEY_KINDS.includes(g.kind) && g.ords.includes(ord));
  return (
    <div className="stack" style={{ gap: 8 }}>
      {items.map((it) => {
        const r = review ? resultOf(it.ord) : null;
        const g = review ? groupOf(it.ord) : null;
        const lastOfGroup = g && it.ord === Math.max(...g.ords);
        const groupMissed = g && g.ords.some((o) => resultOf(o)?.hit !== 1);
        return (
          <div key={it.ord} className="stack" style={{ gap: 4 }}>
          <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {single ? null : <span className="tiny muted" style={{ minWidth: 40 }}>第 {it.ord} 空</span>}
            {review ? (
              <span className="small" style={{ flex: '1 1 200px' }}>
                <strong className="mono">{current[it.ord] || '（未作答）'}</strong>
                {r && r.hit === 1 ? (
                  <span className="badge ok" style={{ marginLeft: 8 }}>对</span>
                ) : (
                  <>
                    <span className="badge danger" style={{ marginLeft: 8 }}>错</span>
                    {it.answer && !g ? (
                      <span className="tiny muted" style={{ marginLeft: 8 }}>
                        正确答案 <strong className="mono">{it.answer}</strong>
                        {it.altAnswers?.length ? <>（本题也接受：{it.altAnswers.join('、')}）</> : null}
                      </span>
                    ) : null}
                  </>
                )}
                {r?.note ? <span className="tiny muted" style={{ marginLeft: 8 }}>（{r.note}）</span> : null}
              </span>
            ) : (
              <input
                className="input" style={{ flex: '1 1 160px' }}
                value={current[it.ord] || ''}
                autoCapitalize="none" autoCorrect="off" spellCheck="false"
                placeholder={single ? '在此作答' : `第 ${it.ord} 空`}
                onChange={(e) => onChange(JSON.stringify({ ...current, [it.ord]: e.target.value }))}
              />
            )}
          </div>
          {lastOfGroup && groupMissed ? (
            <div className="tiny muted pool-hint">
              {g.label}可填：<strong className="mono">{g.values.join('、')}</strong>{g.note ? `（${g.note}）` : ''}
            </div>
          ) : null}
          </div>
        );
      })}
    </div>
  );
}

// 采分点式判分的逐点结果（名词解释、问答、解答题）。
// 学生要看得见"哪一点没答到"，这正是采分点式判分相对"AI 直接打分"的好处。
function ItemBreakdown({ q }) {
  return (
    <div className="stack" style={{ gap: 4, marginTop: 10 }}>
      <div className="tiny muted">逐点判定</div>
      {(q.itemResults || []).flatMap((g) => (g.items || []).map((it) => {
        const desc = (q.items || []).find((x) => x.ord === it.ord);
        return (
          <div key={`${g.group}-${it.ord}`} className="small">
            <span className={`badge ${it.hit === 1 ? 'ok' : 'danger'}`}>{it.hit === 1 ? '命中' : '未命中'}</span>
            <span style={{ marginLeft: 8 }}>{desc?.answer || `第 ${it.ord} 点`}</span>
            {it.note ? <span className="tiny muted" style={{ marginLeft: 8 }}>（{it.note}）</span> : null}
            {/* AI 逐点给的理由：答到了哪句、缺了什么。学生要看得懂"为什么这一点没给分" */}
            {it.reason ? <div className="tiny muted point-reason">{it.reason}</div> : null}
          </div>
        );
      }))}
    </div>
  );
}

// 整段作答（名词解释、问答、解答题）：一个大文本框，按字数统计（中文不按空格分词）。
// 判分时才按采分点拆，所以这里只存一整段原文，不是 {"序号":"答案"}。
function LongAnswer({ q, value, onChange, review, single }) {
  if (review) {
    return (
      <div className="passage long-answer" style={{ background: '#fafbfc', padding: 12, borderRadius: 8 }}>
        {q.userAnswer || '（未作答）'}
      </div>
    );
  }
  const chars = String(value || '').replace(/\s/g, '').length;
  if (single) {
    return (
      <input className="input" value={value || ''} placeholder="在此作答" onChange={(e) => onChange(e.target.value)} />
    );
  }
  return (
    <>
      <textarea className="textarea long-answer-input" style={{ minHeight: 160 }} value={value || ''}
        placeholder="在此作答" onChange={(e) => onChange(e.target.value)} />
      <div className="tiny muted" style={{ textAlign: 'right' }}>{chars} 字</div>
    </>
  );
}

// 选择题：单选（圆点）、多选（方框，q.many，2026-12-22）。作答存成选项字母，多选按字母排好："ABD"。
// 判完标出每个正确选项；多选没选到的正确选项另写"漏选"——光看绿色分不清哪个是自己选的。
const pickedSet = (v) => new Set(answerLetters(v) || []);

export function ChoiceList({ q, value, onChange, review }) {
  const chosen = pickedSet(value);
  const right = review ? pickedSet(q.correctAnswer) : null;
  const list = q.options.map((opt, i) => {
    const letter = optionLetter(opt, i);
    const picked = chosen.has(letter);
    let cls = 'choice';
    if (review) {
      if (right.has(letter)) cls += ' right';
      else if (picked) cls += ' wrong';
    } else if (picked) cls += ' picked';
    return (
      <label key={i} className={cls}>
        <input type={q.many ? 'checkbox' : 'radio'} name={q.questionId} checked={picked} disabled={review}
          onChange={() => onChange(q.many ? toggleLetter(value, letter) : letter)} />
        <span>
          <span className="key">{letter}.</span>{' '}
          <RichText text={optionText(opt)} assets={q.assets} />
          {review && q.many && right.has(letter) && !picked ? <span className="tiny missed-opt"> 漏选</span> : null}
        </span>
      </label>
    );
  });
  return q.many && !review ? <><ManyHint />{list}</> : list;
}

const ManyHint = () => (
  <p className="tiny muted many-hint">多选题：把正确选项全部选上，多选、少选、错选都不得分</p>
);

// 选项库已在部分开头列过，这里只给一排字母
function LetterRow({ q, value, onChange, review }) {
  const chosen = pickedSet(value);
  const right = review ? pickedSet(q.correctAnswer) : null;
  return (
    <>
    {q.many && !review ? <ManyHint /> : null}
    <div className="wordbank">
      {q.options.map((opt, i) => {
        const letter = optionLetter(opt, i);
        const picked = chosen.has(letter);
        let style;
        if (review) {
          if (right.has(letter)) style = { borderColor: 'var(--ok)', background: 'var(--ok-tint)', color: 'var(--ok)' };
          else if (picked) style = { borderColor: 'var(--danger)', background: 'var(--danger-tint)', color: 'var(--danger)' };
        }
        return (
          <button key={i} type="button" disabled={review} style={style}
            className={picked && !review ? 'picked' : undefined}
            onClick={() => onChange(q.many ? toggleLetter(value, letter) : picked ? '' : letter)}>
            {letter}
          </button>
        );
      })}
    </div>
    </>
  );
}

function FillBlank({ q, value, onChange, review }) {
  if (review) {
    return (
      <div className="small">
        你的答案：<strong className="mono">{q.userAnswer || '（未作答）'}</strong>
        {q.isCorrect === 1 ? null : (
          <span style={{ marginLeft: 12 }}>正确答案：<strong className="mono">{q.correctAnswer}</strong></span>
        )}
      </div>
    );
  }
  return (
    <input className="input" value={value || ''} autoCapitalize="none" autoCorrect="off" spellCheck="false"
      placeholder="填入正确形式" onChange={(e) => onChange(e.target.value)} />
  );
}

function Essay({ q, value, onChange, review }) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean).length;
  if (review) {
    return (
      <>
        <div className="passage" style={{ background: '#fafbfc', padding: 12, borderRadius: 8 }}>
          {q.userAnswer || '（未作答）'}
        </div>
        <p className="tiny muted">
          {q.aiJudged
            ? `AI 已批改，${q.percent ? `得分率 ${pct((q.score ?? 0) / q.points)}` : `得 ${q.score ?? 0} 分`}。`
            : '作文由 AI 批改：在成绩报告页点「批改作文」，批完计入总分。'}
        </p>
      </>
    );
  }
  return (
    <>
      <textarea className="textarea" style={{ minHeight: 220 }} value={value || ''}
        placeholder="在此写作，约 100 词" onChange={(e) => onChange(e.target.value)} />
      <div className="tiny muted" style={{ textAlign: 'right' }}>{words} 词</div>
    </>
  );
}
