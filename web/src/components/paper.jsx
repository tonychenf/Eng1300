// 组卷的几个小件：学员的组卷页、后台出卷子、组卷模板共用（2026-12-24）。
import { Link } from 'react-router-dom';
import { Alert } from './ui.jsx';

export const unitWord = (g) => (g.passage ? '篇' : '道');

/** 只有管理员看得到：题库里还有多少题现在进不了卷子，去哪核。 */
export function Unusable({ data }) {
  if (!data || (!data.unconfirmed && !data.unpublished)) return null;
  return (
    <div style={{ marginBottom: 12 }} data-testid="paper-unusable">
      <Alert kind="info">
        还有{data.unconfirmed ? ` ${data.unconfirmed} 道题的答案没核` : ''}{data.unconfirmed && data.unpublished ? '、' : ''}
        {data.unpublished ? ` ${data.unpublished} 道核了但没发布` : ''}，这些题进不了卷子。
        {data.nextPending ? <Link to={`/admin/bank/${data.nextPending.examId}/answers`}> 去核「{data.nextPending.label}」的答案</Link>
          : <Link to="/admin/bank"> 去题库发布</Link>}
      </Alert>
    </div>
  );
}

/** 分值：默认不填，按答对的百分比算。组卷页和后台出卷共用。 */
export function ScoreMode({ byScore, onChange }) {
  return (
    <div className="field" style={{ marginBottom: 0 }}>
      <label>分值</label>
      <div className="words-scope" role="radiogroup" aria-label="分值">
        {[[false, '不填，按答对的百分比算'], [true, '我来填每题几分']].map(([v, text]) => (
          <label key={text} className={`words-scope-item${byScore === v ? ' on' : ''}`}>
            <input type="radio" name="score-mode" checked={byScore === v} onChange={() => onChange(v)} />{text}
          </label>
        ))}
      </div>
    </div>
  );
}

export function Stepper({ value, max, label, onChange }) {
  return (
    <span className="stepper">
      <button type="button" aria-label={`${label}减一`} disabled={value <= 0} onClick={() => onChange(value - 1)}>−</button>
      <input inputMode="numeric" aria-label={label} value={value} onFocus={(e) => e.target.select()}
        onChange={(e) => onChange(Number(e.target.value.replace(/\D/g, '')))} />
      <button type="button" aria-label={`${label}加一`} disabled={value >= max} onClick={() => onChange(value + 1)}>+</button>
    </span>
  );
}
