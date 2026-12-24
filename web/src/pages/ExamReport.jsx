import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { get, post } from '../api.js';
import { Alert, Loading, PageHead } from '../components/ui.jsx';
import { Question, OptionBank, sharedOptionsOf } from '../components/questions.jsx';
import { RichText } from '../components/rich-text.jsx';
import { useSubject } from '../subject.jsx';
import { attemptName, pct as pctText } from '../lib/score.js';

// 不足一分钟就显示秒，免得刚交卷的报告写着"用时 0 分钟"
function formatDuration(seconds) {
  const s = Number(seconds) || 0;
  if (s < 60) return `${s} 秒`;
  return `${Math.round(s / 60)} 分钟`;
}

export default function ExamReport() {
  const { path } = useSubject();
  const { attemptId } = useParams();
  const location = useLocation();
  const [rep, setRep] = useState(null);
  const [error, setError] = useState('');
  const [openSection, setOpenSection] = useState(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMsg, setAiMsg] = useState(null);

  useEffect(() => {
    get(`/attempts/${attemptId}/report`).then(setRep).catch((e) => setError(e.message));
  }, [attemptId]);

  // 一次调用最多批 12 道主观题、分析 20 道错题（免费档一次调用的子请求有上限），剩下的服务端说在 remaining 里，
  // 这里接着调到做完；某一轮一道都没做成就停，不然一直失败的题会让页面一直调下去。
  async function runAi() {
    setAiBusy(true); setAiMsg(null);
    const percent = rep.attempt.scoreMode === 'PERCENT';
    const sum = { graded: 0, blank: 0, failed: 0, score: 0, wrongDone: 0, wrongFailed: 0 };
    let essay = null, paused = '';
    try {
      for (let round = 0; round < 12; round++) {
        const r = await post(`/ai/attempts/${attemptId}/run`);
        const sub = r.subjective || {};
        if (r.essay && r.essay.status !== 'already') essay = r.essay;
        sum.graded += sub.graded || 0; sum.blank += sub.blank || 0; sum.score += sub.score || 0;
        // 没批成的下一轮会再试，所以"失败几道"只算最后一轮的
        sum.failed = sub.failed || 0;
        sum.wrongDone += r.wrongItems?.done || 0; sum.wrongFailed = r.wrongItems?.failed || 0;
        paused = r.wrongItems?.paused ? r.wrongItems.message : '';
        const left = (r.remaining?.subjective || 0) + (r.remaining?.wrongItems || 0);
        const did = (sub.graded || 0) + (sub.blank || 0) + (r.wrongItems?.done || 0) + (['graded', 'blank'].includes(r.essay?.status) ? 1 : 0);
        if (!left || !did || paused) break;
        setAiMsg({ kind: 'info', text: r.remaining.subjective ? `已批 ${sum.graded + sum.blank} 道，还有 ${r.remaining.subjective} 道，正在接着批` : '主观题批完了，正在分析错题' });
      }
      const parts = [];
      if (essay?.status === 'graded') parts.push(percent ? '作文批改好了' : `作文 ${essay.total} 分`);
      else if (essay?.status === 'blank') parts.push('作文未作答，记 0 分');
      else if (essay?.status === 'failed') parts.push('作文批改失败，可稍后重试');
      // 采分点式主观题（生化名词解释、问答……）一题一个结果，汇总着说
      if (sum.graded) parts.push(`主观题批改了 ${sum.graded} 道${percent ? '' : `，共得 ${Math.round(sum.score * 100) / 100} 分`}`);
      if (sum.blank) parts.push(`${sum.blank} 道主观题没作答，记 0 分`);
      if (sum.failed) parts.push(`${sum.failed} 道主观题批改失败，可稍后再点一次重试`);
      if (sum.wrongDone) parts.push(`${sum.wrongDone} 道错题已生成解析`);
      if (sum.wrongFailed) parts.push(`${sum.wrongFailed} 道错题解析失败`);
      if (paused) parts.push(paused);
      const ok = essay?.status !== 'failed' && !sum.failed && !sum.wrongFailed;
      setAiMsg({ kind: ok ? 'success' : 'error', text: parts.join('，') || '没有需要处理的内容' });
      setRep(await get(`/attempts/${attemptId}/report`));
    } catch (e) {
      setAiMsg({ kind: 'error', text: `AI 暂时不可用：${e.message}。客观题成绩不受影响。` });
      get(`/attempts/${attemptId}/report`).then(setRep).catch(() => {});   // 前几轮批好的照样显示出来
    } finally { setAiBusy(false); }
  }

  if (error) return <Alert>{error}</Alert>;
  if (!rep) return <Loading label="正在生成报告" />;

  const { attempt, sectionScores, history, knowledgePoints, sections } = rep;
  // 满分按题现加（每道题在本卷的分值由模板给，记在 attempt_questions 上）。以前写死"作文 30 分"、
  // 按"待批改的部分"扣出客观题满分——生化一张卷 9 道主观题 50 分，两样都不对。
  const all = sections.flatMap((s) => s.questions);
  const sum = (qs) => Math.round(qs.reduce((n, q) => n + (Number(q.points) || 0), 0) * 100) / 100;
  const aiQs = all.filter((q) => q.needsAi);
  const pendingQs = aiQs.filter((q) => !q.aiJudged);
  const objectiveMax = sum(all.filter((q) => !q.needsAi));
  const paperMax = sum(all);
  const pendingPts = sum(pendingQs);
  // 只剩英语作文没批时照旧说"作文"，别的（生化名词解释、问答）说"主观题"
  const essayOnly = pendingQs.length > 0 && pendingQs.every((q) => q.questionType === 'essay');
  const pending = attempt.pendingAi > 0;
  const pct = objectiveMax ? Math.round((attempt.objectiveScore / objectiveMax) * 100) : 0;
  // 不设分值的卷：每题一样重，写"答对 34 / 40 题"；主观题按得分率折算（采分点答到一半算半道）
  const percent = attempt.scoreMode === 'PERCENT';
  const judged = all.filter((q) => !q.needsAi || q.aiJudged);
  const got = Math.round(judged.reduce((n, q) => n + (Number(q.score) || 0), 0) * 100) / 100;
  const weak = knowledgePoints.filter((k) => k.correct / k.total < 0.6);

  return (
    <>
      <PageHead
        title={attempt.paperTitle || '成绩报告'}
        desc={`${attempt.paperKind === 'PAPER' ? '' : `${attemptName({ paper_kind: attempt.paperKind })} · `}用时 ${formatDuration(attempt.durationSeconds)}`}
        actions={<Link className="btn ghost sm" to={path('/history')}>历史记录</Link>}
      />

      {location.state?.auto ? (
        <div style={{ marginBottom: 12 }}><Alert kind="info">考试时间到，系统已自动交卷。</Alert></div>
      ) : null}

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="spread">
          {percent ? (
            <div>
              <div className="small muted">{pending ? '已批的部分答对' : '答对'}</div>
              <div className="score-big" data-testid="total-score">{judged.length ? pctText(got / judged.length) : '—'}</div>
              <div className="tiny muted">
                {judged.length ? `答对 ${got} / ${judged.length} 题` : '都是主观题，批改完才有成绩'}
                {aiQs.length && !pending ? '（主观题按答到几成算）' : ''}
              </div>
            </div>
          ) : pending || !aiQs.length ? (
            <div>
              <div className="small muted">{aiQs.length ? '客观题得分' : '得分'}</div>
              <div className="score-big">
                {attempt.objectiveScore}
                <span className="small muted" style={{ fontWeight: 400 }}> / {objectiveMax}</span>
              </div>
              <div className="tiny muted">正确率 {pct}%</div>
            </div>
          ) : (
            // 主观题都批完了：总分 = 各题得分之和（服务端批改完重算的 total_score）
            <div>
              <div className="small muted">总分</div>
              <div className="score-big" data-testid="total-score">
                {attempt.totalScore}
                <span className="small muted" style={{ fontWeight: 400 }}> / {paperMax}</span>
              </div>
              <div className="tiny muted">
                客观题 {attempt.objectiveScore} / {objectiveMax}（正确率 {pct}%）
                · 主观题 {Math.round((attempt.totalScore - attempt.objectiveScore) * 100) / 100} / {sum(aiQs)}
              </div>
            </div>
          )}
          {pending ? (
            <span className="badge gray" data-testid="pending-badge">
              {essayOnly ? `作文${percent ? '' : ` ${pendingPts} 分`}待 AI 批改`
                : `主观题 ${pendingQs.length} 道${percent ? '' : `（${pendingPts} 分）`}待 AI 批改`}
            </span>
          ) : null}
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn sm" onClick={runAi} disabled={aiBusy}>
            {aiBusy ? 'AI 处理中…'
              : pending ? (essayOnly ? '批改作文并生成错题解析' : 'AI 批改主观题并生成错题解析')
                : '重新生成 AI 解析'}
          </button>
          <Link className="btn ghost sm" to={path('/wrongbook')}>错题本</Link>
          <Link className="btn ghost sm" to={path('/assessment')}>能力评估</Link>
        </div>
        {aiMsg ? (
          <div style={{ marginTop: 10 }}><Alert kind={aiMsg.kind}>{aiMsg.text}</Alert></div>
        ) : null}
        {history.attempts > 1 ? (
          <p className="small muted" style={{ marginBottom: 0, marginTop: 12 }}>
            你已完成 {history.attempts} 次模考{history.avgRate === null ? '' : `，平均得分率 ${pctText(history.avgRate)}`}。
          </p>
        ) : null}
      </div>

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, marginBottom: 12 }}>{percent ? '各部分' : '各部分得分'}</h2>
        <div className="stack">
          {sectionScores.map((s) => (
            <div key={s.sectionOrd}>
              <div className="spread" style={{ marginBottom: 4 }}>
                <span className="small">第 {s.sectionOrd} 部分 · {s.sectionType}</span>
                <span className="small">
                  {s.pendingAi ? <span className="muted">待批改</span>
                    : <><strong>{s.score}</strong> <span className="muted">/ {s.maxScore}{percent ? ' 题' : ''}</span></>}
                </span>
              </div>
              <div className={`bar${s.pendingAi ? '' : s.score / s.maxScore >= 0.6 ? ' ok' : ' warn'}`}>
                <span style={{ width: `${s.pendingAi ? 0 : (s.score / s.maxScore) * 100}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>

      {weak.length ? (
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <h2 style={{ fontSize: 16, marginBottom: 4 }}>本卷薄弱考点</h2>
          <p className="tiny muted" style={{ marginTop: 0 }}>正确率低于 60% 的考点，按由低到高排列。</p>
          <div className="row">
            {weak.map((k) => (
              <span key={k.name} className="tag">
                {k.name} <b>{k.correct}/{k.total}</b>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <h2 style={{ fontSize: 16, marginBottom: 12 }}>逐题解析</h2>
      {sections.map((s) => {
        const shared = sharedOptionsOf(s);
        const open = openSection === s.sectionOrd;
        const wrong = s.questions.filter((q) => q.isCorrect === 0).length;
        return (
          <div className="card" key={s.sectionOrd} style={{ marginBottom: 12 }}>
            <button
              onClick={() => setOpenSection(open ? null : s.sectionOrd)}
              style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                width: '100%', minHeight: 56, padding: '0 16px',
                border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left',
              }}
            >
              <span>
                <strong className="small">第 {s.sectionOrd} 部分 · {s.sectionType}</strong>
                {s.sectionNote ? <span className="tiny muted section-note" style={{ marginLeft: 8 }}>{s.sectionNote}</span> : null}
                {wrong > 0 ? <span className="badge danger" style={{ marginLeft: 8 }}>错 {wrong}</span> : null}
              </span>
              <span className="tiny muted">{open ? '收起' : '展开'}</span>
            </button>

            {open ? (
              <div style={{ borderTop: '1px solid var(--line)' }}>
                {s.passageText || s.writingPrompt ? (
                  <details style={{ padding: '12px 16px 0' }}>
                    <summary className="small muted" style={{ cursor: 'pointer', minHeight: 32 }}>
                      查看原文{s.passageTitle ? `：${s.passageTitle}` : ''}
                    </summary>
                    <div className="passage" style={{ marginTop: 8 }}>
                      <RichText text={s.passageText || s.writingPrompt} />
                    </div>
                  </details>
                ) : null}
                {shared ? <div style={{ padding: '12px 16px 0' }}><OptionBank options={shared} /></div> : null}
                {s.questions.map((q) => (
                  <Question key={q.questionId} q={q} compact={Boolean(shared)} review />
                ))}
              </div>
            ) : null}
          </div>
        );
      })}

      <div className="sticky-actions">
        <Link className="btn" to={path('/exam/new')}>再考一次</Link>
        <Link className="btn ghost" to={path('')}>回到首页</Link>
      </div>
    </>
  );
}
