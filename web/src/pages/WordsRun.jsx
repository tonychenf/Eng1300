import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { postIdempotent } from '../api.js';
import { useAuth } from '../auth.jsx';
import { Alert } from '../components/ui.jsx';
import { forget, recall, remember } from '../lib/last-seen.js';
import {
  afterRight, afterWrong, answerKeyOf, currentWord, dropCurrent, isFinished, isFirstTry, isRound, newRound, roundSummary, spellDiff,
} from '../lib/word-round.js';
import { roundKey } from './WordsNew.jsx';

// 背单词的那一页：一屏一个词。写完按回车，对了直接下一个，错了给正确写法、再按回车继续。
// 手机上键盘要一直开着：输入框从头到尾是同一个、不禁用（禁用、换掉它键盘就收回去了）。
export default function WordsRun() {
  const { subjectCode } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const store = roundKey(subjectCode, user);
  const [round, setRoundState] = useState(() => { const r = recall(store); return isRound(r) ? r : null; });
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState(null);     // 刚写错的：{ word, typed, answer }，看完按回车继续
  const [last, setLast] = useState(null);       // 上一个写对的：{ word, answer }
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);                // 连按两下回车：第二下不再发
  const input = useRef(null);

  const setRound = (r) => { setRoundState(r); remember(store, r); };
  const home = `/app/${subjectCode}/words`;
  const finished = round ? isFinished(round) && !wrong : false;
  useEffect(() => { if (!finished) input.current?.focus(); }, [finished, round, wrong]);
  // 背完了就不再"接着背"。存着的那份删掉，页面上的小结照样在
  useEffect(() => { if (finished) forget(store); }, [finished]);

  if (!round) return <Navigate to={home} replace />;
  const word = currentWord(round);
  const sum = roundSummary(round);

  async function answer(text) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true); setError(''); setNote('');
    try {
      const r = await postIdempotent('/words/answer', {
        courseCode: round.courseCode, questionId: word.questionId, answer: text, first: isFirstTry(round), key: answerKeyOf(round),
      });
      setTyped('');
      if (r.correct) { setLast({ word, answer: r.answer }); setRound(afterRight(round)); } else {
        setLast(null);
        setWrong({ word, typed: text.trim(), answer: r.answer });
        setRound(afterWrong(round, r.answer));
      }
      if (!r.saved) setNote('今天的记录额度用完了，这个词的进度没记上（对错照样算）。');
    } catch (e) {
      if (e.code === 'word_gone') { setTyped(''); setLast(null); setNote(e.message); setRound(dropCurrent(round)); } else setError(e.message);
    } finally {
      sending.current = false;
      setBusy(false);
      input.current?.focus();
    }
  }

  function submit(e) {
    e.preventDefault();
    if (wrong) { setWrong(null); setTyped(''); return; }
    if (!typed.trim()) return;      // 空着按回车不算写错；不会写点「不会」
    answer(typed);
  }

  const again = () => {
    const words = sum.missed.map(({ questionId, pos, meaning, hint }) => ({ questionId, pos, meaning, hint }));
    setLast(null); setNote(''); setTyped('');
    setRound(newRound({ id: crypto.randomUUID(), courseCode: round.courseCode, words }));
  };

  if (finished) return <Summary sum={sum} home={home} again={again} back={`/app/${subjectCode}`} />;
  const shown = wrong ? wrong.word : word;
  return (
    <div className="exam-shell">
      <header className="exam-bar">
        <div className="grow">
          <div className="exam-title" data-testid="words-left">还剩 {sum.left} 个 <span className="muted">/ 共 {sum.total} 个</span></div>
          <div className="exam-sub">{sum.missed.length ? `写错过 ${sum.missed.length} 个，过几个词会再考` : '还没有写错的'}</div>
        </div>
        <button className="btn ghost sm" data-testid="words-exit" onClick={() => navigate(home)}>先到这里</button>
      </header>
      <div className="words-top-bar" aria-hidden="true"><span style={{ width: `${sum.total ? (sum.done / sum.total) * 100 : 0}%` }} /></div>

      <div className="exam-body words-run">
        <p className="words-last small" aria-live="polite" data-testid="words-last">
          {last ? <><span className="words-ok">✓ {last.answer}</span> {last.word.meaning}</> : note || '\u00a0'}
        </p>
        {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
        <form className={`card card-pad words-card${wrong ? ' is-wrong' : ''}`} onSubmit={submit}>
          <div className="words-meaning" data-testid="words-meaning">
            {shown.pos ? <span className="words-pos">{shown.pos}</span> : null}{shown.meaning}
          </div>
          {shown.hint && !wrong ? <p className="small muted words-hint">有意思差不多的词，这里要写的是：{shown.hint}</p> : null}
          {wrong ? (
            <div className="words-right" data-testid="words-right" aria-live="assertive">
              <div className="tiny muted">正确写法</div>
              <div className="words-answer" lang="en" aria-label={wrong.answer}>
                {(wrong.typed ? spellDiff(wrong.answer, wrong.typed) : [{ ch: wrong.answer, ok: true }])
                  .map((x, i) => <span key={i} aria-hidden="true" className={x.ok ? '' : 'miss'}>{x.ch}</span>)}
              </div>
              {wrong.typed ? <div className="small muted">你写的：<span lang="en">{wrong.typed}</span></div> : null}
            </div>
          ) : null}
          <input ref={input} className="input words-input" data-testid="words-input" lang="en" value={typed} maxLength={100}
            aria-label={wrong ? '照着写一遍（可以不写）' : '写英文'} placeholder={wrong ? '照着写一遍，或直接按回车' : '写英文，按回车'}
            autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck="false" enterKeyHint={wrong ? 'next' : 'done'}
            onChange={(e) => setTyped(e.target.value)} />
          {/* 点按钮时焦点不离开输入框，手机键盘就不会收起来 */}
          <div className="words-actions" onMouseDown={(e) => e.preventDefault()}>
            {wrong ? null : (
              <button type="button" className="btn ghost" data-testid="words-giveup" disabled={busy} onClick={() => answer('')}>不会，看答案</button>
            )}
            <button className="btn" data-testid="words-submit" aria-disabled={busy || (!wrong && !typed.trim())}>{wrong ? '继续' : busy ? '…' : '确定'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Summary({ sum, home, again, back }) {
  const n = sum.missed.length;
  return (
    <div className="exam-shell">
      <div className="exam-body words-run" data-testid="words-summary">
        <div className="card card-pad">
          <h1 style={{ fontSize: 20 }}>{n ? '这一轮背完了' : '全部一次写对，这一轮背完了'}</h1>
          <p style={{ margin: '8px 0 0' }}>共 {sum.total} 个，一次写对 <strong>{sum.firstTry}</strong> 个{n ? <>，写错过 <strong>{n}</strong> 个。写错过的还不算记住，下次选「只背还没记住的」会再考。</> : '。'}</p>
          {n ? (
            <ul className="words-missed-list">
              {sum.missed.map((w) => (
                <li key={w.questionId}>
                  <strong lang="en">{w.answer}</strong>
                  <span>{w.pos ? <span className="words-pos">{w.pos}</span> : null}{w.meaning}</span>
                  <span className="tiny muted">写错 {w.times} 次</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="words-actions">
            <Link className="btn ghost" to={back}>回首页</Link>
            <Link className={`btn${n ? ' ghost' : ''}`} to={home}>{n ? '背别的' : '接着背别的'}</Link>
            {n ? <button className="btn" data-testid="words-again" onClick={again}>再背这 {n} 个</button> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
