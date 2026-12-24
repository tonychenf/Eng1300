import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { getToken, get, patch, post } from '../../api.js';
import { Alert, Loading, PageHead } from '../../components/ui.jsx';
import { prepareUpload } from '../../lib/photo-qc.js';
import { recall, remember } from '../../lib/last-seen.js';
import { ChoicePick, useChoicePick } from '../../components/ChoicePick.jsx';
import { PointsEditor, pointsPatch } from '../../components/PointsEditor.jsx';

// 核答案模式（改进阶段 2 第三期 D，PRD 7.2）：/admin/bank/:examId/answers
//   有疑点的一题一屏（题面有问题 → 和书上手写 / 原书答案页不一致 → AI 拿不准 → 还没答案）；
//   没有疑点的不用一道道看，最后「其余 N 道全部确认并发布」一下做完；能传原书答案页比对、能下载核对单。
// 逐题核对（2026-12-21，用户："最好是一键校对。然后在校对完了这个题之后，立即进入下一个题"）：
//   「✓ 对，下一题」一下确认并到下一道；单选题点选项字母 = 答案就是它（确认并到下一道）；删掉这道 = 停用；
//   多选题点选项是选上 / 取消，选好了按大按钮（2026-12-22）；单选 / 多选认错了当场换，别的题型去校对页改（带着这道题过去，
//   改完回到这里接着核）；离开再进来，从上次那道接着（lib/last-seen.js）。
//   每一下都能撤销（答案、答案状态改回去；停用的恢复）；「上一题」回看刚处理的；电脑上 Enter / 选项字母 / ← 也行。
//   拿不准的先「跳过」（2026-12-22，用户："核答案是可以跳过的，被跳过的后面再来核就行"）：不改库，只记在这台设备上；别的看完了
//   再问要不要接着核跳过的，不核也能先把别的确认、发布，跳过的不会发布，下次进来接着核。
//   从导入页过来（?from=import）是第 2 步，导入页出答案的结果带过来显示。
// 「对」「改」走校对页那个保存接口（带标准答案自检、确认留痕），不另写一套。
// 三个入口都进这里（2026-12-22，用户："按上面两条改"）：导入资料入库之后、上传题库之后 / 开课引导的「去核答案」、
// 章节列表里还有答案没确认的章节。按采分点判的题（名词解释、简答、论述）逐点列出来，「改」就地增删改采分点；
// 改题面、考点、勾掉存疑记录还在校对页。这一章核完了，接着给下一章的入口。

const REASON_BADGE = { type: 'danger', stem: 'danger', book: 'danger', hand: 'warn', unsure: 'warn', missing: 'gray' };
const inputItems = (q) => (q.items || []).filter((it) => it.kind === 'BLANK' || it.kind === 'OPTION');

// 核完一章点「下一章」还是这个页面：按章重建，上一章的撤销、回看记录不带过去
export default function AnswerReview() {
  const { examId } = useParams();
  return <Review key={examId} examId={examId} />;
}

function Review({ examId }) {
  const location = useLocation();
  const [sp] = useSearchParams();
  const fromImport = sp.get('from') === 'import';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState(() => location.state?.msg || '');
  const [busy, setBusy] = useState('');
  const [curId, setCurId] = useState(null);
  // 处理完一道之后按这个顺序找下一道（等刷新完的队列）。刚进来时是上次离开时记的：那一道，和它后面的
  const [nav, setNav] = useState(() => recall(`answers.${examId}`) || []);
  const [trail, setTrail] = useState([]);       // 处理过的：{ q（处理之前的样子）, did（做了什么）, run（撤销） }
  const [viewing, setViewing] = useState(null); // 「上一题」回看的那一条（trail 里的）
  const [undo, setUndo] = useState(null);
  const [skipped, setSkipped] = useState(() => recall(`skipped.${examId}`) || []); // 先跳过、后面再核的（题目编号）
  const [editing, setEditing] = useState(false);
  const top = useRef(null);

  const load = () => get(`/admin/bank/exams/${examId}/answer-queue`).then((d) => { setData(d); return d; }).catch((e) => setError(e.message));
  useEffect(() => { load(); remember('chapters', examId); }, [examId]);

  // 做成了再刷新；出错时说清是哪一步、回 null
  async function act(label, fn) {
    setError(''); setBusy(label);
    let r;
    try { r = await fn(); } catch (e) { setError(`${label}没成功：${e.message}`); setBusy(''); return null; }
    try { await load(); } finally { setBusy(''); }
    return r || true;
  }

  // 有疑点的分两份：flagged 是现在要看的，later 是先跳过、后面再核的
  const all = data?.flagged || [];
  const later = all.filter((q) => skipped.includes(q.questionId));
  const flagged = all.filter((q) => !skipped.includes(q.questionId));
  useEffect(() => { if (data) remember(`skipped.${examId}`, later.map((q) => q.questionId)); }, [data, skipped]);
  useEffect(() => {
    if (!nav || !data) return;
    const ids = new Set(flagged.map((q) => q.questionId));
    setCurId(nav.find((id) => ids.has(id)) ?? flagged[0]?.questionId ?? null);
    setNav(null);
  }, [data, nav]);
  const cur = viewing ? null : (flagged.find((q) => q.questionId === curId) || flagged[0] || null);
  useEffect(() => {
    setEditing(false);
    const r = top.current?.getBoundingClientRect();
    if (r && r.top < 0) top.current.scrollIntoView({ block: 'start' });
  }, [cur?.questionId, viewing]);

  // 处理完 q 之后按什么顺序找下一道：它后面的，再绕回开头（处理之前算好——处理完它就不在队列里了）
  const after = (q) => {
    const i = flagged.findIndex((x) => x.questionId === q.questionId);
    return [...flagged.slice(i + 1), ...flagged.slice(0, Math.max(0, i))].map((x) => x.questionId);
  };
  useEffect(() => { if (cur && !nav) remember(`answers.${examId}`, [cur.questionId, ...after(cur)]); }, [cur?.questionId, data, nav]);
  const qPath = (q) => `/admin/bank/questions/${q.questionId}`;
  // 撤销：答案、答案状态都改回处理之前（没有选项的多空题逐空改回；采分点逐点改回、增删的反过来做）
  const revert = (q, saved = {}) => () => act('撤销', () => patch(qPath(q), {
    answerState: q.answerState,
    ...(saved.questionType ? { questionType: q.questionType } : {}),
    ...(q.points ? undoPoints(q, saved)
      : !q.options && inputItems(q).length
        ? { items: inputItems(q).map((it) => ({ ord: it.ord, answer: it.answer })) }
        : { answer: q.answer }),
  }));
  function handled(q, did, run, isSkip = false) {
    const entry = { q, did, run, isSkip };
    setTrail((t) => [...t.filter((x) => x.q.questionId !== q.questionId), entry]);
    setUndo(entry);
    setViewing(null);
  }
  async function ok(q) {
    const next = after(q);
    if (!(await act('确认', () => patch(qPath(q), { answerState: '已确认' })))) return;
    handled(q, `第 ${q.ord} 题已确认（${q.points ? `${q.points.length} 个采分点` : q.answer}）`, revert(q));
    setNav(next);
  }
  // 选项字母就是答案（多选是按字母排好的一串）；题型也换了的一起改
  async function choose(q, letters, newType) {
    if (!newType && String(q.answer || '').trim().toUpperCase() === letters) return ok(q);
    const next = after(q);
    const body = { answer: letters, ...(newType ? { questionType: newType } : {}) };
    if (!(await act('改答案', () => patch(qPath(q), { ...body, answerState: '已确认' })))) return;
    const typeName = newType && data.types.find((t) => t.code === newType)?.name;
    handled(q, `第 ${q.ord} 题${typeName ? `改成「${typeName}」，` : ''}${letters === q.answer ? `答案 ${letters}，已确认` : `改成 ${letters} 并确认`}`, revert(q, body));
    setNav(next);
  }
  async function fixed(q, body) {
    const next = after(q);
    if (!(await act('改答案', () => patch(qPath(q), { ...body, answerState: '已确认' })))) return;
    handled(q, `第 ${q.ord} 题已改并确认`, revert(q, body));
    setNav(next);
  }
  async function retire(q) {
    if (!confirm(`删掉第 ${q.ord} 题？它会停用：不进卷子、不发布（能撤销，也能在校对页恢复）。`)) return;
    const next = after(q);
    if (!(await act('删掉', () => post(`${qPath(q)}/retire`)))) return;
    handled(q, `第 ${q.ord} 题已删掉（停用）`, () => act('撤销', () => post(`${qPath(q)}/restore`)));
    setNav(next);
  }
  // 跳过：不改库，移到后面；撤销就是现在接着核这道
  function skip(q) {
    const next = after(q);
    setError('');
    setSkipped((s) => [...s, q.questionId]);
    handled(q, `第 ${q.ord} 题先跳过了，后面再核`, async () => { setSkipped((s) => s.filter((id) => id !== q.questionId)); return true; }, true);
    setNav(next);
  }
  function resumeSkipped() {
    setUndo(null);
    setNav(later.map((q) => q.questionId));
    setSkipped([]);
  }
  async function runUndo(entry) {
    setUndo(null);
    if (!(await entry.run())) return;
    setTrail((t) => t.filter((x) => x !== entry));
    setViewing(null);
    setCurId(entry.q.questionId);
  }
  const backEntry = viewing ? trail[trail.indexOf(viewing) - 1] : trail[trail.length - 1];
  const back = () => { if (backEntry) setViewing(backEntry); };

  async function uploadAnswerPage(file) {
    if (!file) return;
    const image = await prepareUpload(file, 2400);
    const r = await act('识别答案页', () => post(`/admin/bank/exams/${examId}/answer-page`, { image }));
    if (!r) return;
    setCurId(null);
    setMsg(`答案页读出 ${r.read} 题，比上 ${r.compared} 题：一致 ${r.same} 题，不一致 ${r.diff.length} 题（排到最前面）` +
      `${r.rate != null ? `；一致率 ${(r.rate * 100).toFixed(1)}%` : ''}${r.stemKept?.length ? `；第 ${r.stemKept.join('、')} 题答案一致但题面有问题，没替你确认` : ''}${r.ambiguous.length ? `；第 ${r.ambiguous.join('、')} 题对不上是哪一部分，没比` : ''}`);
  }
  async function downloadChecklist() {
    const r = await fetch(`/api/admin/bank/exams/${examId}/checklist`, { headers: { Authorization: `Bearer ${getToken()}` } });
    const text = await r.text();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    // 文件名用英文：中文名在测试用的无头 Chromium 里被丢掉、存下来叫 download、没有扩展名（2026-11-11 浏览器测试照出来的，
    // 换成英文名当场就对）；手机上的内置浏览器对中文名也不一定认。挂进页面再点，老一点的浏览器才认 download
    a.download = `answer-checklist-${examId}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const keptText = (kept) => (kept.length
    ? `；留下 ${kept.length} 道没确认：${kept.slice(0, 3).map((k) => `第 ${k.ord} 题（${k.reason}）`).join('；')}${kept.length > 3 ? '…' : ''}` : '');
  const publishedText = (p) => `已发布 ${p.published} 道${p.heldNoAnswer ? `；${p.heldNoAnswer} 道答案没确认，没发布` : ''}${p.held ? `；${p.held} 道标着存疑，没发布` : ''}。`;
  // 其余没有疑点的整组确认（andPublish：接着发布这一章——最后一步一下做完）
  async function confirmRest(andPublish) {
    const rest = data.rest;
    const ask = andPublish
      ? `把其余 ${rest.length} 道没有疑点的题全部确认，然后发布这一章？\n每道题先跑一遍标准答案自检，过不了的留下、不发布。${later.length ? `\n跳过的 ${later.length} 道不动，也不发布，后面再核。` : ''}`
      : `整组确认这 ${rest.length} 题？每道题先跑一遍标准答案自检，过不了的留下。`;
    if (!confirm(ask)) return;
    const r = await act('整组确认', () => post(`/admin/bank/exams/${examId}/confirm-rest`, { ids: rest.map((q) => q.questionId) }));
    if (!r) return;
    setUndo(null);
    const head = `整组确认了 ${r.confirmed} 题${keptText(r.kept)}`;
    if (!andPublish) { setMsg(head); return; }
    const p = await act('发布', () => post(`/admin/bank/exams/${examId}/publish`));
    setMsg(p ? `${head}。${publishedText(p)}` : `${head}。发布没成功（原因见上面）。`);
  }
  async function publishNow() {
    const p = await act('发布', () => post(`/admin/bank/exams/${examId}/publish`));
    if (p) { setUndo(null); setMsg(publishedText(p)); }
  }

  // 选择题：资料答案有几个字母的单选题（typeHint）一打开就按多选放好、照资料勾好
  const pick = useChoicePick({
    id: cur ? `${cur.questionId}|${cur.questionType}|${cur.answer}` : '',
    options: cur?.options, answer: cur?.typeHint?.answer || cur?.answer, many: Boolean(cur?.many), types: data?.types || [],
  });
  const choice = Boolean(cur?.options) && !cur.points;
  // 大按钮按下去确认的是什么
  const mainOk = !cur ? null : !choice || (!pick.many && !pick.newType)
    ? { ready: Boolean(cur.answer), text: '✓ 对，下一题', run: () => ok(cur),
      why: cur.points ? '还没有采分点：点「改」加上' : '还没有答案：点选项或「改」填一个' }
    : { ready: Boolean(pick.sel), run: () => choose(cur, pick.sel, pick.newType), why: '先点选项，选出答案',
      text: `✓ ${pick.newType ? `改成${pick.many ? '多选' : '单选'}，` : ''}${pick.sel ? `答案 ${pick.sel}` : '先选出答案'}${pick.sel ? '，下一题' : ''}` };

  // 键盘（电脑上）：Enter 对、A–H 选答案（多选题是选上 / 取消）、← 上一题、→ 跳过。在输入框里打字时不管
  const keys = useRef(null);
  keys.current = { cur, busy, editing, mainOk, choose, back, pick, skip };
  useEffect(() => {
    const onKey = (e) => {
      const k = keys.current;
      if (!k?.cur || k.busy || k.editing || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const tag = e.target?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || e.target?.isContentEditable) return;
      if (e.key === 'Enter') {
        // 焦点在按钮上：让按钮自己响应。多选题刚点过的选项除外——选好了按 Enter 就是要确认
        const onOpt = k.pick.many && e.target?.dataset?.letter;
        if ((['BUTTON', 'A', 'SUMMARY', 'LABEL'].includes(tag) && !onOpt) || !k.mainOk.ready) return;
        e.preventDefault(); k.mainOk.run();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault(); k.back();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault(); k.skip(k.cur);
      } else if (/^[a-h]$/i.test(e.key) && k.pick.letters.includes(e.key.toUpperCase())) {
        e.preventDefault();
        const L = e.key.toUpperCase();
        if (k.pick.many) k.pick.toggle(L); else k.choose(k.cur, L, k.pick.newType);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (error && !data) return <Alert>{error}</Alert>;
  if (!data) return <Loading />;
  const { rest } = data;
  const bigBtn = later.length ? 'btn ghost big' : 'btn big';   // 还有跳过的：「接着核」是主按钮，发布退到次要
  const pct = data.total ? Math.round((data.confirmed / data.total) * 100) : 100;

  return (
    <>
      <PageHead title="核答案" desc={data.exam.label} />
      <p className="small row" style={{ gap: 12, flexWrap: 'wrap' }}>
        <Link to="/admin/bank">← 章节列表</Link>
        <Link to={`/admin/bank/${examId}`} data-testid="answers-to-bank">改题面、考点：去校对页</Link>
      </p>
      {fromImport ? <p className="small muted" data-testid="answers-step" style={{ margin: '0 0 8px' }}>导入的第 2 步：① 题面 ✓ → <b>② 核答案</b></p> : null}
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {msg ? <div style={{ marginBottom: 12 }} data-testid="answers-msg"><Alert kind="success">{msg}</Alert></div> : null}

      <div className="card card-pad" style={{ marginBottom: 12 }} data-testid="answers-head">
        <div className="spread">
          <strong className="small" data-testid="answers-progress">
            {flagged.length ? `还剩 ${flagged.length} 道有疑点的要看${later.length ? `，另有 ${later.length} 道跳过的` : ''}`
              : later.length ? `还剩 ${later.length} 道跳过的没核` : '有疑点的都看完了'} · 已确认 {data.confirmed} / 共 {data.total} 题
          </strong>
          {data.bookCompare ? <span className="tiny muted" data-testid="answers-book-rate">和资料、书上的答案一致 {(data.bookCompare.rate * 100).toFixed(1)}%（比了 {data.bookCompare.compared} 题）</span> : null}
        </div>
        <div className="queue-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>
        <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <label className={`btn ghost sm${busy ? ' disabled' : ''}`}>上传原书答案页
            <input type="file" accept="image/*" className="visually-hidden" data-testid="answers-page-file"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; uploadAnswerPage(f); }} />
          </label>
          <button className="btn ghost sm" onClick={downloadChecklist} data-testid="answers-checklist">下载核对单</button>
        </div>
        <p className="tiny muted queue-keys" style={{ margin: '6px 0 0' }}>键盘：Enter 对 · 字母键选答案（多选题是选上 / 取消） · ← 上一题 · → 跳过</p>
        {busy ? <p className="small" style={{ margin: '8px 0 0' }}>{busy}…</p> : null}
      </div>

      {undo ? (
        <div className="queue-toast" data-testid="answers-toast">
          <span className="small" style={{ flex: 1, minWidth: 0 }}>{undo.did}</span>
          <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => runUndo(undo)} data-testid="answers-undo">撤销</button>
        </div>
      ) : null}

      {viewing ? (
        <div className="card card-pad stack answer-card" data-testid="answers-past" ref={top}>
          <span className="small muted">刚处理过的 · {viewing.q.sectionType} 第 {viewing.q.ord} 题</span>
          <strong className="small">{viewing.did}</strong>
          <div className="queue-stem">{viewing.q.stem}</div>
          {viewing.q.typeName ? <div className="tiny muted">处理之前的题型：{viewing.q.typeName}</div> : null}
          {viewing.q.options ? <div className="stack" style={{ gap: 6 }}>{viewing.q.options.map((o, k) => <div key={k} className="answer-opt">{o}</div>)}</div> : null}
          <div className="tiny muted">处理之前的答案：{viewing.q.answer ?? '（没有）'}</div>
          <div className="answer-actions">
            <button className="btn big" disabled={Boolean(busy)} onClick={() => runUndo(viewing)} data-testid="answers-past-undo">{viewing.isSkip ? '现在核这道' : '撤销这一下'}</button>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn ghost sm" disabled={!backEntry} onClick={back} data-testid="answers-back">上一题</button>
            <button className="btn ghost sm" onClick={() => setViewing(null)} data-testid="answers-resume">回到要核的</button>
          </div>
        </div>
      ) : cur ? (
        <div className="card card-pad stack answer-card" data-testid="answers-card" data-qid={cur.questionId} ref={top} style={{ scrollMarginTop: 12 }}>
          <span className="small muted">{cur.sectionType} 第 {cur.ord} 题 · <span data-testid="answers-type">{cur.typeName}</span>{cur.sourcePage ? ` · 出自第 ${cur.sourcePage} 页` : ''}</span>
          {cur.reasons.map((r) => <div key={r.kind} className={`badge ${REASON_BADGE[r.kind] || 'gray'}`} style={{ whiteSpace: 'normal' }} data-testid="answers-reason">{r.text}</div>)}
          <div className="queue-stem">{cur.stem}</div>
          {cur.options ? (
            <>
              <div className="tiny muted">{pick.many ? '多选题：点选项选上 / 取消，选好了按下面的大按钮' : '点选项 = 答案就是它（确认并下一题）'}</div>
              <ChoicePick pick={pick} options={cur.options} disabled={Boolean(busy)} testid="answers"
                onChoose={(L) => choose(cur, L, pick.newType)} />
            </>
          ) : null}
          <div>
            {cur.points ? (
              <>
                <div className="tiny muted">采分点（交卷后 AI 逐点判答到没有）</div>
                {editing ? null : cur.points.length ? (
                  <ol className="answer-points" data-testid="answers-points">
                    {cur.points.map((p) => <li key={p.ord}>{p.answer || '（空的）'}{Number(p.weight) !== 1 ? <span className="tiny muted"> · 权重 {p.weight}</span> : null}</li>)}
                  </ol>
                ) : <div className="answer-big">（还没有采分点）</div>}
                {cur.reference ? (
                  <details className="small" open={!cur.points.length || cur.reasons.some((r) => r.kind === 'book')} data-testid="answers-reference">
                    <summary>{cur.bookAnswer ? '资料上的答案' : '原来的参考答案'}</summary>
                    <div className="passage tiny" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{cur.reference}</div>
                  </details>
                ) : null}
              </>
            ) : (
              <>
                <div className="tiny muted">AI 的答案</div>
                <div className="answer-big" data-testid="answers-ai">{cur.answer ?? '（还没有答案）'}</div>
              </>
            )}
            {cur.explanation ? <div className="small muted" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{cur.explanation}</div> : null}
          </div>
          {editing ? <Fix q={cur} busy={busy} onSave={(body) => fixed(cur, body)} /> : null}
          {/* 正在改的时候不出「对」：按下去确认的是改之前的答案，刚敲的字就白敲了 */}
          {editing ? null : <div className="answer-actions sticky">
            <button className="btn big" data-testid="answers-ok" disabled={Boolean(busy) || !mainOk.ready} onClick={mainOk.run}
              title={mainOk.ready ? '' : mainOk.why}>{mainOk.text}</button>
            <button className="btn ghost answer-skip" data-testid="answers-skip" disabled={Boolean(busy)} onClick={() => skip(cur)} title="先不核，移到后面">跳过</button>
          </div>}
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {cur.options && !cur.points ? null : <button className="btn ghost sm" data-testid="answers-fix" disabled={Boolean(busy)} onClick={() => setEditing(!editing)}>{editing ? '先不改' : '改'}</button>}
            <button className="btn ghost sm" data-testid="answers-retire" disabled={Boolean(busy)} onClick={() => retire(cur)}>删掉这道</button>
            <button className="btn ghost sm" data-testid="answers-back" disabled={!backEntry || Boolean(busy)} onClick={back}>上一题</button>
          </div>
          <Link className="small" data-testid="answers-edit-type" to={`/admin/bank/${examId}?q=${encodeURIComponent(cur.questionId)}&from=answers`}>题型不对、题干选项要改：去校对页改这道题</Link>
        </div>
      ) : (
        <div className="card card-pad stack" data-testid="answers-no-flagged" ref={top}>
          <strong>{later.length ? `还有 ${later.length} 道跳过的没核` : '有疑点的都核完了'}</strong>
          {later.length ? (
            <>
              <div className="answer-actions">
                <button className="btn big" data-testid="answers-resume-skipped" disabled={Boolean(busy)} onClick={resumeSkipped}>接着核跳过的 {later.length} 道</button>
              </div>
              <p className="small muted" style={{ margin: '6px 0' }}>现在不核也行：没核的不会发布，下次从章节列表进来接着核。</p>
            </>
          ) : null}
          {data.openNotes || data.held ? (
            <div data-testid="answers-notes"><Alert>
              {data.openNotes ? `还有 ${data.openNotes} 条解析存疑记录没勾掉，勾完才能发布。` : ''}
              {data.held ? `${data.held} 道题标着存疑，不随整章发布。` : ''}
              {' '}<Link to={`/admin/bank/${examId}`}>去校对页处理</Link>
            </Alert></div>
          ) : null}
          {rest.length ? (
            <>
              <p className="small" style={{ margin: 0 }}>其余 {rest.length} 道没有疑点（{data.words && rest.every((q) => q.questionType === 'spell_word') ? '单词表里的词，答案就是资料上的英文' : 'AI 有把握、和书上的不矛盾'}）。{data.openNotes ? '一下全部确认' : '一下全部确认并发布这一章'}；每道先跑一遍标准答案自检，过不了的留下。</p>
              <div className="answer-actions">
                {data.openNotes
                  ? <button className={bigBtn} data-testid="answers-confirm-rest" disabled={Boolean(busy)} onClick={() => confirmRest(false)}>其余 {rest.length} 道全部确认</button>
                  : <button className={bigBtn} data-testid="answers-confirm-publish" disabled={Boolean(busy)} onClick={() => confirmRest(true)}>其余 {rest.length} 道全部确认并发布</button>}
              </div>
              {data.openNotes ? null : (
                <div className="row" style={{ gap: 8 }}>
                  <button className="btn ghost sm" data-testid="answers-confirm-rest" disabled={Boolean(busy)} onClick={() => confirmRest(false)}>只确认，先不发布</button>
                </div>
              )}
            </>
          ) : data.exam.status === '已发布' && !data.unpublished ? (
            <p className="small" style={{ margin: 0 }} data-testid="answers-published">这一章已发布。{data.words ? `学员打开这门课、点「背单词」，就能背这 ${data.words} 个单词。` : ''}改题、撤回发布在<Link to={`/admin/bank/${examId}`}>校对页</Link>。</p>
          ) : data.exam.status !== '已发布' && later.length && !data.confirmed ? null : data.openNotes ? (
            <p className="small" style={{ margin: 0 }}>{later.length ? '别的答案都确认了。' : '答案都确认了。'}</p>
          ) : (
            <>
              <p className="small" style={{ margin: 0 }}>{data.exam.status === '已发布' ? `这一章已发布，还有 ${data.unpublished} 道答案确认了、没发布。`
                : later.length ? `核好的 ${data.confirmed} 道可以先发布。` : '答案都确认了，可以发布这一章。'}</p>
              <div className="answer-actions">
                <button className={bigBtn} data-testid="answers-publish" disabled={Boolean(busy)} onClick={publishNow}>{data.exam.status === '已发布' ? `发布这 ${data.unpublished} 道` : later.length ? `先发布核好的 ${data.confirmed} 道` : '发布'}</button>
              </div>
            </>
          )}
          {!rest.length && data.nextExam ? (
            <Link className="btn ghost answer-next" data-testid="answers-next-exam" to={`/admin/bank/${data.nextExam.examId}/answers`}>接着核下一章：{data.nextExam.label}（{data.nextExam.pending} 道没确认）</Link>
          ) : null}
          {backEntry ? <div className="row"><button className="btn ghost sm" data-testid="answers-back" onClick={back}>上一题</button></div> : null}
        </div>
      )}

      {data.doubtful?.length ? (
        <div className="card card-pad stack" style={{ marginTop: 12, gap: 6 }} data-testid="answers-doubtful">
          <span className="small">{data.doubtful.length} 道已经确认过的单选题，资料上的答案有几个字母，可能是多选题：</span>
          {data.doubtful.slice(0, 20).map((d) => (
            <Link key={d.questionId} className="small" to={`/admin/bank/${examId}?q=${encodeURIComponent(d.questionId)}&from=answers`}>第 {d.ord} 题：{d.text}，现在确认的是 {d.answer}</Link>
          ))}
        </div>
      ) : null}

      {cur && rest.length ? (
        <div className="card card-pad" style={{ marginTop: 12 }} data-testid="answers-rest">
          <div className="spread">
            <span className="small">其余 {rest.length} 题没有疑点，有疑点的看完再一下确认</span>
            <button className="btn ghost sm" data-testid="answers-confirm-rest" disabled={Boolean(busy)} onClick={() => confirmRest(false)}>现在就整组确认</button>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** 撤销采分点的修改：改过的文字、权重改回去，新加的删掉，删掉的加回来（加在最后，先后不影响判分）。 */
function undoPoints(q, saved) {
  const removed = saved.removeItems || [];
  // 新加的采分点的序号由服务端接着原来最大的往下排（admin-bank.js），照同一条规则算出来
  const last = Math.max(0, ...q.points.map((p) => p.ord));
  return {
    items: q.points.filter((p) => !removed.includes(p.ord)).map((p) => ({ ord: p.ord, answer: p.answer, weight: p.weight })),
    ...(saved.addItems?.length ? { removeItems: saved.addItems.map((_, k) => last + 1 + k) } : {}),
    ...(removed.length ? { addItems: q.points.filter((p) => removed.includes(p.ord)).map((p) => ({ answer: p.answer, weight: p.weight })) } : {}),
  };
}

function FixPoints({ q, busy, onSave }) {
  const [points, setPoints] = useState(() => q.points.map((p) => ({ ord: p.ord, answer: p.answer || '', weight: String(p.weight ?? 1) })));
  const [removed, setRemoved] = useState([]);
  const ready = points.length && points.every((p) => p.answer.trim());
  return (
    <div className="stack">
      <PointsEditor points={points} onChange={setPoints}
        onRemove={(i) => {
          if (points[i].ord !== null) setRemoved([...removed, points[i].ord]);
          setPoints(points.filter((_, k) => k !== i));
        }} />
      {/* 几个采分点加起来比一屏长：保存也贴在屏幕底下，和平时「对」的位置一样 */}
      <div className="answer-actions sticky">
        <button className="btn big" disabled={Boolean(busy) || !ready} onClick={() => onSave(pointsPatch(points, removed))} data-testid="answers-fix-save">改好了，确认并下一题</button>
      </div>
    </div>
  );
}

function Fix({ q, busy, onSave }) {
  const inputs = inputItems(q);
  const [text, setText] = useState(q.answer || '');
  const [blanks, setBlanks] = useState(inputs.map((it) => it.answer || ''));
  if (q.points) return <FixPoints q={q} busy={busy} onSave={onSave} />;
  if (inputs.length) {
    return (
      <div className="stack">
        {inputs.map((it, k) => (
          <input key={it.ord} className="input" aria-label={`第 ${it.ord} 空`} value={blanks[k]} onChange={(e) => setBlanks(blanks.map((b, j) => (j === k ? e.target.value : b)))} />
        ))}
        <button className="btn sm" disabled={Boolean(busy)} onClick={() => onSave({ items: inputs.map((it, k) => ({ ord: it.ord, answer: blanks[k] })) })} data-testid="answers-fix-save">改好了，确认并下一题</button>
      </div>
    );
  }
  return (
    <div className="stack">
      <textarea className="input" rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label="答案" />
      <button className="btn sm" disabled={Boolean(busy) || !text.trim()} onClick={() => onSave({ answer: text })} data-testid="answers-fix-save">改好了，确认并下一题</button>
    </div>
  );
}
