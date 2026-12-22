import { Alert } from './ui.jsx';

// 采分点编辑，校对页和核答案页共用（2026-12-22 从校对页挪出来：核答案页以前只会改 answer，
// 名词解释、简答、论述的采分点在那一页看不到也改不了）。

export { JUDGE_KINDS } from '../../../worker/src/lib/item-kinds.js';

// 采分点编辑（2026-10-07）。名词解释、问答交卷后由 AI 逐点判"答到没有"，按权重算分。
// 上传进来的章节，采分点是 AI 拆的，拆多拆少都要能改；老的上传章节只有一整段参考答案、一个采分点都没有，
// 这样的题进了卷子 AI 每次都批不了——所以这里能加、能删、能改文字和权重。
// 学员做过的题只能改文字和权重，增删会被服务端拒绝（作答记录按序号记逐点结果）。
export function PointsEditor({ points, legacyAnswer, onChange, onRemove }) {
  const setAt = (i, patchObj) => onChange(points.map((p, k) => (k === i ? { ...p, ...patchObj } : p)));
  return (
    <div className="field points-editor">
      <label>采分点（交卷后 AI 逐点判，按权重算分）</label>
      {!points.length ? (
        <Alert>
          这道题还没有采分点：这类题交卷后按采分点批改，没有采分点就批不了，也确认、发布不了。
          {legacyAnswer ? '下面是原来那段参考答案，可以照着拆成几个要点。' : ''}
        </Alert>
      ) : (
        <p className="tiny faint" style={{ marginTop: 0, marginBottom: 8 }}>
          每一点写一句能单独判断"答到没有"的要点。得分 = 答到的权重 ÷ 总权重 × 这道题的分值。
        </p>
      )}
      {!points.length && legacyAnswer ? (
        <div className="passage tiny" style={{ marginBottom: 8 }} data-testid="legacy-answer">{legacyAnswer}</div>
      ) : null}
      <div className="stack">
        {points.map((p, i) => (
          <div key={p.ord ?? `new-${i}`} className="card card-pad point-row" style={{ padding: 10 }}>
            <div className="row tiny muted" style={{ marginBottom: 6, gap: 6 }}>
              <strong>第 {i + 1} 点</strong>
              {p.ord === null ? <span className="tag">新加</span> : null}
            </div>
            <textarea className="textarea point-text" style={{ minHeight: 56 }} value={p.answer}
              placeholder="这一点要答到的内容"
              onChange={(e) => setAt(i, { answer: e.target.value })} />
            <div className="row" style={{ marginTop: 6, gap: 8, alignItems: 'center' }}>
              <label className="tiny muted" htmlFor={`pw-${i}`}>权重</label>
              <input id={`pw-${i}`} className="input point-weight" type="number" min="0.5" step="0.5"
                inputMode="decimal" style={{ width: 96 }} value={p.weight}
                onChange={(e) => setAt(i, { weight: e.target.value })} />
              <button type="button" className="btn ghost" onClick={() => onRemove(i)}>删除这一点</button>
            </div>
          </div>
        ))}
      </div>
      <button type="button" className="btn ghost" style={{ marginTop: 8 }}
        onClick={() => onChange([...points, { ord: null, answer: '', weight: '1' }])}>加一个采分点</button>
    </div>
  );
}

/**
 * 编辑完的采分点 → 保存接口（PATCH /admin/bank/questions/:id）要的 { items, removeItems?, addItems? }。
 * 增删只在真有时带上：服务端对"学员做过的题"拒绝增删，空数组也会被当成"要增删"。
 */
export function pointsPatch(points, removed) {
  const added = points.filter((p) => p.ord === null);
  return {
    items: points.filter((p) => p.ord !== null).map((p) => ({ ord: p.ord, answer: p.answer, weight: Number(p.weight) })),
    ...(removed.length ? { removeItems: removed } : {}),
    ...(added.length ? { addItems: added.map((p) => ({ answer: p.answer, weight: Number(p.weight) })) } : {}),
  };
}
