import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, get, patch, post } from '../../api.js';
import { Alert, Loading, StatusBadge } from '../../components/ui.jsx';
import { formatBeijing } from '../../lib/time.js';
import { recall, remember, scrollToItem } from '../../lib/last-seen.js';
import { JUDGE_KINDS, PointsEditor, pointsPatch } from '../../components/PointsEditor.jsx';
import { answerLetters, isManyShape, letterOf, lettersOf, toggleLetter } from '../../../../worker/src/lib/choice.js';
import { answerPlace, planTypeChange } from '../../../../worker/src/lib/type-change.js';

// 校对页：/admin/bank/:examId 是整章的列表，?q=题目编号 是改那一道题（2026-12-22，三样都是用户当天提的）：
//   回到列表停在刚才那道题的位置（"他总是从第一项开始，我需要他从我刚才校对的那个位置开始"），离开这一章再进来也一样；
//   「✓ 确认校对无误，下一题」一个按钮：答案已确认、题目已发布、标记已校对，存好，进下一道还没弄完的；
//   题型不对的在这里改，答案栏跟着题型换（搬答案的规则和服务端是同一段代码，worker/src/lib/type-change.js）。
//   从核答案页点「去校对页改这道题」过来的（&from=answers），弄完回到核答案接着核。

/** 这道题弄完了：答案确认了、也发布了（或者停用了）。「下一题」只往没弄完的走。 */
const settled = (q) => Boolean(q.retired_at) || (q.answer_state === '已确认' && q.status === '已发布');

export default function BankReview() {
  const { examId } = useParams();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const selected = sp.get('q');
  const fromAnswers = sp.get('from') === 'answers';
  const [data, setData] = useState(null);
  // 考点库只有这一章所属学科的（学科由服务端按这一章的课程认定）
  const [kpLib, setKpLib] = useState({ subject: null, items: [] });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    const r = await get(`/admin/bank/exams/${examId}`);
    setData(r);
    return r;
  }, [examId]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
    // 读不出来要说：静默吞掉的话候选列表是空的，看着像"这个学科还没有考点"
    get(`/admin/bank/knowledge-points?examId=${encodeURIComponent(examId)}`)
      .then((r) => setKpLib({ subject: r.subject, items: r.knowledgePoints }))
      .catch((e) => setError(`考点列表读不出来：${e.message}`));
  }, [load, examId]);

  const allQuestions = useMemo(
    () => (data ? data.sections.flatMap((s) => s.questions.map((q) => ({ ...q, section: s }))) : []),
    [data]
  );
  const current = selected ? allQuestions.find((q) => q.question_id === selected) : null;
  const at = current ? allQuestions.indexOf(current) : -1;

  // 上次看的是哪道题：打开一道就记下来，回到列表滚到它那里、标出来
  const [last, setLast] = useState(() => recall(`bank.${examId}`));
  useEffect(() => { remember('chapters', examId); }, [examId]);
  // 滚到哪里由这一页自己定。不关掉的话，"后退"回列表时浏览器会再滚回当初点开的那道，把下面定好的位置盖掉
  useEffect(() => {
    const was = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    return () => { window.history.scrollRestoration = was; };
  }, []);
  useEffect(() => {
    if (!current) return;
    remember(`bank.${examId}`, current.question_id);
    setLast(current.question_id);
  }, [current?.question_id]);
  const toTop = useRef(false);   // 整章都弄完了：回列表时停在最上面，看得见那句话
  const listShown = Boolean(data) && !current;
  useEffect(() => {
    if (!listShown) return;
    if (toTop.current) { toTop.current = false; window.scrollTo(0, 0); return; }
    if (last) scrollToItem(`[data-qid="${CSS.escape(last)}"]`);
  }, [listShown]);

  // 从列表打开的，回列表就是浏览器的"后退"；换下一题是替换当前这条，后退一次就回到列表，不用一道道退
  const opened = useRef(false);
  const open = (qid) => { opened.current = true; setNotice(''); setSp({ q: qid }); };
  const go = (qid) => { setNotice(''); setSp({ q: qid, ...(fromAnswers ? { from: 'answers' } : {}) }, { replace: true }); };
  function close() {
    if (fromAnswers) { navigate(`/admin/bank/${examId}/answers`); return; }
    if (opened.current) { opened.current = false; navigate(-1); } else setSp({}, { replace: true });
  }
  // 存好了。next：接着去下一道还没弄完的（这一道后面的先来，再绕回开头）；都弄完了就回列表说一声
  async function saved(next) {
    let fresh;
    try { fresh = await load(); } catch (e) { setError(`存上了，但页面没刷新出来（${e.message}），刷新一下再接着`); close(); return; }
    if (!next || fromAnswers) { close(); return; }
    const list = fresh.sections.flatMap((s) => s.questions);
    const i = list.findIndex((q) => q.question_id === current.question_id);
    const todo = [...list.slice(i + 1), ...list.slice(0, Math.max(0, i))].find((q) => !settled(q));
    if (todo) { go(todo.question_id); return; }
    toTop.current = true;
    setNotice(`这一章的题都校对完了。${fresh.exam.status === '已发布' ? '' : '最后点下面的「发布整卷」，学员就能做整章的卷子了。'}`);
    close();
  }
  const openNotes = data ? data.parsingNotes.filter((n) => !n.resolved).length : 0;

  async function toggleNote(note) {
    await patch(`/admin/bank/notes/${note.id}`, { resolved: !note.resolved });
    await load();
  }

  async function publish() {
    setError(''); setNotice('');
    try {
      const r = await post(`/admin/bank/exams/${examId}/publish`);
      // 扣下多少题必须说出来。界面显示"已发布"而实际只发了一部分，
      // 又没有任何提示，是最糟的一种"成功"（§6.4.10）。
      setNotice(
        `已发布 ${r.published} 题` +
        (r.held ? `，${r.held} 题因标记存疑暂不发布` : '') +
        (r.heldNoAnswer ? `，${r.heldNoAnswer} 题因答案未确认暂不发布` : '')
      );
      await load();
    } catch (e) { setError(e.message); }
  }

  async function unpublish() {
    setError(''); setNotice('');
    try {
      await post(`/admin/bank/exams/${examId}/unpublish`);
      setNotice('已撤回发布，题目回到草稿状态');
      await load();
    } catch (e) { setError(e.message); }
  }

  // 删除内容组（CR-M4）。按钮只给没发布的上传内容组看；有学员做过的由服务端拒绝，
  // 拒绝的原因原样显示（几次作答、几条错题记录），前端不再自己猜一遍。
  async function remove() {
    setError(''); setNotice('');
    const name = data.exam.label || data.exam.title;
    const sure = window.confirm(
      `删除「${name}」？\n这一章的题目、已录的答案和解析、原文留存会一起删掉，删了找不回来。`);
    if (!sure) return;
    try {
      await api(`/admin/bank/exams/${examId}`, { method: 'DELETE' });
      navigate('/admin/bank', { state: { notice: `已删除「${name}」` } });
    } catch (e) { setError(e.message); }
  }

  if (error && !data) return <Alert>{error}</Alert>;
  if (!data) return <Loading />;

  const { exam } = data;
  const reviewedCount = allQuestions.filter((q) => q.reviewed).length;
  const retiredCount = allQuestions.filter((q) => q.retired_at).length;

  return (
    <>
      <div className="page-head">
        <Link className="small" to="/admin/bank">← 返回试卷列表</Link>
        <div className="spread" style={{ marginTop: 8 }}>
          <div>
            <h1>{exam.label || exam.title}</h1>
            <p>
              {exam.course_name}（{exam.course_code}） · 共 {allQuestions.length} 题 ·
              已校对 {reviewedCount} 题{retiredCount ? ` · 已停用 ${retiredCount} 题` : ''}
            </p>
          </div>
          <span className="row" style={{ gap: 8 }}>
            <Link className="btn sm" to={`/admin/bank/${examId}/answers`} data-testid="bank-answers-link">核答案</Link>
            <StatusBadge status={exam.status} />
          </span>
        </div>
      </div>

      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {notice ? <div style={{ marginBottom: 12 }}><Alert kind="success">{notice}</Alert></div> : null}

      {data.parsingNotes.length > 0 ? (
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="spread" style={{ marginBottom: 10 }}>
            <h2 style={{ fontSize: 16 }}>待处理记录</h2>
            <span className={`badge ${openNotes ? 'danger' : 'ok'}`}>
              {openNotes ? `${openNotes} 条待处理` : '全部已处理'}
            </span>
          </div>
          <p className="tiny muted" style={{ marginTop: 0 }}>
            「解析存疑」是解析时拿不准的地方，核对原卷后勾掉；「原题有误」是原始资料本身错了，
            下面写着订正前后，确认订正无误后勾掉。全部处理完才能发布整卷。
          </p>
          <div className="stack">
            {data.parsingNotes.map((n) => (
              <label key={n.id} className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                <input
                  type="checkbox" checked={Boolean(n.resolved)}
                  onChange={() => toggleNote(n)}
                  style={{ width: 18, height: 18, marginTop: 4, flexShrink: 0 }}
                />
                <span className={`small${n.resolved ? ' faint' : ''}`}
                  style={n.resolved ? { textDecoration: 'line-through' } : undefined}>
                  <span className={`badge ${n.note_kind === '原题有误' ? 'warn' : 'gray'}`}
                    style={{ marginRight: 6 }}>{n.note_kind || '解析存疑'}</span>
                  {n.note}
                  {n.corrected_from ? (
                    <span className="tiny faint" style={{ display: 'block', marginTop: 4 }}>
                      订正前：{n.corrected_from}<br />
                      订正后：{n.corrected_to}
                      {n.corrected_by ? `（${n.corrected_by}）` : ''}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        </div>
      ) : null}

      {current ? (
        <QuestionEditor
          key={current.question_id}
          question={current}
          types={data.types || []}
          place={{ n: at + 1, total: allQuestions.length, left: allQuestions.filter((q) => !settled(q)).length }}
          fromAnswers={fromAnswers}
          onPrev={at > 0 ? () => go(allQuestions[at - 1].question_id) : null}
          onNext={at < allQuestions.length - 1 ? () => go(allQuestions[at + 1].question_id) : null}
          tagLibrary={kpLib.items}
          tagSubject={kpLib.subject}
          onClose={close}
          onSaved={saved}
        />
      ) : (
        <>
          {data.sections.map((s) => (
            <div className="card card-pad" key={s.section_id} style={{ marginBottom: 16 }}>
              <div className="spread" style={{ marginBottom: 8 }}>
                <h2 style={{ fontSize: 16 }}>{s.type}</h2>
                <span className="tiny faint">
                  {s.questions.length} 题
                  {s.score_per_question ? ` · 每题 ${s.score_per_question} 分` : ''}
                </span>
              </div>
              {s.passage_text ? (
                <details style={{ marginBottom: 12 }}>
                  <summary className="small muted" style={{ cursor: 'pointer', minHeight: 32 }}>
                    查看原文{s.passage_title ? `：${s.passage_title}` : ''}
                  </summary>
                  <div className="passage" style={{ marginTop: 8 }}>{s.passage_text}</div>
                </details>
              ) : null}
              {s.writing_prompt ? <div className="passage" style={{ marginBottom: 12 }}>{s.writing_prompt}</div> : null}

              <div className="stack">
                {s.questions.map((q) => (
                  <button
                    key={q.question_id}
                    onClick={() => open(q.question_id)}
                    className={`card card-pad${q.question_id === last ? ' last-seen' : ''}`}
                    data-qid={q.question_id}
                    data-retired={q.retired_at ? '1' : undefined}
                    style={{ display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer', border: '1px solid var(--line)',
                      opacity: q.retired_at ? 0.6 : 1 }}
                  >
                    <div className="spread" style={{ marginBottom: 4 }}>
                      <strong className="small">第 {q.ord} 题 <span className="tiny faint">{q.typeName}</span></strong>
                      <span className="row" style={{ gap: 6 }}>
                        {q.question_id === last ? <span className="badge info" data-testid="last-seen">刚才看到这里</span> : null}
                        {q.reviewed ? <span className="badge ok">已校对</span> : null}
                        {q.answer_state && q.answer_state !== '已确认'
                          ? <span className="badge warn">{q.answer_state}</span> : null}
                        {q.retired_at ? <span className="badge danger">已停用</span> : null}
                        <StatusBadge status={q.status} />
                      </span>
                    </div>
                    <div className="small" style={{ color: 'var(--ink-2)' }}>
                      {(q.stem || '（无题干）').slice(0, 120)}
                    </div>
                    <div className="row tiny faint" style={{ marginTop: 6 }}>
                      <span>答案：{answerSummary(q)}</span>
                      {q.knowledgePoints.map((k) => <span key={k} className="tag">{k}</span>)}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}

          <div className="sticky-actions">
            {exam.status === '已发布'
              ? <button className="btn danger" onClick={unpublish}>撤回发布</button>
              : <button className="btn" onClick={publish} disabled={openNotes > 0}>
                  {openNotes > 0 ? `还有 ${openNotes} 条存疑待处理` : '发布整卷'}
                </button>}
            {exam.origin === 'UPLOAD' && exam.status !== '已发布'
              ? <button className="btn danger" onClick={remove}>删除内容组</button>
              : null}
          </div>
        </>
      )}
    </>
  );
}

// 列表里那一行的答案摘要。
//
// 一题多空的答案在 question_items 里，questions.answer 是空的——直接显示后者
// 会让整章 21 道填空题都写着"答案：—"，看起来像 AI 一道都没生成。
// 候选池那类（SET）没有逐空答案，显示池本身，否则同样是一片"—"。
function answerSummary(q) {
  const items = q.items || [];
  if (!items.length) return q.answer || '—';
  const pool = items.find((it) => Array.isArray(it.params?.pool) && it.params.pool.length);
  if (pool) return `候选池：${pool.params.pool.slice(0, 6).join('、')}${pool.params.pool.length > 6 ? '…' : ''}`;
  const parts = items
    .map((it) => String(it.answer ?? '').trim())
    .filter(Boolean);
  if (!parts.length) return '—';
  const text = parts.join(' / ');
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** 答案那几栏（参考答案 / 逐空 / 采分点）从得分单元来。items 传接口那种形状的。 */
const answerFields = (answer, items) => ({
  answer: answer || '',
  // 逐空作答的单元（填空的空、多选的选项）
  items: items.filter((it) => !JUDGE_KINDS.includes(it.kind)).map((it) => ({
    ord: it.ord,
    kind: it.kind,
    strategy: it.strategy,
    groupKey: it.groupKey,
    params: it.params || {},
    answer: it.answer ?? '',
    altAnswers: (it.altAnswers || []).join('、'),
  })),
  // 采分点（名词解释、问答……整段作答、AI 逐点判）。新加的没有序号（ord: null），保存时由服务端编号
  points: items.filter((it) => JUDGE_KINDS.includes(it.kind)).map((it) => ({
    ord: it.ord, answer: it.answer ?? '', weight: String(it.weight ?? 1),
  })),
  removedPoints: [],
});

function QuestionEditor({ question, types, place, fromAnswers, tagLibrary, tagSubject, onPrev, onNext, onClose, onSaved }) {
  const start = useRef(null);
  if (!start.current) start.current = {
    questionType: question.question_type,
    stem: question.stem || '',
    options: question.options || [],
    answerExplanation: question.answer_explanation || '',
    status: question.status,
    answerState: question.answer_state || '已确认',
    answerSource: question.answer_source || 'OFFICIAL',
    reviewed: Boolean(question.reviewed),
    knowledgePoints: question.knowledgePoints,
    ...answerFields(question.answer, question.items || []),
  };
  const [form, setForm] = useState(start.current);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const top = useRef(null);
  // 打开一道题从它的开头看起：列表滚到第 30 题点开，页面以前停在这道题的半腰
  useEffect(() => { top.current?.scrollIntoView({ block: 'start' }); }, []);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const section = question.section;
  const type = types.find((t) => t.code === form.questionType);
  // 改成了别的题型、答案换了地方：换成什么样（null = 答案还在老地方）。和服务端保存时算的是同一个函数
  const planOf = (code, stem) => (code === question.question_type ? null : planTypeChange({
    question: { ...question, stem },
    items: (question.items || []).map((it) => ({ item_ord: it.ord, item_kind: it.kind, answer: it.answer })),
    from: types.find((t) => t.code === question.question_type) || null, to: types.find((t) => t.code === code),
  }));
  const planned = (plan) => answerFields(plan.answer, plan.rows.map((r) => ({ ord: r.item_ord, kind: r.item_kind, answer: r.answer, weight: r.weight })));
  function changeType(code) {
    setForm((f) => {
      const was = planOf(f.questionType, f.stem);
      const plan = planOf(code, f.stem);
      if (!was && !plan) return { ...f, questionType: code };          // 单选 ↔ 多选：答案栏不动
      if (!plan) return { ...f, questionType: code, ...answerFields(question.answer, question.items || []) };
      const has = Boolean(plan.answer) || plan.rows.some((r) => r.answer);
      return {
        ...f, questionType: code, ...planned(plan),
        // 答案搬过来的、或者清空了的，不能还当它是确认过的
        answerState: has ? '待核' : '缺答案', status: f.status === '已发布' ? '草稿' : f.status,
      };
    });
  }
  // 改成填空之后又改题干，空的个数跟着题干变：已经填的按第几空留着
  function changeStem(stem) {
    setForm((f) => {
      const plan = planOf(f.questionType, stem);
      if (plan?.place !== 'blanks' || plan.rows.length === f.items.length) return { ...f, stem };
      return { ...f, stem, items: planned(plan).items.map((it) => ({ ...it, ...f.items.find((x) => x.ord === it.ord) })) };
    });
  }
  const moved = planOf(form.questionType, form.stem);
  const where = type ? answerPlace(type) : question.pointsType ? 'points' : null;
  const showOptions = where === 'choice' || (form.options.length > 0 && !moved?.dropOptions);
  const letters = lettersOf(form.options);
  const many = isManyShape(type);
  const picked = answerLetters(form.answer) || [];
  // 还没存的改动：离开这道题之前问一句（「取消」就是不要了，不问）
  const dirty = JSON.stringify(form) !== JSON.stringify(start.current);
  const leave = (fn) => () => { if (!dirty || window.confirm('这道题改了还没存，不要了？')) fn(); };

  // 单题停用 / 恢复（CR-H4）。导入过的题库文件不许改：内容错了就停用旧题，
  // 再用新的内容组编号上传改好的文件。恢复后是草稿，要在下面把状态改成已发布才对学员可见。
  async function retire() {
    const sure = window.confirm(
      `停用第 ${question.ord} 题？\n停用后学员组卷和练习都抽不到它，错题本里也不再显示；` +
      '作答记录和成绩报告保留。可以恢复，恢复后是草稿，要重新发布。');
    if (!sure) return;
    setBusy('retire'); setError('');
    try {
      await post(`/admin/bank/questions/${question.question_id}/retire`);
      await onSaved();
    } catch (e) { setError(e.message); setBusy(''); }
  }
  async function restore() {
    setBusy('restore'); setError('');
    try {
      await post(`/admin/bank/questions/${question.question_id}/restore`);
      await onSaved();
    } catch (e) { setError(e.message); setBusy(''); }
  }

  // done：「确认校对无误，下一题」——答案状态、题目状态、已校对不用一个个点，跟着这一下存（用户 2026-12-22）
  async function save(done) {
    setBusy(done ? 'done' : 'save'); setError('');
    try {
      const { points, removedPoints, questionType, ...rest } = { ...form, ...(done ? { answerState: '已确认', status: '已发布', reviewed: true } : {}) };
      const pts = pointsPatch(points, removedPoints);
      await patch(`/admin/bank/questions/${question.question_id}`, {
        ...rest,
        ...(questionType === question.question_type ? {} : { questionType }),
        options: showOptions && form.options.length ? form.options : null,
        ...pts,
        items: [
          ...form.items.map((it) => ({
            ord: it.ord,
            answer: it.answer === '' ? null : it.answer,
            altAnswers: it.altAnswers.split(/[、,，]/).map((x) => x.trim()).filter(Boolean),
          })),
          ...pts.items,
        ],
      });
      await onSaved(done);
      setBusy('');
    } catch (e) {
      setError(e.message);
      setBusy('');
    }
  }

  return (
    <div className="review-split" ref={top} style={{ scrollMarginTop: 12 }} data-testid="bank-editor" data-qid={question.question_id}>
      {/* 左栏：原文对照。PC 上吸顶常驻，移动端折叠到上方 */}
      <div className="card card-pad review-source">
        <div className="spread" style={{ marginBottom: 8 }}>
          <h2 style={{ fontSize: 15 }}>原文对照</h2>
          <span className="tiny faint">{section.type}</span>
        </div>
        {section.passage_title ? <strong className="small">{section.passage_title}</strong> : null}
        {section.passage_text || section.writing_prompt ? (
          <div className="passage" style={{ marginTop: 8 }}>
            {section.passage_text || section.writing_prompt}
          </div>
        ) : <p className="small faint">本部分没有独立原文，题干即全部内容。</p>}
      </div>

      {/* 右栏：编辑表单 */}
      <div className="card card-pad">
        <div className="spread" style={{ marginBottom: 12 }}>
          <h2 style={{ fontSize: 15 }}>第 {question.ord} 题 <span className="tiny faint" data-testid="bank-place">{place.n} / {place.total}{place.left ? ` · 还剩 ${place.left} 道没弄完` : ''}</span></h2>
          <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button className="btn ghost sm" onClick={leave(onClose)}>{fromAnswers ? '回去接着核' : '返回列表'}</button>
            {fromAnswers ? null : (
              <>
                <button className="btn ghost sm" onClick={onPrev ? leave(onPrev) : undefined} disabled={!onPrev || Boolean(busy)} data-testid="bank-prev">上一题</button>
                <button className="btn ghost sm" onClick={onNext ? leave(onNext) : undefined} disabled={!onNext || Boolean(busy)} data-testid="bank-next">下一题</button>
              </>
            )}
          </span>
        </div>

        <div className="field">
          <label htmlFor="questionType">题型</label>
          <select id="questionType" className="input" value={form.questionType} onChange={(e) => changeType(e.target.value)}>
            {type ? null : <option value={form.questionType}>{question.typeName}（这门课没有这个题型）</option>}
            {types.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
          </select>
          {moved ? (
            <p className="tiny faint" style={{ marginTop: 4 }} data-testid="type-moved">
              {{ choice: '改成选择题：补上选项，再点字母选出答案。', points: '改成按采分点判的题：原来的答案文字搬成了采分点，核对一下。',
                whole: '改成整段作答的题：原来的答案合成了一段参考答案。', blanks: `改成逐空填的题：题干里有 ${moved.rows.length} 个空（按下划线数），把每一空的答案填上。` }[moved.place]}
              {' '}存了才算数；改回原来的题型，答案也回到原来的样子。
            </p>
          ) : null}
        </div>

        <div className="field">
          <label htmlFor="stem">题干</label>
          <textarea id="stem" className="textarea" value={form.stem}
            onChange={(e) => changeStem(e.target.value)} />
        </div>

        {showOptions ? (
          <div className="field">
            <label>选项{where === 'choice' ? (many ? '（点字母选答案，能选几个）' : '（点字母选答案）') : ''}</label>
            <div className="stack">
              {form.options.map((opt, i) => {
                const L = letters[i];
                const on = where === 'choice' && picked.includes(L);
                return (
                  <div className="opt-row" key={i}>
                    {where === 'choice' ? (
                      <button type="button" className={`opt-letter${on ? ' on' : ''}${many ? ' many' : ''}`} aria-pressed={on} data-testid="bank-opt" data-letter={L}
                        title={on ? '是答案' : '点一下选成答案'} onClick={() => set('answer', many ? toggleLetter(form.answer, L) : L)}>{L}</button>
                    ) : <span className="small muted" style={{ width: 18 }}>{L}</span>}
                    <input className="input" value={opt} aria-label={`选项 ${L}`}
                      onChange={(e) => {
                        const next = [...form.options];
                        next[i] = e.target.value;
                        set('options', next);
                      }} />
                    <button type="button" className="btn ghost sm" aria-label={`删掉选项 ${L}`} data-testid="bank-opt-del"
                      onClick={() => set('options', form.options.filter((_, k) => k !== i))}>删</button>
                  </div>
                );
              })}
            </div>
            <button type="button" className="btn ghost sm" style={{ marginTop: 8 }} data-testid="bank-opt-add"
              onClick={() => set('options', [...form.options, `${letterOf('', form.options.length)}. `])}>加一个选项</button>
          </div>
        ) : null}

        {form.items.length ? (
          <div className="field">
            <label>逐空答案（判分读的是这里）</label>
            <p className="tiny faint" style={{ marginTop: 0, marginBottom: 8 }}>
              这道题有 {form.items.length} 个得分单元。上面的「参考答案」对它不起作用——
              判分逐空比对这一栏。同组的空（无序并列）按一组判，改哪个都算这一组的。
            </p>
            <div className="stack">
              {form.items.map((it, i) => (
                <div key={it.ord} className="card card-pad" style={{ padding: 10 }}>
                  <div className="row tiny muted" style={{ marginBottom: 6, gap: 6 }}>
                    <strong>第 {it.ord} 空</strong>
                    <span className="tag">{it.kind}</span>
                    {it.strategy ? <span className="tag">{it.strategy}</span> : null}
                    {it.groupKey ? <span className="tag">组 {it.groupKey}</span> : null}
                  </div>
                  {Array.isArray(it.params?.pool) && it.params.pool.length ? (
                    <p className="tiny faint" style={{ marginTop: 0, marginBottom: 6 }}>
                      候选池（答案来自这里，不必逐空填）：{it.params.pool.join('、')}
                      {it.params.requiredCount ? `　取 ${it.params.requiredCount} 个` : ''}
                    </p>
                  ) : null}
                  <input className="input" value={it.answer}
                    placeholder="标准答案"
                    onChange={(e) => {
                      const next = [...form.items];
                      next[i] = { ...next[i], answer: e.target.value };
                      set('items', next);
                    }} />
                  <input className="input" value={it.altAnswers} style={{ marginTop: 6 }}
                    placeholder="也接受的写法，用顿号隔开"
                    onChange={(e) => {
                      const next = [...form.items];
                      next[i] = { ...next[i], altAnswers: e.target.value };
                      set('items', next);
                    }} />
                </div>
              ))}
            </div>
          </div>
        ) : where === 'points' || form.points.length ? null : where === 'choice' ? (
          <div className="field">
            <label>参考答案</label>
            <div className="answer-big" data-testid="bank-answer">{form.answer || '（还没选）'}</div>
            {form.answer && !answerLetters(form.answer, form.options) ? (
              <p className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>「{form.answer}」不是上面选项里的字母，点字母重新选</p>
            ) : !many && picked.length > 1 ? (
              <p className="tiny" style={{ color: 'var(--danger)', marginTop: 4 }}>单选题只能有一个答案：把上面的题型改成多选，或者重新点一个</p>
            ) : null}
          </div>
        ) : (
          <div className="field">
            <label htmlFor="answer">参考答案</label>
            <textarea id="answer" className="textarea" style={{ minHeight: 60 }} value={form.answer}
              onChange={(e) => set('answer', e.target.value)} />
          </div>
        )}

        {where === 'points' || form.points.length ? (
          <PointsEditor points={form.points} legacyAnswer={moved ? null : question.answer}
            onChange={(next) => set('points', next)}
            onRemove={(i) => setForm((f) => ({
              ...f,
              points: f.points.filter((_, k) => k !== i),
              removedPoints: f.points[i].ord === null ? f.removedPoints : [...f.removedPoints, f.points[i].ord],
            }))} />
        ) : null}

        <div className="field">
          <label htmlFor="expl">解析</label>
          <textarea id="expl" className="textarea" value={form.answerExplanation}
            onChange={(e) => set('answerExplanation', e.target.value)} />
        </div>

        <div className="field">
          <label htmlFor="kp-input">考点标签{tagSubject ? `（${tagSubject.name}）` : ''}</label>
          <div className="row" style={{ marginBottom: 8 }}>
            {form.knowledgePoints.map((k) => (
              <span className="tag" key={k}>
                {k}
                <button type="button" aria-label={`移除 ${k}`}
                  onClick={() => set('knowledgePoints', form.knowledgePoints.filter((x) => x !== k))}>×</button>
              </span>
            ))}
            {form.knowledgePoints.length === 0 ? <span className="small faint">尚未标注</span> : null}
          </div>
          <KpPicker value={form.knowledgePoints} onChange={(v) => set('knowledgePoints', v)}
            library={tagLibrary} subject={tagSubject} />
          <p className="tiny faint" style={{ marginTop: 4 }}>
            点输入框列出{tagSubject ? tagSubject.name : '本学科'}的全部考点（按出现次数从高到低），
            点一下选上、再点一下取消；列表里没有的，输入名字点「添加」，保存后成为本学科的新考点。
          </p>
        </div>

        {/* 答案状态与题目状态是两个维度（§6.4.10）：
            前者说答案能不能拿来判分，后者说校对到哪一步。
            答案没确认的题，后端会拒绝把它发布——这里先把选项禁掉，
            免得点了保存才被 422 弹回来。 */}
        <div className="field">
          <label htmlFor="answerState">答案状态</label>
          <select id="answerState" className="input" value={form.answerState}
            onChange={(e) => set('answerState', e.target.value)}>
            <option value="缺答案">缺答案（还没有标准答案）</option>
            <option value="待核">待核（答案来自 AI，未经人工确认）</option>
            <option value="已确认">已确认（经人工确认，可发布可抽题）</option>
          </select>
          {question.answer_reviewed_by ? (
            <p className="tiny faint" style={{ marginTop: 4 }}>
              上次确认：{question.answer_reviewed_by} · {formatBeijing(question.answer_reviewed_at)}
            </p>
          ) : null}
        </div>

        <div className="field">
          <label htmlFor="answerSource">答案来源</label>
          <select id="answerSource" className="input" value={form.answerSource}
            onChange={(e) => set('answerSource', e.target.value)}>
            <option value="OFFICIAL">官方答案</option>
            <option value="MANUAL">人工录入</option>
            <option value="AI">AI 生成</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="status">题目状态</label>
          <select id="status" className="input" value={form.status}
            onChange={(e) => set('status', e.target.value)}>
            <option value="草稿">草稿</option>
            <option value="已发布" disabled={form.answerState !== '已确认' || Boolean(question.retired_at)}>
              已发布{question.retired_at ? '（已停用，先恢复）'
                : form.answerState !== '已确认' ? '（答案确认后才能选）' : ''}
            </option>
            <option value="存疑">存疑（不随整卷发布）</option>
          </select>
        </div>

        <label className="row" style={{ flexWrap: 'nowrap', minHeight: 44 }}>
          <input type="checkbox" checked={form.reviewed} style={{ width: 18, height: 18 }}
            onChange={(e) => set('reviewed', e.target.checked)} />
          <span className="small">标记为已校对</span>
        </label>

        <div className="field retire-box">
          <label>停用</label>
          {question.retired_at ? (
            <>
              <p className="small">
                这道题 {formatBeijing(question.retired_at)} 由 {question.retired_by || '—'} 停用：学员组卷和练习抽不到它，
                错题本里也不显示。
              </p>
              <button className="btn" onClick={restore} disabled={Boolean(busy)}>恢复这道题</button>
              <p className="tiny faint">恢复后是草稿，要把上面的题目状态改成「已发布」才对学员可见。</p>
            </>
          ) : (
            <>
              <p className="tiny faint">
                题的内容错了：在这里停用，再用新的内容组编号上传改好的文件（导入过的文件不能再改）。
                停用后学员组卷和练习都抽不到它，错题本里也不再显示；作答记录保留。可以恢复。
              </p>
              <button className="btn danger" onClick={retire} disabled={Boolean(busy)}>停用这道题</button>
            </>
          )}
        </div>

        {/* 一个按钮做完上面那几下（用户 2026-12-22 在截图上圈的：答案状态、题目状态、标记为已校对）。贴在屏幕底下，
            不用翻到表单最后；存不上的原因也写在按钮旁边——表单很长，写在最上面在手机上看不见 */}
        <p className="tiny faint" style={{ margin: '12px 0 0' }}>
          「确认校对无误」一下做完：答案状态改成已确认、题目状态改成已发布、标记已校对，存好{fromAnswers ? '回去接着核' : '进下一道没弄完的'}。
        </p>
        <div className="sticky-actions review-actions">
          {error ? <div className="review-error" data-testid="bank-error"><Alert>{error}</Alert></div> : null}
          <button className="btn review-done" data-testid="bank-done" onClick={() => save(true)} disabled={Boolean(busy) || Boolean(question.retired_at)}
            title={question.retired_at ? '这道题停用了，先恢复' : ''}>
            {busy === 'done' ? '正在存…' : fromAnswers ? '✓ 确认校对无误，接着核' : '✓ 确认校对无误，下一题'}</button>
          <button className="btn ghost" onClick={() => save(false)} disabled={Boolean(busy)}>{busy === 'save' ? '保存中…' : '保存'}</button>
          <button className="btn ghost review-cancel" onClick={onClose} disabled={Boolean(busy)}>取消</button>
        </div>
      </div>
    </div>
  );
}

// 考点选择（用户 2026-10-03：点一下考点栏，就列出这个学科的全部备选考点）。
//
// 以前用的是浏览器自带的输入提示（datalist）：候选在页面里，但不打字、不点那个小箭头就看不见，
// 用户以为"没有备选项"。当时的测试只断了"候选在页面代码里"，没断"人看得见"，所以一直是绿的。
//
// 备选按出现次数从高到低（和题库总览一致），先列"这一章用到的"，再列"本学科其他的"。
// 点一下选上、再点一下取消；面板开着不关，方便连选几个。输入文字是筛选，列表里没有的名字
// 点「添加」（或回车）——保存后成为本学科的新考点。点面板外面、按 Esc 或「收起」关掉。
function KpPicker({ value, onChange, library, subject }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const boxRef = useRef(null);
  const panelRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    // 手机上考点栏常在屏幕下沿，面板在它下面展开就落到屏幕外了——看不见等于没有备选
    panelRef.current?.scrollIntoView({ block: 'nearest' });
    const onDown = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const q = text.trim();
  const hit = (k) => !q || k.name.toLowerCase().includes(q.toLowerCase());
  const inExam = library.filter((k) => k.exam_count > 0 && hit(k));
  const others = library.filter((k) => !(k.exam_count > 0) && hit(k));
  const known = Boolean(q) && (library.some((k) => k.name === q) || value.includes(q));
  const subj = subject?.name || '本学科';

  const toggle = (name) => onChange(value.includes(name) ? value.filter((x) => x !== name) : [...value, name]);
  function addTyped() {
    if (!q) return;
    if (!value.includes(q)) onChange([...value, q]);
    setText('');
  }

  return (
    <div className="kp-picker" ref={boxRef} onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input id="kp-input" className="input" value={text} autoComplete="off"
          role="combobox" aria-expanded={open} aria-controls="kp-panel"
          placeholder={`点这里选${subj}的考点，或输入新考点`}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
          onChange={(e) => { setText(e.target.value); setOpen(true); }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTyped(); } }} />
        <button type="button" className="btn ghost" onClick={addTyped} disabled={!q}>添加</button>
      </div>
      {open ? (
        <div id="kp-panel" ref={panelRef} className="kp-panel" role="listbox" aria-multiselectable="true"
          aria-label={`${subj}的考点`}>
          {q && !known ? (
            <button type="button" className="kp-option kp-new" onClick={addTyped}>
              <span className="kp-check" aria-hidden="true">＋</span>
              <span className="kp-name">新建「{q}」</span>
            </button>
          ) : null}
          <KpGroup title="这一章用到的" items={inExam} value={value} onToggle={toggle} />
          <KpGroup title="本学科其他的" items={others} value={value} onToggle={toggle} />
          {!inExam.length && !others.length ? (
            <p className="small faint kp-empty">
              {library.length ? '没有匹配的考点，' : `${subj}还没有考点，`}输入名字点「添加」新建。
            </p>
          ) : null}
          <div className="kp-panel-foot">
            <button type="button" className="btn ghost" onClick={() => setOpen(false)}>收起</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function KpGroup({ title, items, value, onToggle }) {
  if (!items.length) return null;
  return (
    <div className="kp-group">
      <div className="kp-group-title tiny muted">{title}（{items.length}）</div>
      {items.map((k) => {
        const on = value.includes(k.name);
        return (
          <button type="button" key={k.tag_id} role="option" aria-selected={on}
            className={`kp-option${on ? ' on' : ''}`} onClick={() => onToggle(k.name)}>
            <span className="kp-check" aria-hidden="true">{on ? '✓' : ''}</span>
            <span className="kp-name">{k.name}</span>
            <span className="kp-count tiny">{k.question_count} 题</span>
          </button>
        );
      })}
    </div>
  );
}
