import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, get, post, put } from '../../api.js';
import { Alert, Empty, Loading, PageHead } from '../../components/ui.jsx';
import { ScoreMode, Unusable } from '../../components/paper.jsx';
import { RichText } from '../../components/rich-text.jsx';
import { forget, recall, remember } from '../../lib/last-seen.js';
import { minutesText } from '../../lib/score.js';

// 后台「组卷」（2026-12-24，用户："我希望的是组卷的时候直接在题库里面选题……总之我想用所有上传过的题"）。
// 从整个题库里搜、勾，或者随机补几道，存成一张卷；发布之后学员能反复考。
// 分值、时长都可以不填：不填就是按答对的百分比算、不限时。

const idOf = (u) => `${u.kind}:${u.id}`;
const StatusTag = ({ status }) => <span className={`badge ${status === '已发布' ? 'ok' : 'gray'}`}>{status}</span>;

export function Papers() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => get('/admin/papers').then((r) => setRows(r.papers)).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);

  async function act(p, what) {
    if (what === 'delete' && !confirm(`删掉「${p.title}」？题还在题库里，学员考过的成绩也还在，只是不能再考这张卷。`)) return;
    setBusy(p.paperId); setError(''); setMsg('');
    try {
      if (what === 'delete') await api(`/admin/papers/${p.paperId}`, { method: 'DELETE' });
      else await put(`/admin/papers/${p.paperId}`, { version: p.version, status: what });
      setMsg(what === 'delete' ? `「${p.title}」删掉了` : what === '已发布' ? `「${p.title}」发布了，学员在「模拟考试」里就能考` : `「${p.title}」撤回了，学员看不到了`);
    } catch (e) { setError(e.message); }
    await load(); setBusy('');
  }

  if (!rows) return error ? <Alert>{error}</Alert> : <Loading />;
  return (
    <>
      <PageHead title="组卷" desc="从整个题库里挑题出一张卷，发布后学员能反复考" actions={<Link className="btn sm" to="/admin/papers/new">出一张卷</Link>} />
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {msg ? <div style={{ marginBottom: 12 }}><Alert kind="success">{msg}</Alert></div> : null}
      {!rows.length ? <Empty>还没有出过卷子。不出也行：学员在「模拟考试」里能自己组卷。</Empty> : (
        <div className="stack">
          {rows.map((p) => (
            <div className="card card-pad paper-row" key={p.paperId} data-testid="paper-row">
              <div className="paper-card-main">
                <span className="row" style={{ gap: 8 }}><strong>{p.title}</strong><StatusTag status={p.status} /></span>
                <span className="small muted">
                  {p.courseName} · {p.questionCount} 题 · {minutesText(p.timeLimitMinutes)} · {p.scoreMode === 'SCORE' ? '按分值' : '按答对的百分比'}
                  {p.taken ? ` · 考过 ${p.taken} 次` : ''}
                </span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <Link className="btn ghost sm" to={`/admin/papers/${p.paperId}`}>编辑</Link>
                {p.status === '已发布'
                  ? <button className="btn ghost sm" disabled={busy === p.paperId} onClick={() => act(p, '草稿')}>撤回</button>
                  : <button className="btn sm" disabled={busy === p.paperId} onClick={() => act(p, '已发布')}>发布</button>}
                <button className="btn danger sm" disabled={busy === p.paperId} onClick={() => act(p, 'delete')}>删除</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function PaperEdit() {
  const { paperId } = useParams();
  const [params] = useSearchParams();
  const [courses, setCourses] = useState(null);
  const [courseCode, setCourseCode] = useState('');
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setDetail(null); setError('');
    if (paperId) {
      get(`/admin/papers/${paperId}`).then((d) => { setDetail(d); setCourseCode(d.paper.courseCode); }).catch((e) => setError(e.message));
    } else {
      get('/courses').then((r) => {
        setCourses(r.courses);
        const last = params.get('course') || recall('paper-course');
        setCourseCode(r.courses.some((c) => c.course_code === last) ? last : r.courses[0]?.course_code || '');
      }).catch((e) => setError(e.message));
    }
  }, [paperId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <><Alert>{error}</Alert><p><Link to="/admin/papers">← 回到卷子列表</Link></p></>;
  if (paperId ? !detail : !courses) return <Loading />;
  return (
    <>
      <PageHead title={paperId ? '改卷子' : '出一张卷'} desc="从题库里挑题，或者随机补几道；分值和时长不填也行"
        actions={<Link className="btn ghost sm" to="/admin/papers">卷子列表</Link>} />
      {!paperId && courses.length > 1 ? (
        <div className="field">
          <label htmlFor="paper-course">课程</label>
          <select id="paper-course" className="input" value={courseCode} onChange={(e) => { setCourseCode(e.target.value); remember('paper-course', e.target.value); }}>
            {courses.map((c) => <option key={c.course_code} value={c.course_code}>{c.course_name}</option>)}
          </select>
        </div>
      ) : null}
      {courseCode ? <Editor key={`${paperId || 'new'}.${courseCode}`} courseCode={courseCode} detail={detail} /> : <Alert kind="info">还没有课程，先到「学科管理」开一门课。</Alert>}
    </>
  );
}

const blank = { title: '', units: [], minutes: '', byScore: false, scores: {} };
const fromDetail = (d) => (d ? {
  title: d.paper.title, units: d.units, minutes: d.paper.timeLimitMinutes ? String(d.paper.timeLimitMinutes) : '',
  byScore: d.paper.scoreMode === 'SCORE', scores: d.paper.scores || {},
} : blank);

function Editor({ courseCode, detail }) {
  const navigate = useNavigate();
  const [paper, setPaper] = useState(detail?.paper || null);
  const draftKey = `paper-edit.${paper?.paperId || `new.${courseCode}`}`;
  // 没存就走开了（误点了返回、手机切走被清掉）：改到一半的留在这台设备上，回来接着改。版本对不上的（别处改过了）不用
  const [draft] = useState(() => { const d = recall(draftKey); return d && d.version === (detail?.paper.version ?? null) ? d : null; });
  const [form, setForm] = useState(draft?.form || fromDetail(detail));
  const [dirty, setDirty] = useState(Boolean(draft));
  const [opt, setOpt] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState(draft ? '接着上次没存的改。' : detail?.gone ? `有 ${detail.gone} 道题（篇）现在用不了（停用了、撤回了，或者答案退回待核），存一下就从卷子里去掉了。` : '');
  const [busy, setBusy] = useState('');
  const [pane, setPane] = useState(detail ? 'paper' : 'pool');   // 手机上两栏变两页

  useEffect(() => {
    get(`/admin/papers/options?courseCode=${encodeURIComponent(courseCode)}`).then(setOpt).catch((e) => setError(e.message));
  }, [courseCode]);

  const change = (patch) => setForm((f) => {
    const next = { ...f, ...(typeof patch === 'function' ? patch(f) : patch) };
    remember(draftKey, { version: paper?.version ?? null, form: next });
    return next;
  });
  const edit = (patch) => { setDirty(true); change(patch); };
  const has = useMemo(() => new Set(form.units.map(idOf)), [form.units]);
  const add = (units) => edit((f) => { const got = new Set(f.units.map(idOf)); return { units: [...f.units, ...units.filter((u) => !got.has(idOf(u)))] }; });
  const remove = (u) => edit((f) => ({ units: f.units.filter((x) => idOf(x) !== idOf(u)) }));

  // 右边按卷面的样子分部分排（同一类合在一起），和学员看到的一样
  const order = opt?.groups.map((g) => g.key) || [];
  const parts = useMemo(() => {
    const by = new Map();
    for (const u of form.units) by.set(u.key, [...(by.get(u.key) || []), u]);
    return [...by.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  }, [form.units, opt]); // eslint-disable-line react-hooks/exhaustive-deps
  const total = form.units.reduce((n, u) => n + u.count, 0);
  const ai = form.units.filter((u) => u.needsAi).reduce((n, u) => n + u.count, 0);
  const points = form.byScore ? parts.reduce((n, [k, us]) => n + (Number(form.scores[k]) || 0) * us.reduce((m, u) => m + u.count, 0), 0) : null;
  const lim = opt?.limits;
  const problem = !total ? '还没有选题'
    : lim && total > lim.questions ? `一张卷最多 ${lim.questions} 题，现在是 ${total} 题`
      : lim && ai > lim.aiQuestions ? `要 AI 批改的题一张卷最多 ${lim.aiQuestions} 道，现在是 ${ai} 道`
        : !form.title.trim() ? '给卷子起个名字'
          : form.byScore && parts.some(([k]) => !(Number(form.scores[k]) > 0)) ? '还有题型没填每题几分' : '';

  async function save(status) {
    setBusy(status); setError(''); setMsg('');
    try {
      const body = {
        courseCode, title: form.title, status, version: paper?.version, timeLimitMinutes: form.minutes || 0,
        scores: form.byScore ? Object.fromEntries(parts.map(([k]) => [k, Number(form.scores[k])])) : null,
        units: form.units.map(({ kind, id }) => ({ kind, id })),
      };
      const d = paper ? await put(`/admin/papers/${paper.paperId}`, body) : await post('/admin/papers', body);
      forget(draftKey);
      setDirty(false);
      const left = d.dropped ? `有 ${d.dropped} 道题（篇）现在用不了，已经从卷子里去掉。` : '';
      if (status === '已发布' && paper?.status !== '已发布') { navigate('/admin/papers'); return; }
      if (!paper) { navigate(`/admin/papers/${d.paper.paperId}`, { replace: true }); return; }
      setPaper(d.paper); setForm(fromDetail(d));
      setMsg(`${status === '已发布' ? '改好了，学员下次考就是新的' : '存好了，还没发布，学员看不到'}。${left}`);
    } catch (e) {
      setError(e.code === 'paper_changed' ? '这张卷子刚在别处改过。先刷新页面看看新的，再改。' : e.message);
    }
    setBusy(''); window.scrollTo(0, 0);
  }

  if (!opt) return error ? <Alert>{error}</Alert> : <Loading />;
  const live = paper?.status === '已发布';
  return (
    <>
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {msg ? (
        <div style={{ marginBottom: 12 }}>
          <Alert kind="info">
            {msg}
            {draft && dirty ? <button type="button" className="link-btn" onClick={() => { forget(draftKey); setForm(fromDetail(detail)); setDirty(false); setMsg(''); }}>不要了，重来</button> : null}
          </Alert>
        </div>
      ) : null}
      <Unusable data={opt.unusable} />

      <div className="seg paper-panes" role="tablist" aria-label="挑题还是看卷子">
        <button type="button" role="tab" aria-selected={pane === 'pool'} className={pane === 'pool' ? 'on' : ''} onClick={() => setPane('pool')}>从题库里挑</button>
        <button type="button" role="tab" aria-selected={pane === 'paper'} className={pane === 'paper' ? 'on' : ''} data-testid="pane-paper" onClick={() => setPane('paper')}>
          这张卷（{total} 题）
        </button>
      </div>

      <div className="paper-split">
        <section className={`card card-pad${pane === 'pool' ? '' : ' pane-off'}`} data-testid="paper-pool">
          <Pool courseCode={courseCode} opt={opt} units={form.units} has={has} add={add} remove={remove} onError={setError} />
        </section>

        <section className={`card card-pad stack paper-side${pane === 'paper' ? '' : ' pane-off'}`} data-testid="paper-picked">
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="paper-title">卷子名字</label>
            <input id="paper-title" className="input" maxLength={40} placeholder="比如：第一次周测" value={form.title} onChange={(e) => edit({ title: e.target.value })} />
          </div>
          <div className="small">
            <strong>{total} 题</strong>
            {points ? <span className="muted"> · 共 {Math.round(points * 100) / 100} 分</span> : null}
            {ai ? <span className="muted"> · {ai} 道要 AI 批改</span> : null}
          </div>
          {!parts.length ? <p className="small muted" style={{ margin: 0 }}>还没有选题。在题库里点「选」，或者随机补几道。</p> : parts.map(([key, us]) => (
            <details key={key} className="picked-part" open={parts.length < 4 || us.length < 6}>
              <summary>
                <span className="word-list-name"><strong>{us[0].name}</strong> <span className="small muted">{us.length} {us[0].passage ? '篇' : '道'}</span></span>
                {form.byScore ? (
                  <span className="type-score" onClick={(e) => e.preventDefault()}>
                    <input className={`input${Number(form.scores[key]) > 0 ? '' : ' need'}`} inputMode="decimal" aria-label={`${us[0].name}每题几分`} value={form.scores[key] ?? ''}
                      onClick={(e) => e.currentTarget.focus()} onChange={(e) => { const v = e.target.value; edit((f) => ({ scores: { ...f.scores, [key]: v } })); }} />
                    <span className="tiny muted">分/题</span>
                  </span>
                ) : null}
              </summary>
              <ul className="unit-list">
                {us.map((u) => <UnitRow key={idOf(u)} u={u} action="去掉" onAction={() => remove(u)} />)}
              </ul>
            </details>
          ))}
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="paper-minutes">时长（分钟）</label>
            <input id="paper-minutes" className="input" inputMode="numeric" placeholder="不填就是不限时" value={form.minutes} onChange={(e) => edit({ minutes: e.target.value.trim() })} />
          </div>
          <ScoreMode byScore={form.byScore} onChange={(v) => edit({ byScore: v })} />
        </section>
      </div>

      <div className="sticky-actions">
        {live ? <button className="btn ghost" disabled={Boolean(busy) || Boolean(problem)} onClick={() => save('草稿')}>撤回成草稿</button>
          : <button className="btn ghost" disabled={Boolean(busy) || Boolean(problem)} data-testid="paper-draft" onClick={() => save('草稿')}>{busy === '草稿' ? '保存中…' : '先存着'}</button>}
        <button className="btn" disabled={Boolean(busy) || Boolean(problem) || (live && !dirty)} data-testid="paper-publish" onClick={() => save('已发布')}>
          {busy === '已发布' ? '保存中…' : problem || (live ? (dirty ? '保存修改' : '已发布') : `发布给学员（${total} 题）`)}
        </button>
      </div>
    </>
  );
}

const brief = (s) => String(s || '').replace(/!\[[^\]]*\]/g, '［图］').replace(/_{3,}/g, '____');

function UnitRow({ u, on, action, onAction }) {
  return (
    <li className={`unit-row${on ? ' on' : ''}`} data-testid="unit-row">
      <div className="unit-main">
        <div className="unit-text">{u.title ? <strong>{u.title} </strong> : null}<RichText text={brief(u.text)} /></div>
        {u.options ? <div className="unit-options small muted">{u.options.map(brief).join('　')}</div> : null}
        <div className="tiny muted">{u.name}{u.passage && u.count > 1 ? `（${u.count} 题）` : ''} · {u.label}</div>
      </div>
      <button type="button" className={`btn sm${on || action === '去掉' ? ' ghost' : ''}`} onClick={onAction}>{on ? '取消' : action}</button>
    </li>
  );
}

function Pool({ courseCode, opt, units, has, add, remove, onError }) {
  const [examId, setExamId] = useState('');
  const [key, setKey] = useState('');
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [next, setNext] = useState(null);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState('10');
  const [drawn, setDrawn] = useState('');
  const seq = useRef(0);

  const load = useCallback(async (offset) => {
    const mine = ++seq.current;
    setBusy(true);
    try {
      const p = new URLSearchParams({ courseCode, key, q: q.trim(), examIds: examId, offset: String(offset) });
      const r = await get(`/admin/papers/pool?${p}`);
      if (mine !== seq.current) return;   // 又改了条件：这一次的结果不要了
      setList((l) => (offset ? [...(l || []), ...r.units] : r.units));
      setNext(r.next);
    } catch (e) { if (mine === seq.current) onError(e.message); }
    if (mine === seq.current) setBusy(false);
  }, [courseCode, key, q, examId, onError]);
  // 选条件马上查，打字停 400 毫秒再查
  useEffect(() => { const t = setTimeout(() => load(0), q ? 400 : 0); return () => clearTimeout(t); }, [load, q]);

  const group = opt.groups.find((g) => g.key === key);
  async function draw() {
    setBusy(true); setDrawn('');
    try {
      const n = Number(count);
      const r = await post('/admin/papers/draw', {
        courseCode, examIds: examId ? [examId] : null, ...(key ? { types: [{ key, count: Math.min(n, scopedUnits(group, examId)) }] } : { total: n }),
        exclude: units.map(({ kind, id }) => ({ kind, id })),
      });
      add(r.units);
      const got = r.units.reduce((m, u) => m + u.count, 0);
      setDrawn(!r.units.length ? '这个范围里能用的题都已经在卷子里了' : `补了 ${group?.passage ? `${r.units.length} 篇、` : ''}${got} 道题`);
    } catch (e) { onError(e.message); }
    setBusy(false);
  }

  if (!opt.groups.length) return <p className="small muted" style={{ margin: 0 }}>这门课还没有能用的题：题要核过答案、发布了才能进卷子。</p>;
  return (
    <div className="stack">
      <div className="pool-filters">
        <select className="input" aria-label="哪份资料" value={examId} onChange={(e) => setExamId(e.target.value)} data-testid="pool-exam">
          <option value="">全部卷子和资料</option>
          {opt.exams.map((e) => <option key={e.examId} value={e.examId}>{e.label}（{e.questions} 道）</option>)}
        </select>
        <select className="input" aria-label="哪种题型" value={key} onChange={(e) => setKey(e.target.value)} data-testid="pool-type">
          <option value="">全部题型</option>
          {opt.groups.map((g) => <option key={g.key} value={g.key}>{g.name}（{g.units} {g.passage ? '篇' : '道'}）</option>)}
        </select>
        <input className="input" type="search" placeholder="搜题干、选项、答案、原文里的字" value={q} onChange={(e) => setQ(e.target.value)} data-testid="pool-search" />
      </div>
      <div className="row pool-draw">
        <span className="small">从{examId || key ? '上面选的范围' : '全部题'}里随机补</span>
        <input className="input" inputMode="numeric" aria-label="随机补几道" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ''))} />
        <span className="small">{group?.passage ? '篇' : '道'}</span>
        <button type="button" className="btn ghost sm" disabled={busy || !(Number(count) > 0) || Number(count) > opt.limits.questions} data-testid="pool-draw" onClick={draw}>随机补</button>
        {drawn ? <span className="small muted" data-testid="pool-drawn">{drawn}</span> : null}
      </div>
      {!list ? <Loading /> : !list.length ? <p className="small muted" style={{ margin: 0 }}>没有找到这样的题。</p> : (
        <ul className="unit-list" aria-busy={busy}>
          {list.map((u) => {
            const on = has.has(idOf(u));
            return <UnitRow key={idOf(u)} u={u} on={on} action="选" onAction={() => (on ? remove(u) : add([u]))} />;
          })}
        </ul>
      )}
      {next !== null && list?.length ? <button type="button" className="btn ghost" disabled={busy} data-testid="pool-more" onClick={() => load(next)}>{busy ? '加载中…' : '再看 20 份'}</button> : null}
    </div>
  );
}

const scopedUnits = (g, examId) => (examId ? g.byExam[examId]?.units || 0 : g.units);
