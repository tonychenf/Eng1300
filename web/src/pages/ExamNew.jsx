import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { get, post } from '../api.js';
import { Alert, Loading, PageHead } from '../components/ui.jsx';
import { ScoreMode, Stepper, Unusable, unitWord } from '../components/paper.jsx';
import { useSubject } from '../subject.jsx';
import { recall, remember } from '../lib/last-seen.js';
import { formatBeijing } from '../lib/time.js';
import { minutesText, pct } from '../lib/score.js';
import { allocate, countPicked, scopeGroups } from '../../../worker/src/lib/paper-share.js';

// 模拟考试（2026-12-24 改版，用户："感觉现在组卷功能比较死板……直接在题库里面选题，或者是按类型合并，
// 也可以按照卷子来选，也可以不按照卷子来选……不需要我填分值，用答对的百分比来计算就好了"）。
//
// 什么都不动就能开考：全部题目里按比例配 30 道，每题一样重，不限时。每种几道当场就写着，想改再改。
// 以前要先「生成试卷」再「开始作答」：题早已抽好、钟也早已走起来，中间那一页只是多点一下。

const DIFFICULTIES = [['随机', '不看历史'], ['简单', '偏向你做得好的考点'], ['正常', '难易均衡'], ['困难', '偏向你薄弱的考点']];
const SIZES = [10, 20, 30, 50, 100];

export default function ExamNew() {
  const { courses } = useSubject();
  const [courseCode, setCourseCode] = useState('');
  // 依赖里必须带 courses：切学科时组件不会重新挂载（在路由树里位置没变），
  // 依赖写空数组的话这段不会重跑，courseCode 会一直停在上一个学科的课程上。
  useEffect(() => {
    if (courses?.length) setCourseCode(courses[0].course_code);
  }, [courses]);

  if (!courses) return <Loading />;
  return (
    <>
      <PageHead title="模拟考试" desc="从题库里组一张卷来考，什么都不改也能直接开始" />
      {courses.length > 1 ? (
        <div className="field">
          <label htmlFor="course">课程</label>
          <select id="course" className="input" value={courseCode} onChange={(e) => setCourseCode(e.target.value)}>
            {courses.map((c) => <option key={c.course_code} value={c.course_code}>{c.course_name}</option>)}
          </select>
        </div>
      ) : null}
      {courseCode ? <ExamOptions key={courseCode} courseCode={courseCode} /> : <Alert kind="info">这个学科还没有课程。</Alert>}
    </>
  );
}

function ExamOptions({ courseCode }) {
  const { path } = useSubject();
  const navigate = useNavigate();
  const [opt, setOpt] = useState(null);
  const [tab, setTab] = useState(recall(`exam-tab.${courseCode}`) || 'free');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let off = false;
    get(`/exams/options?courseCode=${encodeURIComponent(courseCode)}`)
      .then((r) => { if (!off) setOpt(r); }).catch((e) => { if (!off) setError(e.message); });
    return () => { off = true; };
  }, [courseCode]);

  async function start(body) {
    setBusy(true); setError('');
    try {
      const r = await post('/exams/generate', { courseCode, ...body });
      navigate(path(`/exam/${r.attemptId}/take`), { state: { warnings: r.warnings } });
    } catch (e) { setError(e.message); setBusy(false); window.scrollTo(0, 0); }
  }

  if (!opt) return error ? <Alert>{error}</Alert> : <Loading />;
  const pickTab = (t) => { setTab(t); remember(`exam-tab.${courseCode}`, t); };
  const mode = opt.template && tab === 'template' ? 'template' : 'free';

  return (
    <>
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {opt.open ? (
        <div className="card card-pad paper-resume" data-testid="exam-resume">
          <div>
            <strong>{opt.open.title ? `「${opt.open.title}」` : '上次的卷'}还没交</strong>
            <div className="small muted">{formatBeijing(opt.open.startedAt)} 开始，做了 {opt.open.answered} / {opt.open.questions} 题</div>
          </div>
          <button className="btn" onClick={() => navigate(path(`/exam/${opt.open.attemptId}/take`))}>接着考</button>
        </div>
      ) : null}

      <Unusable data={opt.unusable} />

      {opt.papers.length ? (
        <section style={{ marginBottom: 20 }}>
          <h2 className="paper-h2">老师出的卷子</h2>
          <div className="paper-cards">
            {opt.papers.map((p) => (
              <div className="card card-pad paper-card" key={p.paperId} data-testid="paper-card">
                <div className="paper-card-main">
                  <strong>{p.title}</strong>
                  <span className="small muted">{p.questionCount} 题 · {minutesText(p.timeLimitMinutes)}</span>
                  {p.last ? (
                    <Link className="small" to={path(`/exam/${p.last.attemptId}/report`)}>
                      考过 {p.times} 次，上次{p.last.pendingAi ? '还有题待批改' : ` ${pct(p.last.rate)}`}
                    </Link>
                  ) : null}
                </div>
                {p.openAttemptId ? (
                  <button className="btn sm" onClick={() => navigate(path(`/exam/${p.openAttemptId}/take`))}>接着考</button>
                ) : (
                  <button className={`btn sm${p.last ? ' ghost' : ''}`} disabled={busy} onClick={() => start({ mode: 'PAPER', paperId: p.paperId })}>
                    {p.last ? '再考一次' : '开始考'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {opt.template ? (
        <div className="seg" role="tablist" aria-label="怎么组卷">
          {[['free', '自己组卷'], ['template', '按真题结构']].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={mode === k} data-testid={`exam-tab-${k}`}
              className={mode === k ? 'on' : ''} onClick={() => pickTab(k)}>{label}</button>
          ))}
        </div>
      ) : opt.papers.length ? <h2 className="paper-h2">自己组卷</h2> : null}

      {mode === 'template' ? <TemplatePaper template={opt.template} busy={busy} start={start} />
        : opt.groups.length ? <FreePaper key={courseCode} opt={opt} courseCode={courseCode} busy={busy} start={start} />
          : <Alert kind="info">这门课还没有能考的题：题要核过答案、发布了才能进卷子。</Alert>}
    </>
  );
}

function TemplatePaper({ template: t, busy, start }) {
  const [difficulty, setDifficulty] = useState('随机');
  const percent = t.scoreMode === 'PERCENT';
  return (
    <>
      <div className="card card-pad stack">
        <p className="small muted" style={{ margin: 0 }}>
          照真卷的部分和题量来考：{t.parts.reduce((n, p) => n + p.required, 0)} 题，
          {percent ? '按答对的百分比算' : `满分 ${t.totalScore} 分`}，{minutesText(t.timeLimitMinutes)}。
        </p>
        <ol className="paper-parts">
          {t.parts.map((p, i) => (
            <li key={i}><span>{p.label}</span><span className={p.ok ? 'muted' : 'danger-text'}>{p.required} 题{p.ok ? '' : '，题库里不够'}</span></li>
          ))}
        </ol>
        <Difficulty value={difficulty} onChange={setDifficulty} />
      </div>
      {!t.ready ? <div style={{ marginTop: 12 }}><Alert>{t.problem || '题库里现在凑不够这样一张卷，先用「自己组卷」。'}</Alert></div> : null}
      <div className="sticky-actions">
        <button className="btn" data-testid="exam-start" disabled={busy || !t.ready} onClick={() => start({ mode: 'TEMPLATE', difficulty })}>
          {busy ? '组卷中…' : '开始考试'}
        </button>
      </div>
      <Clock minutes={t.timeLimitMinutes} />
    </>
  );
}

function Difficulty({ value, onChange }) {
  return (
    <div className="field" style={{ marginBottom: 0 }}>
      <label htmlFor="difficulty">难度</label>
      <select id="difficulty" className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        {DIFFICULTIES.map(([k, desc]) => <option key={k} value={k}>{k}：{desc}</option>)}
      </select>
    </div>
  );
}

const Clock = ({ minutes }) => (Number(minutes) > 0
  ? <p className="tiny muted" style={{ textAlign: 'center' }}>点了就开始计时，关掉页面也不停；时间到自动交卷。</p> : null);

function FreePaper({ opt, courseCode, busy, start }) {
  const { groups: all, exams, limits } = opt;
  const saved = useMemo(() => recall(`exam-free.${courseCode}`) || {}, [courseCode]);
  const [examIds, setExamIds] = useState(() => (saved.examIds || []).filter((id) => exams.some((e) => e.examId === id)));
  const [scoped, setScoped] = useState(examIds.length > 0);
  const groups = useMemo(() => scopeGroups(all, scoped ? (examIds.length ? examIds : ['']) : null), [all, scoped, examIds]);
  // total：按比例配的总题数；人自己改过每种几道之后是 null，以 counts 为准
  const [total, setTotal] = useState(saved.counts ? null : saved.total || limits.defaultTotal);
  const [counts, setCounts] = useState(() => new Map(saved.counts || []));
  const [minutes, setMinutes] = useState(saved.minutes || '');
  const [byScore, setByScore] = useState(Boolean(saved.byScore));
  const [scores, setScores] = useState(saved.scores || {});
  const [difficulty, setDifficulty] = useState(saved.difficulty || '随机');

  // 范围变了：按比例配的重新配；自己定的保留，超过这个范围里有的压下来
  const auto = useMemo(() => (total === null ? null : new Map(allocate(groups, total, { limits }).map((x) => [x.key, x.count]))), [groups, total, limits]);
  const picked = useMemo(() => auto
    || new Map(groups.map((g) => [g.key, Math.min(g.units, counts.get(g.key) || 0)]).filter(([, n]) => n > 0)), [auto, groups, counts]);
  const sum = countPicked(groups, picked);
  const available = groups.reduce((n, g) => n + g.questions, 0);
  const most = Math.min(available, limits.questions);

  const setCount = (g, n) => {
    const next = new Map(picked);
    const v = Math.max(0, Math.min(g.units, Number.isFinite(n) ? Math.floor(n) : 0));
    if (v) next.set(g.key, v); else next.delete(g.key);
    setCounts(next); setTotal(null);
  };
  const toggleExam = (id) => setExamIds((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));

  const noScore = byScore ? groups.filter((g) => picked.get(g.key) && !(Number(scores[g.key]) > 0)) : [];
  const badMinutes = minutes !== '' && !(Number.isInteger(Number(minutes)) && Number(minutes) >= 1 && Number(minutes) <= limits.minutes);
  const problem = scoped && !examIds.length ? '先勾几份资料'
    : !sum.total ? '至少选一种题'
      : sum.total > limits.questions ? `一张卷最多 ${limits.questions} 题，现在是 ${sum.total} 题`
        : sum.ai > limits.aiQuestions ? `要 AI 批改的题一张卷最多 ${limits.aiQuestions} 道，现在是 ${sum.ai} 道`
          : badMinutes ? `时长要是 1–${limits.minutes} 的整数分钟，不填就是不限时`
            : noScore.length ? `「${noScore[0].name}」还没填每题几分` : '';

  function go() {
    remember(`exam-free.${courseCode}`, { examIds: scoped ? examIds : [], total: total || undefined,
      counts: total === null ? [...picked] : undefined, minutes, byScore, scores, difficulty });
    start({
      mode: 'FREE', difficulty, timeLimitMinutes: Number(minutes) || 0,
      examIds: scoped ? examIds : null,
      types: [...picked].map(([key, count]) => ({ key, count })),
      loose: total !== null,
      ...(byScore ? { scores: Object.fromEntries([...picked.keys()].map((k) => [k, Number(scores[k])])) } : {}),
    });
  }

  return (
    <>
      <div className="card card-pad stack paper-form">
        <div>
          <h3>从哪些题里选</h3>
          <div className="chips">
            <button type="button" className={`pick-chip${scoped ? '' : ' on'}`} aria-pressed={!scoped} onClick={() => setScoped(false)}>
              全部题目（{all.reduce((n, g) => n + g.questions, 0)} 道）
            </button>
            <button type="button" className={`pick-chip${scoped ? ' on' : ''}`} aria-pressed={scoped} data-testid="scope-some" onClick={() => setScoped(true)}>
              只从几份卷子或资料里选
            </button>
          </div>
          {scoped ? (
            <div className="paper-exams" data-testid="scope-exams">
              {exams.map((e) => (
                <label key={e.examId} className={`words-unit${examIds.includes(e.examId) ? ' on' : ''}`}>
                  <input type="checkbox" checked={examIds.includes(e.examId)} onChange={() => toggleExam(e.examId)} />
                  <span className="words-unit-main"><span className="words-unit-name">{e.label}</span></span>
                  <span className="words-unit-count small muted">{e.questions} 道</span>
                </label>
              ))}
            </div>
          ) : null}
        </div>

        {scoped && !examIds.length ? null : (
          <div>
            <h3>考多少题</h3>
            <div className="chips">
              {SIZES.filter((n) => n < most).map((n) => (
                <button type="button" key={n} className={`pick-chip${total === n ? ' on' : ''}`} aria-pressed={total === n} onClick={() => setTotal(n)}>{n} 题</button>
              ))}
              <button type="button" className={`pick-chip${total !== null && total >= most ? ' on' : ''}`} aria-pressed={total !== null && total >= most}
                data-testid="size-most" onClick={() => setTotal(limits.questions)}>
                {most === available ? `全部 ${most} 题` : `最多 ${most} 题`}
              </button>
            </div>
            <ul className="type-rows" data-testid="type-rows">
              {groups.map((g) => {
                const n = picked.get(g.key) || 0;
                return (
                  <li key={g.key} className={n ? '' : 'off'} data-key={g.key}>
                    <span className="type-name">
                      {g.name}
                      <span className="tiny muted">有 {g.units} {unitWord(g)}{g.passage ? `（${g.questions} 题）` : ''}{g.needsAi ? '，AI 批改' : ''}</span>
                    </span>
                    {byScore && n ? (
                      <label className="type-score">
                        <input className={`input${Number(scores[g.key]) > 0 ? '' : ' need'}`} inputMode="decimal" value={scores[g.key] ?? ''}
                          aria-label={`${g.name}每题几分`} onChange={(e) => setScores((s) => ({ ...s, [g.key]: e.target.value }))} />
                        <span className="tiny muted">分/题</span>
                      </label>
                    ) : null}
                    <Stepper value={n} max={g.units} label={`${g.name}几${unitWord(g)}`} onChange={(v) => setCount(g, v)} />
                  </li>
                );
              })}
            </ul>
            <p className="tiny muted" style={{ margin: '8px 0 0' }}>
              每次随机抽，尽量避开你最近考过的。{groups.some((g) => g.passage) ? '带文章的整篇一起考。' : ''}
              {total === null ? <button type="button" className="link-btn" onClick={() => setTotal(limits.defaultTotal)}>恢复按比例配</button> : null}
            </p>
          </div>
        )}

        <details className="paper-more" open={Boolean(minutes || byScore || difficulty !== '随机')}>
          <summary>时长、分值、难度（都可以不填）</summary>
          <div className="stack" style={{ marginTop: 10 }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="minutes">时长（分钟）</label>
              <input id="minutes" className="input" inputMode="numeric" placeholder="不填就是不限时" value={minutes} onChange={(e) => setMinutes(e.target.value.trim())} />
            </div>
            <ScoreMode byScore={byScore} onChange={setByScore} />
            <Difficulty value={difficulty} onChange={setDifficulty} />
          </div>
        </details>
      </div>

      <div className="sticky-actions">
        <button className="btn" data-testid="exam-start" disabled={busy || Boolean(problem)} onClick={go}>
          {busy ? '组卷中…' : problem || `开始考试（${sum.total} 题）`}
        </button>
      </div>
      <Clock minutes={minutes} />
    </>
  );
}
