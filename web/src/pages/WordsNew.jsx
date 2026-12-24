import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { get, post } from '../api.js';
import { useAuth } from '../auth.jsx';
import { Alert, Loading, PageHead } from '../components/ui.jsx';
import { useSubject } from '../subject.jsx';
import { forget, recall, remember } from '../lib/last-seen.js';
import { isFinished, isRound, newRound } from '../lib/word-round.js';

// 背单词：选要背哪几组（unit），再开始（2026-12-24）。背的那一页是 WordsRun.jsx。
export const roundKey = (subjectCode, user) => `words.${subjectCode}.${user?.id ?? ''}`;

export default function WordsNew() {
  const { code, courses, path } = useSubject();
  const { user } = useAuth();
  const navigate = useNavigate();
  const withWords = (courses || []).filter((c) => c.word_count > 0);
  const [courseCode, setCourseCode] = useState(withWords[0]?.course_code || '');
  const [units, setUnits] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [scope, setScope] = useState('todo');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const saved = recall(roundKey(code, user));
  const [old, setOld] = useState(isRound(saved) && !isFinished(saved) ? saved : null);

  useEffect(() => {
    if (!courseCode) return undefined;
    let off = false;
    setUnits(null); setError('');
    get(`/words/units?courseCode=${encodeURIComponent(courseCode)}`).then((r) => {
      if (off) return;
      setUnits(r.units);
      // 上次选的里还有没记住的就照旧；第一次来、或者上次那几组都记住了，选头一组还没背完的
      const last = new Set(recall(`words-picked.${courseCode}`) || []);
      const mineBefore = r.units.filter((u) => last.has(u.unitId));
      const keep = mineBefore.some((u) => u.known < u.total) ? mineBefore.map((u) => u.unitId) : [];
      const next = r.units.find((u) => u.known < u.total) || r.units[0];
      setPicked(new Set(keep.length ? keep : next ? [next.unitId] : []));
    }).catch((e) => { if (!off) setError(e.message); });
    return () => { off = true; };
  }, [courseCode]);

  const toggle = (id) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const mine = (units || []).filter((u) => picked.has(u.unitId));
  const total = mine.reduce((s, u) => s + u.total, 0);
  const todo = mine.reduce((s, u) => s + u.total - u.known, 0);
  const allKnown = total > 0 && todo === 0;
  // 都记住了就只剩"全部重背"一条路，替人选上
  const useScope = allKnown ? 'all' : scope;

  async function start() {
    if (old && !confirm(`上一轮还有 ${old.queue.length} 个没背完，重新开始会丢掉那一轮剩下的（已经记住的不受影响）。继续吗？`)) return;
    setBusy(true); setError('');
    try {
      const unitIds = mine.map((u) => u.unitId);
      const r = await post('/words/start', { courseCode, unitIds, scope: useScope });
      remember(`words-picked.${courseCode}`, unitIds);
      remember(roundKey(code, user), newRound({ id: crypto.randomUUID(), courseCode, words: r.words }));
      navigate(path('/words/run'));
    } catch (e) { setError(e.message); setBusy(false); }
  }

  if (!withWords.length) {
    return (
      <>
        <PageHead title="背单词" desc="看中文，写英文" />
        <Alert kind="info">这门课还没有单词。管理员在后台导入带单词表的资料、发布之后，这里就有了。</Alert>
      </>
    );
  }
  return (
    <>
      <PageHead title="背单词" desc="看中文写英文，写完按回车。写错的过几个词再考，直到写对。" />
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}

      {old ? (
        <div className="card card-pad words-resume" data-testid="words-resume">
          <div>
            <strong>上一轮还没背完</strong>
            <div className="small muted">共 {old.words.length} 个，还剩 {old.queue.length} 个</div>
          </div>
          <div className="row">
            <button className="btn ghost" onClick={() => { forget(roundKey(code, user)); setOld(null); }}>不要了</button>
            <button className="btn" data-testid="words-continue" onClick={() => navigate(path('/words/run'))}>接着背</button>
          </div>
        </div>
      ) : null}

      <div className="card card-pad stack">
        {withWords.length > 1 ? (
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="words-course">课程</label>
            <select id="words-course" className="input" value={courseCode} onChange={(e) => setCourseCode(e.target.value)}>
              {withWords.map((c) => <option key={c.course_code} value={c.course_code}>{c.course_name}</option>)}
            </select>
          </div>
        ) : null}
        <div className="spread">
          <h2 style={{ fontSize: 16 }}>选要背哪几组</h2>
          {units?.length > 1 ? (
            <button className="btn ghost sm" data-testid="words-all"
              onClick={() => setPicked(new Set(picked.size === units.length ? [] : units.map((u) => u.unitId)))}>
              {picked.size === units.length ? '全不选' : '全选'}
            </button>
          ) : null}
        </div>
        {!units ? (error ? null : <Loading />) : (
          <div className="words-units">
            {units.map((u, i) => (
              <div key={u.unitId}>
                {u.group && u.group !== units[i - 1]?.group ? <div className="small muted words-group">{u.group}</div> : null}
                <label className={`words-unit${picked.has(u.unitId) ? ' on' : ''}`} data-testid="words-unit">
                  <input type="checkbox" checked={picked.has(u.unitId)} onChange={() => toggle(u.unitId)} />
                  <span className="words-unit-main">
                    <span className="words-unit-name">{u.name}</span>
                    <span className="words-bar" aria-hidden="true"><span style={{ width: `${(u.known / u.total) * 100}%` }} /></span>
                  </span>
                  <span className="words-unit-count small">
                    {u.known === u.total ? <span className="badge ok">全记住了</span> : <span>记住 <strong>{u.known}</strong> / {u.total}</span>}
                    {u.missed ? <span className="tiny words-missed">写错过 {u.missed} 个</span> : null}
                  </span>
                </label>
              </div>
            ))}
          </div>
        )}
        {mine.length ? (
          <div className="words-scope" role="radiogroup" aria-label="背哪些">
            {[['todo', `只背还没记住的（${todo} 个）`, allKnown], ['all', `全部重背（${total} 个）`, false]].map(([v, label, off]) => (
              <label key={v} className={`words-scope-item${useScope === v ? ' on' : ''}${off ? ' off' : ''}`}>
                <input type="radio" name="words-scope" value={v} checked={useScope === v} disabled={off} onChange={() => setScope(v)} />
                {label}
              </label>
            ))}
          </div>
        ) : null}
        <div className="sticky-actions">
          <button className="btn" data-testid="words-start" disabled={busy || !mine.length} onClick={start}>
            {busy ? '准备中…' : !mine.length ? '先选一组单词' : `开始背（${useScope === 'all' ? total : todo} 个）`}
          </button>
        </div>
      </div>
    </>
  );
}
