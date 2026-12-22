import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { get, postRaw } from '../../api.js';
import { Alert, Loading, PageHead } from '../../components/ui.jsx';
import { generateAllAnswers } from '../../lib/ai-answers.js';

// 后台上传原始资料（§6.4.3、N6b）。
//
// 三步，每一步的结果都摆出来再往下走：
//   ① 试解析（dryRun）——出题数、空数、按题型分布、解析记录，**不写库**
//   ② 确认入库——题面落库，答案一律「缺答案」
//   ③ 自动接着调 AI 生成候选答案——落「待核」，**发不出去**，要逐题人工确认
//
// 为什么不一把梭：解析结果对不对，只有人看了才知道。第 9 题的选项标号被自动订正过
// 这种事，得让人在入库前看见。

const GROUP_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;

export default function BankImport() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [subjects, setSubjects] = useState(null);
  const [form, setForm] = useState({ subjectCode: '', groupId: '', label: '', orderKey: '' });
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [keepDup, setKeepDup] = useState(false);   // 题库里已经有的也加进去
  const [aiResult, setAiResult] = useState(null);
  const [busy, setBusy] = useState('');       // '' | 'dry' | 'commit' | 'ai'
  const [error, setError] = useState('');
  const fileRef = useRef(null);

  useEffect(() => {
    get('/admin/subjects')
      .then((r) => {
        const list = (r.subjects || []).filter((s) => s.status === '启用');
        setSubjects(list);
        // 只有一个传得了的学科时替人选上（英语传不了，选它没有意义）
        const can = list.filter((s) => s.uploadable);
        // 从开新课引导点过来时带着学科码
        const want = params.get('subject');
        if (want && can.some((s) => s.code === want)) set('subjectCode', want);
        else if (can.length === 1) set('subjectCode', can[0].code);
      })
      .catch((e) => setError(e.message));
  }, []);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const qs = useMemo(() => new URLSearchParams({
    subjectCode: form.subjectCode,
    groupId: form.groupId.trim(),
    label: form.label.trim(),
    orderKey: String(form.orderKey).trim(),
    filename: file?.name || '',
  }).toString(), [form, file]);

  // 题库文件（.json，改进阶段 2 P1-I1）：编号、显示名、排序都自动生成，不必填（P1-A5）；Word 那条照旧要填
  const sel = (subjects || []).find((x) => x.code === form.subjectCode);
  const direct = sel?.uploadAccepts === '.json';
  // 三个字段各自的问题分开说。合成一句"请填写完整"的话，人得挨个试才知道是哪个。
  const problems = [];
  if (!form.subjectCode) problems.push('选一个学科');
  const gid = form.groupId.trim();
  if ((!direct || gid) && !GROUP_ID_RE.test(gid)) problems.push('内容组 id 需为小写字母开头、2-64 位的小写字母/数字/连字符');
  if (!direct && !form.label.trim()) problems.push('填一个显示名');
  const ok = String(form.orderKey).trim();
  if ((!direct || ok) && !/^-?\d+$/.test(ok)) problems.push('排序依据要是整数（生化按章节号）');
  if (!file) problems.push('选一个文件');
  // 手机上 accept 拦不住相册：选了照片、PDF，当场说，并给一个按钮带着这个文件去「导入资料（拍照）」
  // Word / Excel 也一样（2026-12）：这门课的管线不收它（新开的课只收 .json）时，带它去导入资料——在那里 AI 拆题、资料上的答案一起读出来
  const accepts = String(sel?.uploadAccepts || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const isDoc = Boolean(file) && /\.(docx|xlsx|doc|xls)$/i.test(file.name) && !accepts.some((x) => file.name.toLowerCase().endsWith(x));
  const isPhotoOrPdf = Boolean(file) && (isDoc || /^image\//.test(file.type) || file.type === 'application/pdf' || /\.(jpe?g|png|webp|heic|pdf)$/i.test(file.name));
  if (file && isPhotoOrPdf) problems.push(`「${file.name}」是${isDoc ? ' Word / Excel 文件' : '照片或 PDF'}，这一页只收题库文件；照片、PDF、Word、Excel 走「导入资料」`);
  else if (file && sel?.uploadAccepts && !file.name.toLowerCase().endsWith(sel.uploadAccepts)) {
    problems.push(`这门课只收 ${sel.uploadAccepts} 文件，你选的是「${file.name}」`);
  }

  const nothingNew = Boolean(preview) && preview.questions === 0 && !keepDup;

  async function run(kind) {
    setError(''); setBusy(kind);
    try {
      if (kind === 'dry') {
        setPreview(await postRaw(`/admin/bank/import?${qs}&dryRun=1`, file));
      } else {
        const r = await postRaw(`/admin/bank/import?${qs}${keepDup ? '&keepDup=1' : ''}`, file);
        setResult(r);
        // 题库文件里答案、采分点都写好了，不用 AI 生成候选答案
        if (direct) return;
        // 接着自动生成候选答案。**这一步失败不算整件事失败**：题面已经入库了。
        setBusy('ai');
        try {
          // 一批 20 道，一批一批出到完（lib/ai-answers.js）
          setAiResult(await generateAllAnswers(r.groupId));
        } catch (e) {
          setAiResult({ ok: false, failedWholeStep: e.message });
        }
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  }

  if (error && !subjects) return <Alert>{error}</Alert>;
  if (!subjects) return <Loading />;

  return (
    <>
      <PageHead title="上传题库" desc="传一份原始资料，解析成题目入库。答案要另外录，录完确认才能发布。" />
      <p className="small">
        <Link to="/admin/bank">← 返回试卷与校对</Link>
      </p>

      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="field">
          <label htmlFor="imp-subject">学科</label>
          <select id="imp-subject" className="input" value={form.subjectCode}
            disabled={Boolean(busy)}
            onChange={(e) => set('subjectCode', e.target.value)}>
            <option value="">请选择</option>
            {/* 传不了的学科灰着、选不了：能不能传由服务端按学科的导入方式说（/admin/subjects 的
                uploadable），页面不写死"英语"。以前英语能选，传上去才被拒 */}
            {subjects.map((s) => (
              <option key={s.code} value={s.code} disabled={!s.uploadable}>
                {s.name}（{s.code}）{s.uploadable ? '' : '——不支持在这里上传'}
              </option>
            ))}
          </select>
          <p className="tiny faint" style={{ marginTop: 4 }} data-testid="subject-hint">
            {direct
              ? '这门课传题库文件（.json，格式同仓库里的题库文件）：题面、答案、采分点都在文件里，编号和排序自动生成。'
              : '生物化学传 Word（.docx）格式的章节习题集；新开的课传题库文件（.json）。英语题来自扫描的历年试卷，已经整理好随系统导入，不在这里上传。'}
            {' '}书页照片、PDF、Word、Excel 资料不在这里传：用<Link to={`/admin/import/new${form.subjectCode ? `?subject=${form.subjectCode}` : ''}`}>「导入资料」</Link>（AI 拆题，资料上带着的答案一起读出来）。
          </p>
        </div>

        <div className="field">
          <label htmlFor="imp-gid">内容组 id</label>
          <input id="imp-gid" className="input" value={form.groupId} disabled={Boolean(busy)}
            placeholder={direct ? '不填就自动生成' : 'biochem-ch02'} onChange={(e) => set('groupId', e.target.value)} />
          <p className="tiny faint" style={{ marginTop: 4 }}>
            进 URL、进主键，建好之后改不了。同一个 id 只能传一次。
          </p>
        </div>

        <div className="field">
          <label htmlFor="imp-label">显示名</label>
          <input id="imp-label" className="input" value={form.label} disabled={Boolean(busy)}
            placeholder={direct ? '不填就用文件里的名字' : '第02章 核酸的化学'} onChange={(e) => set('label', e.target.value)} />
        </div>

        <div className="field">
          <label htmlFor="imp-order">排序依据</label>
          <input id="imp-order" className="input" inputMode="numeric" value={form.orderKey}
            disabled={Boolean(busy)} placeholder={direct ? '不填就排在最后' : '2'}
            onChange={(e) => set('orderKey', e.target.value)} />
          <p className="tiny faint" style={{ marginTop: 4 }}>
            列表按它排序。按教材章节组织的学科填章节号。
          </p>
        </div>

        <div className="field">
          <label htmlFor="imp-file">原始资料</label>
          <input id="imp-file" ref={fileRef} type="file" className="input" accept={[...new Set([sel?.uploadAccepts || '.docx', '.docx', '.xlsx'])].join(',')}
            disabled={Boolean(busy)}
            onChange={(e) => { setFile(e.target.files?.[0] || null); setPreview(null); setKeepDup(false); }} />
          <p className="tiny faint" style={{ marginTop: 4 }}>
            <strong>解析完原件就丢弃</strong>，只留抽出来的文字。所以请自己留一份底稿——
            解析器将来改进了，要重新解析得请你再传一次。
          </p>
        </div>

        {problems.length && !result ? (
          <p className="small" style={{ color: 'var(--warn)' }}>还差：{problems.join('；')}</p>
        ) : null}
        {isPhotoOrPdf && !result ? (
          <button className="btn" data-testid="imp-to-photos"
            onClick={() => navigate(`/admin/import/new${form.subjectCode ? `?subject=${form.subjectCode}` : ''}`, { state: { files: [file] } })}>
            {isDoc ? '用这个文件去「导入资料」' : '用这张去「导入资料」'}
          </button>
        ) : null}

        {!result ? (
          <div className="sticky-actions">
            <button className="btn ghost" disabled={Boolean(busy) || problems.length}
              onClick={() => run('dry')}>
              {busy === 'dry' ? '解析中…' : '试解析（不入库）'}
            </button>
            <button className="btn" disabled={Boolean(busy) || problems.length || !preview || nothingNew}
              onClick={() => run('commit')} data-testid="imp-commit">
              {busy === 'commit' ? '入库中…' : busy === 'ai' ? '生成候选答案中…' : nothingNew ? '没有要加的题' : '确认入库'}
            </button>
          </div>
        ) : null}
      </div>

      {preview && !result ? <DupReport data={preview} keepDup={keepDup} setKeepDup={setKeepDup} /> : null}
      {preview && !result ? <ParseReport title="试解析结果（还没入库）" data={preview} /> : null}

      {result ? (
        <>
          {direct ? (
            <Alert kind="success">
              已入库 {result.questions} 道题：{result.confirmed} 道答案已确认，{result.unconfirmed} 道待核。
              {result.flagged ? ` ${result.flagged} 道被解析记录点名，标成存疑。` : ''}
              <strong>待核的确认之后才会随整组发布。</strong>
            </Alert>
          ) : (
          <Alert kind="success">
            已入库 {result.questions} 道题。答案一律「缺答案」，
            {aiResult?.ok
              ? ` AI 生成了 ${aiResult.generated} 道候选答案，全部落在「待核」。`
              : ' 还没有答案。'}
            <strong>答案确认之后才能发布</strong>：有疑点的一题一题看，没有疑点的最后一下全部确认。
          </Alert>
          )}
          <DupReport data={result} />
          <ParseReport title="入库结果" data={result} />
          {aiResult ? <AiReport data={aiResult} /> : null}
          <p className="small">题面、考点有错，去<Link to={`/admin/bank/${result.groupId}`} data-testid="imp-bank">校对页</Link>改（整章列出来）。</p>
          <div className="sticky-actions">
            <button className="btn" data-testid="imp-answers" onClick={() => navigate(`/admin/bank/${result.groupId}/answers`)}>
              去核答案
            </button>
            <button className="btn ghost" onClick={() => {
              setResult(null); setAiResult(null); setPreview(null); setFile(null); setKeepDup(false);
              setForm((f) => ({ ...f, groupId: '', label: '', orderKey: '' }));
              if (fileRef.current) fileRef.current.value = '';
            }}>再传一章</button>
          </div>
        </>
      ) : null}
    </>
  );
}

/**
 * 题库里已经有的题（2026-12-22，用户："如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）：不加进去的有哪些，
 * 还有题目一样答案不一样、几乎一样的（照样加，但说出来让人看一眼）。setKeepDup 有值时是试解析，能选"也加进去"。
 */
function DupReport({ data, keepDup, setKeepDup }) {
  const dups = data.duplicates || [];
  const similar = data.similar || [];
  if (!dups.length && !similar.length) return null;
  const n = dups.reduce((k, d) => k + d.ids.length, 0);
  const place = (d) => (d.where !== 'bank' ? `和这份文件里第 ${d.no} 题一样` : d.passage ? `和《${d.label}》里的一样` : `和《${d.label}》第 ${d.no} 题一样`);
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }} data-testid="imp-dup">
      <h2 style={{ fontSize: 16, marginBottom: 8 }}>和题库里重复的</h2>
      {n ? (
        <>
          <p className="small" style={{ margin: 0 }} data-testid="imp-dup-summary">
            {n} 道题库里已经有了（{data.answerState === '缺答案' ? '题目、选项都一样，这份资料里没有答案' : '题目、答案都一样'}），
            {setKeepDup ? (keepDup ? '你选了照样加进去。' : `不再加；${data.questions ? `要加的是剩下的 ${data.questions} 道。` : '没有要加的了。'}`) : '没有再加。'}
          </p>
          <details className="dup-list">
            <summary className="small">看看是哪些</summary>
            <ul>
              {dups.map((d) => (
                <li key={d.ids[0]} data-testid="imp-dup-item">
                  <div className="small" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                    {d.passage ? `一篇原文和它的 ${d.ids.length} 道题 · ` : ''}{d.stem}
                    <div className="tiny muted">
                      {place(d)}{d.examId ? <>　<Link to={`/admin/bank/${d.examId}?q=${d.questionId}`} target="_blank" rel="noreferrer">看那一道</Link></> : null}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </details>
          {setKeepDup ? (
            <label className="import-pick small">
              <input type="checkbox" checked={keepDup} onChange={(e) => setKeepDup(e.target.checked)} data-testid="imp-keep-dup" />
              这些也加进去（题库里会有重复的题）
            </label>
          ) : null}
        </>
      ) : null}
      {similar.length ? (
        <>
          <p className="small" style={{ margin: n ? '12px 0 0' : 0 }} data-testid="imp-similar-summary">
            还有 {similar.length} 处和题库里的很像、但不完全一样，{setKeepDup ? '会照样加进去' : '照样加进去了'}，核答案时留意：
          </p>
          <ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18, overflowWrap: 'anywhere' }}>
            {similar.map((f) => <li key={f.id}>{f.message}</li>)}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function ParseReport({ title, data }) {
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }}>
      <h2 style={{ fontSize: 16, marginBottom: 12 }}>{title}</h2>
      <div className="grid-cards" style={{ marginBottom: 12 }}>
        <Stat label="题目" value={data.questions} />
        <Stat label="填空的空" value={data.blanks} />
        <Stat label="原文段落" value={data.paragraphs} />
        <Stat label="没有考点" value={data.questionsWithoutTags} warn={data.questionsWithoutTags > 0} />
      </div>
      {data.questionsWithoutTags > 0 ? (
        <p className="tiny muted">
          上传的资料里没有考点。入库后 AI 生成答案时会顺带给出考点，校对时确认；
          没有考点的题不会进专项练习（练习按考点抽题）。
        </p>
      ) : null}

      <div style={{ overflowX: 'auto', marginBottom: 12 }}>
        <table className="table responsive">
          <thead><tr><th>题型分组</th><th>题数</th></tr></thead>
          <tbody>
            {(data.perSection || []).map((s) => (
              <tr key={s.type}>
                <td data-label="题型分组">{s.type}</td>
                <td data-label="题数">{s.count ?? s.questions}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(data.parsingNotes || []).length ? (
        <>
          <h3 style={{ fontSize: 14, marginBottom: 8 }}>解析时记下的问题（{data.parsingNotes.length} 条）</h3>
          <div className="stack">
            {data.parsingNotes.map((n, i) => (
              <div key={i} className="small" style={{ borderLeft: '3px solid var(--line)', paddingLeft: 10 }}>
                <span className={`badge ${n.kind === '原题有误' ? 'warn' : 'gray'}`}
                  style={{ marginRight: 6 }}>{n.kind}</span>
                {n.note}
                {n.correctedFrom ? (
                  <span className="tiny faint" style={{ display: 'block', marginTop: 4 }}>
                    订正前：{n.correctedFrom}<br />订正后：{n.correctedTo}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        </>
      ) : <p className="small faint">解析时没有记下问题。</p>}
    </div>
  );
}

function AiReport({ data }) {
  if (data.failedWholeStep) {
    return (
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <h2 style={{ fontSize: 16, marginBottom: 8 }}>AI 候选答案</h2>
        <Alert>这一步没跑成：{data.failedWholeStep}</Alert>
        <p className="small">
          题面已经入库了，不受影响。配好 AI 之后可以在校对页重试，也可以直接人工录答案。
        </p>
      </div>
    );
  }
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }}>
      <h2 style={{ fontSize: 16, marginBottom: 12 }}>AI 候选答案</h2>
      <p className="small">
        生成 {data.generated} / {data.attempted} 道，全部落在「待核」。
        {data.failures?.length ? ` 另有 ${data.failures.length} 道没生成出来，仍是「缺答案」。` : ''}
        {data.interrupted ? ` 还剩 ${data.remaining} 道没做就停了：${data.interrupted}` : ''}
        {data.withoutExplanation?.length
          ? ` 其中 ${data.withoutExplanation.length} 道只有答案、没有解析，校对时可以补。` : ''}
        {data.withNewPoints
          ? ` ${data.withNewPoints} 道名词解释、问答由 AI 拆成了采分点（交卷后按采分点批改），校对时逐条看，拆得不对可以增删。`
          : ''}
      </p>
      {/* 考点和答案是同一次调用要的（用户 2026-10-03：考点由题库里的题产生）。
          新起了哪些名字要摆出来：它们会成为本学科的考点，出现在每道题的备选里。 */}
      {data.knowledgePointsFailed ? (
        <p className="small" style={{ color: 'var(--warn)' }}>
          考点存的时候出错了：{data.knowledgePointsFailed}。可能只存进去一部分，校对时逐题看一眼。
        </p>
      ) : typeof data.withKnowledgePoints === 'number' ? (
        <p className="small">
          {data.withKnowledgePoints} 道题带上了 AI 给的考点，校对时一并确认。
          {data.newKnowledgePoints?.length
            ? ` 新起了 ${data.newKnowledgePoints.length} 个考点：${data.newKnowledgePoints.slice(0, 10).join('、')}`
              + `${data.newKnowledgePoints.length > 10 ? ' 等' : ''}。` : ''}
          {data.withoutKnowledgePoints?.length
            ? ` ${data.withoutKnowledgePoints.length} 道没给出能用的考点，校对时从备选里选。` : ''}
        </p>
      ) : null}
      {/* 实际用的是哪一档配置要显眼。回落时管理员以为在用自己配的模型，
          而时延、账单、效果都来自另一个——不说出来，这三样对不上时没有任何线索。 */}
      {data.purpose ? (
        <p className="tiny faint">
          用的是{data.purpose === 'PARSING' ? '「图片解析 AI」' : '「文字解析 AI」'}
          （这份资料是{data.mediaKind === 'image' ? '图片型' : '文字型'}）
          {data.purposeFellBack
            ? '　⚠ 这一档没配，沿用了上一档的配置——视觉模型做纯文字活通常更贵更慢，建议单独配一个。'
            : ''}
        </p>
      ) : null}
      {data.failures?.length ? (
        <div style={{ overflowX: 'auto', marginTop: 8 }}>
          <table className="table responsive">
            <thead><tr><th>题号</th><th>原因</th></tr></thead>
            <tbody>
              {data.failures.slice(0, 20).map((f) => (
                <tr key={f.questionId}>
                  <td data-label="题号">第 {f.ord} 题</td>
                  <td data-label="原因"><span className="tiny">{f.message || f.reason}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function Stat({ label, value, warn }) {
  return (
    <div className="card card-pad">
      <div className="tiny muted">{label}</div>
      <div style={{ fontSize: 24, fontWeight: 600, color: warn ? 'var(--warn)' : undefined }}>
        {value ?? 0}
      </div>
    </div>
  );
}
