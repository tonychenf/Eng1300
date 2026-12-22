import { useState } from 'react';
import { answerLetters, choiceTypes, lettersOf, severalLetters, toggleLetter } from '../../../worker/src/lib/choice.js';

// 核对页上"点选项定答案"（核答案、导入第 1 步共用；2026-12-22，用户："选择的时候现在只能单选，但是可能有多选"）。
//   单选题：点一个选项 = 答案就是它，直接下一题（和以前一样）。
//   多选题：点选项是选上 / 取消，选好了按大按钮一下确认。
//   题型认错了：选项下面一个小按钮当场换成多选 / 单选，确认时连题型一起改，不用去校对页。
//   资料答案有几个字母、题却是单选的：一打开就按多选放好、字母勾好，按一下就行。

/**
 * @param id      这道题现在的样子（题号 + 题型 + 答案）：变了就从头来
 * @param q       { options, answer, many }；many：现在的题型是不是多选
 * @param types   本学科题型（带 widget、answerShape）
 */
export function useChoicePick({ id, options, answer, many, types }) {
  const { one, many: manyType } = choiceTypes(types);
  const other = many ? one : manyType;
  // 题型是单选、答案却是几个选项字母：只能是多选
  const several = !many && other && options?.length ? severalLetters(answer, options) : null;
  const start = { id, many: many || Boolean(several), sel: (answerLetters(answer, options) || []).join('') };
  const [st, setSt] = useState(start);
  const s = st.id === id ? st : start;
  return {
    letters: lettersOf(options),
    many: s.many,
    sel: s.sel,
    toggle: (letter) => setSt({ ...s, sel: toggleLetter(s.sel, letter) }),
    // 换成单选时只留得下一个字母：原来选了几个的清掉，让人点一个
    flip: other ? () => setSt({ ...s, many: !s.many, sel: s.many && s.sel.length > 1 ? '' : s.sel }) : null,
    newType: s.many === many ? null : other?.code ?? null,
  };
}

export function ChoicePick({ pick, options, disabled, onChoose, testid }) {
  return (
    <>
      <div className="stack" style={{ gap: 6 }} data-testid={`${testid}-choices`} data-many={pick.many ? '1' : '0'}>
        {options.map((o, k) => {
          const L = pick.letters[k];
          const on = pick.sel.includes(L);
          return (
            <button key={k} type="button" className={`answer-opt queue-opt${on ? ' picked' : ''}${pick.many ? ' many' : ''}`}
              aria-pressed={pick.many ? on : undefined} disabled={disabled}
              onClick={() => (pick.many ? pick.toggle(L) : onChoose(L))} data-testid={`${testid}-opt`} data-letter={L}>
              {pick.many ? <span className="opt-box" aria-hidden="true">{on ? '✓' : ''}</span> : null}
              <span>{o}</span>
            </button>
          );
        })}
      </div>
      {pick.flip ? (
        <div>
          <button type="button" className="btn ghost sm" disabled={disabled} onClick={pick.flip} data-testid={`${testid}-flip`}>
            {pick.many ? '其实是单选题' : '这是多选题，要选几个'}
          </button>
        </div>
      ) : null}
    </>
  );
}
