import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { get, patch, post, postIdempotent, put } from '../../api.js';
import { Alert, Loading, PageHead } from '../../components/ui.jsx';
import { formatBeijing } from '../../lib/time.js';
import { assessFile, prepareUpload } from '../../lib/photo-qc.js';
import { generateAllAnswers } from '../../lib/ai-answers.js';
import { ChoicePick, useChoicePick } from '../../components/ChoicePick.jsx';
import { buildQueue, keysAfter, openIds, pickPending, progressOf, resolvedIds, sourceLines } from '../../lib/review-queue.js';
import { isManyShape } from '../../../../worker/src/lib/choice.js';
import { settleChoiceTypes } from '../../../../worker/src/lib/import-choice.js';
import { extractWordLists, hasMoreThanHeadings, isListedWord } from '../../../../worker/src/lib/import-words.js';

// AI 拆题导入（改进阶段 2 第三期，PRD 7.1）。三个页面：
//   /admin/import/new        选学科、传照片（当场质检：拍坏的不让传）、预估确认、开始
//   /admin/import/:jobId     进度（后台排队识别，关了页面也继续）；识别完就是逐页核对
// 照片在浏览器里压成 JPEG（长边 2400，用户 2026-11-10 定），一张张传进任务；服务端只在排队那几分钟暂存，识别完就删。
// Word（.docx）、Excel（.xlsx）在浏览器里读成一段一段的文字（worker/src/import/doc-text.js），一段算一页传上去，
// 不用识别、直接拆题；原件不上传（2026-12，用户要的）。

const MAX_PAGES = 50;        // 一次最多 50 页（用户 2026-11-10 定）
const UPLOAD_LONG = 2400;    // 压缩尺寸（用户 2026-11-10 定）
const BUSY = ['待识别', '识别中', '拆题中'];
const yuan = (x) => (x == null ? '—' : `${Number(x).toFixed(2)} 元`);
const QC_BADGE = { ok: ['ok', '清楚'], yellow: ['warn', '注意'], red: ['danger', '要重拍'] };

const isDocFile = (f) => /\.(docx|xlsx|doc|xls|wps|et)$/i.test(f.name || '')
  || /officedocument|msword|ms-excel/.test(f.type || '');
const pagesOf = (it) => (it.doc ? it.doc.pages.length : 1);
const DOC_NAME = { docx: 'Word 文档', xlsx: 'Excel 表格' };

// 预估：每页输入 ≈ 图片 tokens（按 28×28 一块估）+ 提示词，输出 ≈ 1500；拆题另算（单价看「文字解析 AI」）。
// Word / Excel 不用识别，不算进来
function estimate(items, price) {
  if (!price || price.priceInPerM == null || price.priceOutPerM == null) return null;
  let total = 0;
  for (const it of items) {
    if (it.doc) continue;
    const s = Math.min(1, UPLOAD_LONG / Math.max(it.w || 1, it.h || 1));
    const tin = Math.ceil(((it.w || 1000) * s) / 28) * Math.ceil(((it.h || 1400) * s) / 28) + 300;
    total += (tin * Number(price.priceInPerM) + 1500 * Number(price.priceOutPerM)) / 1e6;
  }
  return total;
}

// 文档里有没有单词表（和服务端拆题时认的是同一个函数）；more：除了单词还有没有别的内容
function wordsIn(pages) {
  const x = extractWordLists(pages.map((text, i) => ({ pageNo: i + 1, text })));
  return x.total ? { lists: x.lists, total: x.total, more: x.rest.some((p) => hasMoreThanHeadings(p.text)) } : null;
}

export function ImportNew() {
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const [subjects, setSubjects] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [subjectCode, setSubjectCode] = useState(sp.get('subject') || '');
  const [title, setTitle] = useState('');
  const [items, setItems] = useState([]);   // [{ key, file, name, url, w, h, qc: { level, problems } | null }]
  const itemsRef = useRef([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [wordsPick, setWordsPick] = useState('both');   // 认出单词表时：both 单词和题目都要 / only 只要单词

  useEffect(() => {
    get('/admin/subjects').then((r) => {
      const list = (r.subjects || []).filter((s) => s.status === '启用');
      setSubjects(list);
      if (!sp.get('subject') && list.length === 1) setSubjectCode(list[0].code);
    }).catch((e) => setError(e.message));
    get('/admin/ai/ocr-bench/config').then(setCfg).catch(() => setCfg({}));
    get('/admin/import/jobs').then((r) => setJobs(r.jobs || [])).catch(() => {});
  }, []);

  const commit = (next) => { itemsRef.current = next; setItems(next); };
  // 从「上传题库」那页转过来的照片 / PDF（那页只收题库文件）：带着文件过来，不用再选一遍
  const handed = useRef(false);
  const location = useLocation();
  useEffect(() => {
    const files = location.state?.files;
    if (handed.current || !Array.isArray(files) || !files.length) return;
    handed.current = true;
    addFiles(files);
  }, []);
  async function addFiles(list) {
    const all = [...list];
    const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
    const msgs = [];
    // PDF 在浏览器里拆成每页一张图（拍板 6），之后和照片一样质检、上传
    const files = [];
    const docs = [];
    for (const f of all) {
      if (isDocFile(f)) {
        // Word / Excel：在浏览器里读成一段段文字，不用识别
        setBusy(`正在读「${f.name}」…`);
        try {
          const { documentPages } = await import('../../../../worker/src/import/doc-text.js');
          const r = await documentPages(f.name, new Uint8Array(await f.arrayBuffer()));
          docs.push({ key: `${f.name}-${f.size}-${Math.random()}`, name: f.name, doc: r, words: wordsIn(r.pages),
            qc: { level: r.warnings.length ? 'yellow' : 'ok', problems: r.warnings.map((w, i) => ({ level: 'yellow', rule: `doc-${i}`, message: w })) } });
        } catch (e) {
          msgs.push(String(e.message || e).slice(0, 160));
        }
        setBusy('');
        continue;
      }
      if (isPdf(f)) {
        setBusy(`正在拆 PDF「${f.name}」…`);
        try {
          const { pdfToImages } = await import('../../lib/pdf-pages.js');
          const r = await pdfToImages(f, { maxLong: UPLOAD_LONG, maxPages: MAX_PAGES });
          files.push(...r.files);
          msgs.push(`PDF「${f.name}」共 ${r.total} 页${r.total > r.files.length ? `，只取了前 ${r.files.length} 页` : ''}`);
        } catch (e) {
          msgs.push(`PDF「${f.name}」打不开（${String(e.message || e).slice(0, 60)}）`);
        }
        setBusy('');
      } else if ((f.type || '').startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name)) files.push(f);
    }
    let room = Math.max(0, MAX_PAGES - itemsRef.current.reduce((n, it) => n + pagesOf(it), 0));
    if (files.length + all.filter(isPdf).length + all.filter(isDocFile).length < all.length) msgs.push('不是图片、PDF、Word、Excel 的文件没加');
    const docsIn = [];
    for (const d of docs) {
      if (d.doc.pages.length > room) { msgs.push(`「${d.name}」分成 ${d.doc.pages.length} 段，加上已选的超过 ${MAX_PAGES} 页了，没加（可以分两次导入）`); continue; }
      docsIn.push(d);
      room -= d.doc.pages.length;
    }
    if (files.length > room) msgs.push(`一次最多 ${MAX_PAGES} 页，多出来的 ${files.length - room} 张没加`);
    const added = files.slice(0, room).map((f) => ({ key: `${f.name}-${f.size}-${Math.random()}`, file: f, name: f.name, url: URL.createObjectURL(f), qc: null }));
    commit([...itemsRef.current, ...docsIn, ...added]);
    setError(msgs.join('；'));
    for (const it of added) await check(it.key, it.file);
  }
  async function check(key, file) {
    let res;
    try { res = await assessFile(file); } catch {
      res = { level: 'red', problems: [{ level: 'red', rule: 'unreadable', message: '这张图读不出来（HEIC 请在相册里存成 JPEG 再选）' }] };
    }
    commit(itemsRef.current.map((x) => (x.key === key ? { ...x, w: res.width, h: res.height, qc: res } : x)));
  }
  const move = (i, d) => {
    const next = [...itemsRef.current];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    commit(next);
  };
  const remove = (key) => commit(itemsRef.current.filter((x) => { if (x.key === key && x.url) URL.revokeObjectURL(x.url); return x.key !== key; }));
  async function retake(key, file) {
    if (!file) return;
    commit(itemsRef.current.map((x) => (x.key === key ? { ...x, file, name: file.name, url: URL.createObjectURL(file), qc: null } : x)));
    await check(key, file);
  }

  const reds = items.filter((x) => x.qc?.level === 'red').length;
  const checking = items.filter((x) => !x.qc).length;
  const est = estimate(items, cfg?.provider);
  const total = items.reduce((n, it) => n + pagesOf(it), 0);
  const photoCount = items.filter((x) => !x.doc).length;
  // 认出来的单词表。整份就是单词表、又没有照片的，没有"题目"可要，不用人选
  const wordDocs = items.filter((x) => x.words);
  const wordLists = wordDocs.flatMap((x) => x.words.lists);
  const wordTotal = wordDocs.reduce((n, x) => n + x.words.total, 0);
  const justWords = wordTotal > 0 && photoCount === 0 && items.every((x) => x.words && !x.words.more);
  const words = wordTotal > 0 && (justWords || wordsPick === 'only') ? 'only' : 'both';
  const free = words === 'only' && photoCount === 0;   // 不识别、不拆题：一分钱不花，点了就好
  const problems = [];
  if (!subjectCode) problems.push('选一个学科');
  if (!items.length) problems.push('选照片或文档');
  if (checking) problems.push(`还有 ${checking} 张在检查`);
  if (reds) problems.push(`${reds} 张要重拍或删掉（标红的）`);

  async function start() {
    setError('');
    const budget = cfg?.budget;
    const yellows = items.filter((x) => x.qc?.level === 'yellow').length;
    const msg = (photoCount
      ? `共 ${total} 页（照片 ${photoCount} 张${total > photoCount ? `，文档 ${total - photoCount} 段` : ''}），预计识别花费${est == null ? '未知（「图片解析 AI」没填单价）' : `约 ${est.toFixed(2)} 元`}，${words === 'only' ? '只要单词，不拆题' : '另加拆题（看「文字解析 AI」的单价）'}。`
      : `共 ${total} 段文档文字，不用识别，只花拆题的钱（看「文字解析 AI」的单价）。`) +
      (yellows ? `\n有 ${yellows} 张标黄（拍歪 / 边上可能裁掉），确定看得清再继续。` : '') +
      (budget ? `\n本月已花 ${budget.spent} 元${budget.budget != null ? ` / 上限 ${budget.budget} 元` : ''}。` : '') +
      (budget?.over ? '\n⚠ 本月已经到上限了，继续会接着花。' : '') +
      (photoCount ? '\n\n照片传上去后在后台排队识别，关了页面也会继续；识别完照片立刻删掉。开始吗？' : '\n\n传上去后在后台拆题，关了页面也会继续。开始吗？');
    if (!free && !confirm(msg)) return;
    try {
      setBusy('建任务…');
      const job = await post('/admin/import/jobs', { subjectCode, title: title.trim() || undefined });
      let no = 0;
      const all = itemsRef.current.reduce((n, it) => n + pagesOf(it), 0);
      for (const it of itemsRef.current) {
        if (it.doc) {
          const parts = it.doc.pages.length;
          for (const [k, text] of it.doc.pages.entries()) {
            no++;
            setBusy(`上传第 ${no} / ${all} 页…`);
            await put(`/admin/import/jobs/${job.id}/pages/${no}`, { text, source: { kind: it.doc.kind, filename: it.name, part: k + 1, parts } });
          }
          continue;
        }
        no++;
        setBusy(`上传第 ${no} / ${all} 页…`);
        await put(`/admin/import/jobs/${job.id}/pages/${no}`, { image: await prepareUpload(it.file, UPLOAD_LONG) });
      }
      setBusy(photoCount ? '开始识别…' : free ? '正在认单词…' : '开始拆题…');
      await post(`/admin/import/jobs/${job.id}/start`, { estimateYuan: est == null ? null : Number(est.toFixed(4)), confirmOverBudget: Boolean(budget?.over), words });
      itemsRef.current.forEach((x) => x.url && URL.revokeObjectURL(x.url));
      nav(`/admin/import/${job.id}`);
    } catch (e) {
      setError(e.message);
      setBusy('');
    }
  }

  if (!subjects) return error ? <Alert>{error}</Alert> : <Loading />;
  return (
    <>
      <PageHead title="导入资料（拍照 / Word / Excel）" desc="拍书页照片，或者直接选 Word、Excel 文件：AI 拆成题目（资料上带着答案、解析的一起读出来），你逐页核对后入库。照片识别完就删，文档原件不上传。" />
      <p className="small"><Link to="/admin/bank">← 返回试卷与校对</Link></p>
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {!cfg?.provider && cfg ? <Alert>{cfg.modelsError || '「图片解析 AI」还没配，先到 AI 配置页配好'}</Alert> : null}

      <div className="card card-pad stack" data-testid="import-setup">
        <div className="field" style={{ marginBottom: 0 }}>
          <label htmlFor="imp-subject">学科</label>
          <select id="imp-subject" className="input" value={subjectCode} disabled={Boolean(busy)} onChange={(e) => setSubjectCode(e.target.value)}>
            <option value="">请选择</option>
            {subjects.map((s) => <option key={s.code} value={s.code}>{s.name}（{s.code}）</option>)}
          </select>
        </div>
        <div className="field" style={{ marginBottom: 0 }}>
          <label htmlFor="imp-title">这次导入叫什么（可不填）</label>
          <input id="imp-title" className="input" value={title} disabled={Boolean(busy)} placeholder="比如：选择题 第 141–153 页" onChange={(e) => setTitle(e.target.value)} />
        </div>

        <div className="bench-drop" data-testid="import-drop"
          onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); if (!busy) addFiles(e.dataTransfer?.files || []); }}>
          <label className={`btn${items.length ? ' ghost' : ''}${busy || total >= MAX_PAGES ? ' disabled' : ''}`}>
            {items.length ? '继续添加' : '拍照，或选照片 / PDF / Word / Excel（可以一次选多个）'}
            <input type="file" accept="image/*,application/pdf,.pdf,.docx,.xlsx,.doc,.xls,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              multiple className="visually-hidden" data-testid="import-files"
              disabled={Boolean(busy) || total >= MAX_PAGES}
              onChange={(e) => { const fs = [...(e.target.files || [])]; e.target.value = ''; addFiles(fs); }} />
          </label>
          <span className="tiny muted" data-testid="import-count">
            已选 {total} / {MAX_PAGES} 页。按书上的顺序排（可以上下调）。照片每张当场检查：太小、拍糊、太暗或反光的要重拍；拍歪、边上可能裁掉的提醒一下。
            Word、Excel 读成文字，一段算一页；老版本的 .doc / .xls 请先另存为 .docx / .xlsx。
          </span>
        </div>

        {items.map((it, i) => {
          const from = items.slice(0, i).reduce((n, x) => n + pagesOf(x), 0) + 1;
          return (
          <div key={it.key} className={`import-item qc-${it.qc?.level || 'wait'}`} data-testid={it.doc ? 'import-doc' : 'import-item'}>
            {it.doc ? <div className="import-doc-icon" aria-hidden="true">{it.doc.kind === 'xlsx' ? 'XLSX' : 'DOCX'}</div> : <img src={it.url} alt={`第 ${i + 1} 张`} />}
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="small" style={{ overflowWrap: 'anywhere' }}>
                {it.doc
                  ? <><strong>第 {from}{it.doc.pages.length > 1 ? `–${from + it.doc.pages.length - 1}` : ''} 页</strong> · {DOC_NAME[it.doc.kind]}「{it.name}」<span data-testid="import-doc-summary">分成 {it.doc.pages.length} 段，约 {it.doc.chars} 字</span></>
                  : <><strong>第 {from} 张</strong> · {it.name}{it.w ? `（${it.w}×${it.h}）` : ''}</>}
                {' '}{it.qc ? <span className={`badge ${QC_BADGE[it.qc.level][0]}`} data-testid="import-qc">{it.doc && it.qc.level === 'ok' ? '已读出' : QC_BADGE[it.qc.level][1]}</span> : <span className="tiny muted">检查中…</span>}
              </div>
              {(it.qc?.problems || []).map((p) => (
                <div key={p.rule} className="tiny" style={{ color: p.level === 'red' ? 'var(--danger)' : 'var(--warn)' }}>{p.message}</div>
              ))}
              {it.doc ? (
                <details className="tiny">
                  <summary>看读出来的文字</summary>
                  <SourceText text={it.doc.pages.join('\n\n')} style={{ maxHeight: 240, overflow: 'auto' }} />
                </details>
              ) : null}
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <button className="btn ghost sm" disabled={Boolean(busy) || i === 0} onClick={() => move(i, -1)} aria-label="上移">↑</button>
                <button className="btn ghost sm" disabled={Boolean(busy) || i === items.length - 1} onClick={() => move(i, 1)} aria-label="下移">↓</button>
                {it.doc ? null : (
                  <label className={`btn ghost sm${busy ? ' disabled' : ''}`}>重拍
                    <input type="file" accept="image/*" className="visually-hidden" data-testid="import-retake"
                      onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; retake(it.key, f); }} />
                  </label>
                )}
                <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => remove(it.key)}>去掉</button>
              </div>
            </div>
          </div>
          );
        })}

        {wordTotal ? (
          <div className="import-words stack" data-testid="import-words">
            <strong>认出了单词表：{wordLists.length} 组，共 {wordTotal} 个单词</strong>
            <WordLists lists={wordLists} />
            {justWords ? <p className="small" style={{ margin: 0 }}>这份资料只有单词，不用 AI，导进来就能在「背单词」里背。</p> : (
              <div className="words-scope" role="radiogroup" aria-label="要导入什么">
                {[['both', '单词和题目都要', '单词直接认，别的内容交给 AI 拆题'],
                  ['only', '只要单词', photoCount ? '识别完照片，只留单词，不拆题' : '不用 AI、不花钱，马上就好']].map(([v, name, note]) => (
                    <label key={v} className={`words-scope-item${words === v ? ' on' : ''}`}>
                      <input type="radio" name="imp-words" checked={words === v} disabled={Boolean(busy)} data-testid={`import-words-${v}`} onChange={() => setWordsPick(v)} />
                      <span><strong>{name}</strong><br /><span className="small muted">{note}</span></span>
                    </label>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <p className="small" data-testid="import-estimate">
          共 <strong>{total}</strong> 页；{photoCount ? <>识别预计 {est == null ? '花费未知（「图片解析 AI」没填单价）' : `约 ${est.toFixed(2)} 元`}</> : free ? '只要单词，不花钱' : '文档不用识别'}
          {cfg?.budget ? `；本月已花 ${cfg.budget.spent} 元${cfg.budget.budget != null ? ` / 上限 ${cfg.budget.budget} 元` : ''}` : ''}
        </p>
        {problems.length && !busy ? <p className="small" style={{ color: 'var(--warn)', margin: 0 }} data-testid="import-problems">还差：{problems.join('；')}</p> : null}
        {busy ? <p className="small" data-testid="import-busy">{busy}</p> : null}
        <div className="sticky-actions">
          <button className="btn" data-testid="import-start" disabled={Boolean(busy) || problems.length > 0 || (photoCount > 0 && !cfg?.provider)} onClick={start}>
            {busy ? '上传中…' : photoCount ? '开始识别' : free ? `导入这 ${wordTotal} 个单词` : '开始拆题'}
          </button>
        </div>
      </div>

      {jobs.length ? (
        <div className="card card-pad" style={{ marginTop: 16 }}>
          <h2 style={{ fontSize: 15, marginTop: 0 }}>最近的导入</h2>
          <div className="stack">
            {jobs.map((j) => (
              <Link key={j.job_id} to={`/admin/import/${j.job_id}`} className="small" data-testid="import-job-link" style={{ display: 'block', overflowWrap: 'anywhere' }}>
                {formatBeijing(j.created_at)} · {j.subject_name} · {j.title} · <span className="badge gray">{j.status}</span> · {j.pages_done}/{j.page_count} 页 · {yuan(j.cost_yuan)}
              </Link>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}

export function ImportJob() {
  const { jobId } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [pageIdx, setPageIdx] = useState(0);
  const [busy, setBusy] = useState('');
  const [committed, setCommitted] = useState(null);
  // 刷新进度时网络断了：页面上的内容照旧（是上一次的），写一行"正在重连"，接着刷——不当成出错。
  // 以前一次没刷到就停了（下一次刷新挂在 data 变化上，没刷到 data 就不变），页面停在"Failed to fetch"不动了
  const [stale, setStale] = useState('');
  const [retryTick, setRetryTick] = useState(0);
  // 最近一次刷到的数据：逐题核对里"改好了"之后要按改完的样子判断还剩哪几处（闭包里的 data 是改之前的）
  const latest = useRef(null);
  const navigate = useNavigate();

  const load = () => get(`/admin/import/jobs/${jobId}`).then((d) => { latest.current = d; setData(d); setStale(''); return d; }).catch((e) => {
    if (e.code === 'network' || e.code === 'gateway') { setStale(e.message); setRetryTick((n) => n + 1); } else setError(e.message);
  });
  useEffect(() => { load(); }, [jobId]);
  // 排队识别、拆题时每 5 秒看一次进度（后台在跑，关了页面也继续）；网络断了 10 秒后再看（第一次就没打开的也一样）
  useEffect(() => {
    const polling = data && BUSY.includes(data.job.status);
    if (!polling && !stale) return undefined;
    const t = setTimeout(load, stale ? 10000 : 5000);
    return () => clearTimeout(t);
  }, [data, retryTick]);

  const pages = data?.pages || [];
  const issues = data?.issues || [];
  const pending = (p) => issues.filter((i) => !i.resolved && i.pageNo === p.pageNo);
  const shown = useMemo(() => (onlyIssues ? pages.filter((p) => pending(p).length) : pages), [data, onlyIssues]);
  const cur = shown[Math.min(pageIdx, Math.max(0, shown.length - 1))];

  // 做成了再刷新页面数据。刷新没刷到不算这一下没做成（以前两件事一起报"Failed to fetch"，
  // 存上了也像没存上）；出错时说清是哪一步
  async function act(label, fn) {
    setError(''); setMsg(''); setBusy(label);
    let r;
    try { r = await fn(); } catch (e) { setError(`${label}没成功：${e.message}`); setBusy(''); return null; }
    try { await load(); } finally { setBusy(''); }
    return r;
  }

  if (error && !data) return <Alert>{error}</Alert>;
  if (!data) return stale ? <p className="small muted" data-testid="import-stale">{stale}（10 秒后自动再连）</p> : <Loading />;
  const { job, progress } = data;
  const left = progress.queued;
  return (
    <>
      <PageHead title={job.title} desc={`${job.subjectName} · AI 拆题导入`} />
      <p className="small"><Link to="/admin/import/new">← 导入资料</Link></p>
      {error ? <div style={{ marginBottom: 12 }}><Alert>{error}</Alert></div> : null}
      {stale ? <p className="small muted" data-testid="import-stale" style={{ margin: '0 0 12px' }}>刷新进度没连上，正在重连…（下面是上一次刷到的）</p> : null}
      {msg ? <div style={{ marginBottom: 12 }}><Alert kind="success">{msg}</Alert></div> : null}

      <div className="card card-pad" data-testid="import-progress" style={{ marginBottom: 12 }}>
        <div className="spread">
          <span><span className="badge info" data-testid="import-status">{job.status}</span></span>
          <span className="small muted">已花 {yuan(job.costYuan)}{job.estCostYuan != null ? `（预计 ${yuan(job.estCostYuan)}）` : ''}</span>
        </div>
        <p className="small" style={{ margin: '8px 0 0' }}>
          已识别 {progress.recognized} / 共 {progress.total} 页{progress.failed ? ` · 失败 ${progress.failed} 页` : ''}
          {BUSY.includes(job.status) ? (job.status === '拆题中' ? ' · 正在拆题…' : ` · 预计还要 ${Math.max(1, Math.ceil(left / 4))} 分钟左右`) : ''}
        </p>
        {data.split && ['拆题中', '失败'].includes(job.status) ? <SplitProgress split={data.split} failed={job.status === '失败'} /> : null}
        {BUSY.includes(job.status) ? <p className="tiny muted" style={{ margin: '4px 0 0' }}>后台排队识别，关了页面也会继续；识别完照片立刻删掉。</p> : null}
        {job.status === '失败' ? (
          <>
            <p className="small" style={{ color: 'var(--danger)' }}>{job.error}</p>
            <button className="btn sm" data-testid="resplit" disabled={Boolean(busy)} onClick={() => act('重新拆题', () => post(`/admin/import/jobs/${jobId}/resplit`))}>
              {data.split?.failed && data.split.done ? `重新拆题（只拆没拆成的 ${data.split.total - data.split.done} 批）` : '重新拆题'}
            </button>
          </>
        ) : null}
        {job.status === '已入库' || committed ? (
          <p className="small row" data-testid="import-done" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span>已入库。</span>
            <Link className="btn sm" to={`/admin/bank/${committed?.examId || job.examId}/answers?from=import`} data-testid="import-go-answers">去核答案</Link>
            <Link to={`/admin/bank/${committed?.examId || job.examId}`}>去校对页</Link>
          </p>
        ) : null}
        {!['已入库', '已放弃'].includes(job.status) ? (
          <button className="btn ghost sm" style={{ marginTop: 8 }} disabled={Boolean(busy)}
            onClick={() => confirm('放弃这次导入？排队的照片会一并删掉。') && act('放弃', () => post(`/admin/import/jobs/${jobId}/abandon`))}>放弃这次导入</button>
        ) : null}
      </div>

      {job.status === '待核对' && data.draft ? (
        <Review data={data} jobId={jobId} cur={cur} shown={shown} pageIdx={Math.min(pageIdx, Math.max(0, shown.length - 1))}
          setPageIdx={setPageIdx} onlyIssues={onlyIssues} setOnlyIssues={(v) => { setOnlyIssues(v); setPageIdx(0); }}
          busy={busy} act={act} setMsg={setMsg} onCommitted={setCommitted} latestRef={latest}
          goAnswers={(examId, text) => navigate(`/admin/bank/${examId}/answers?from=import`, { state: { msg: text } })} />
      ) : null}
    </>
  );
}

// 认出来的单词表：一组一行，点开看每个词。onMark 给了（核对时）就能整组、逐个标记不要
function WordLists({ lists, stateOf, onMark, busy }) {
  const gone = (w) => (stateOf ? stateOf(w) : '');
  return (
    <div className="word-lists">
      {lists.map((l, i) => {
        const left = l.words.filter((w) => !gone(w));
        const marked = l.words.filter((w) => gone(w) === '不要');
        return (
          <details key={i} className="word-list" data-testid="word-list">
            <summary className="small">
              <span className="word-list-name">{l.title || `第 ${i + 1} 组单词`}</span>
              <span className="muted" data-testid="word-list-count">{left.length === l.words.length ? `${l.words.length} 个` : `要 ${left.length} / ${l.words.length} 个`}</span>
            </summary>
            {onMark && (left.length || marked.length) ? (
              <button className="btn ghost sm" disabled={Boolean(busy)} data-testid="word-list-drop"
                onClick={() => onMark((left.length ? left : marked).map((w) => w.id), left.length > 0)}>{left.length ? '这一组都不要' : '这一组还是要'}</button>
            ) : null}
            <ul>
              {l.words.map((w, k) => (
                <li key={w.id || k} data-testid="word-item" data-gone={gone(w) || undefined}>
                  <span><strong>{w.word}</strong>　{w.stem}{gone(w) ? <span className="muted">（{gone(w)}）</span> : null}</span>
                  {onMark && gone(w) !== '已经有了' ? <button className="btn ghost sm" disabled={Boolean(busy)} data-testid="word-drop" onClick={() => onMark([w.id], !gone(w))}>{gone(w) ? '还是要' : '不要'}</button> : null}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

// 分批拆题的进度：一批拆好就存下（关了页面、失败了都留着），没拆成的下一分钟自动再试、太长的切两半
// 原文：Word 里整段加粗的行读出来时末尾标着【加粗】（交给拆题看的记号），给人看时去掉记号、加粗显示
// hl：要标亮的行（Set，行号从 0 数）；range：只显示这几行 [from, to]（逐题核对里只给这道题那几行，前后各带两行）
function SourceText({ text, style, hl, range, testid = 'source-text' }) {
  const all = String(text || '').split('\n');
  const from = range ? Math.max(0, range[0]) : 0;
  const to = range ? Math.min(all.length - 1, range[1]) : all.length - 1;
  const lines = all.slice(from, to + 1);
  return (
    <pre className="bench-text" style={{ whiteSpace: 'pre-wrap', ...style }} data-testid={testid}>
      {lines.map((ln, k) => {
        const i = from + k;
        const m = ln.match(/^(.*?)\s*【加粗】\s*$/);
        const body = m ? <strong>{m[1]}</strong> : ln;
        return <span key={i}>{hl?.has(i) ? <mark className="src-hl" data-testid="source-hl">{body}</mark> : body}{k < lines.length - 1 ? '\n' : ''}</span>;
      })}
    </pre>
  );
}

const PIECE_BADGE = { 已拆: 'ok', 失败: 'danger', 拆题中: 'info', 待拆: 'gray' };
function SplitProgress({ split, failed }) {
  const retrying = split.pieces.filter((p) => p.status === '待拆' && p.error);
  const waiting = split.pieces.some((p) => p.busy && p.status !== '已拆' && p.status !== '失败');
  return (
    <div data-testid="split-progress" style={{ marginTop: 8 }}>
      <p className="small" style={{ margin: 0 }}>
        分 {split.total} 批交给 AI 拆，已拆好 <b data-testid="split-done">{split.done}</b> 批{split.failed ? `，${split.failed} 批没拆成` : ''}。
        {failed ? '' : '拆好的每一批都存下了，关了页面也不会丢。'}
      </p>
      {!failed && waiting ? (
        <p className="small" data-testid="split-busy" style={{ margin: '4px 0 0' }}>
          AI 服务商限流了（这个账号一分钟内用得太多）：已经自动放慢、一批一批来，等它缓过来接着拆，不用点「重新拆题」。
        </p>
      ) : null}
      {!failed && retrying.length ? (
        <p className="tiny muted" style={{ margin: '4px 0 0' }}>
          {retrying.map((p) => `${p.label}：${p.error}`).join('；')}{retrying.every((p) => p.busy) ? '' : '——会自动再试'}。
        </p>
      ) : null}
      {failed ? (
        <ul className="small" data-testid="split-pieces" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          {split.pieces.map((p, i) => (
            <li key={i} data-status={p.status}>
              {p.label} <span className={`badge ${PIECE_BADGE[p.status] || ''}`}>{p.status === '已拆' ? '已拆好' : p.status === '失败' ? '没拆成' : p.status}</span>
              {p.status !== '已拆' && p.error ? <span className="muted">　{p.error}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// 核对拆出来的题。两种看法（2026-12-21，用户："现在的这个校对过程太繁琐了……最好是一键校对。然后在校对完了这个题之后，
// 立即进入下一个题需要校对的页面"）：
//   逐题看（默认）：只出要人看的，一屏一处，「没问题」一下自动到下一处；点选项字母 = 资料答案就是它；改题目、删掉、上一题、撤销。
//   按页看：以前那种一页一页的（整页"这页没问题"、勾选几道一起删、原文整页对照）。
// 入库之后接着出答案，出完自动进第 2 步「核答案」（AnswerReview）。
function Review(props) {
  const { data, jobId, busy, act, setMsg, onCommitted, goAnswers, setPageIdx, setOnlyIssues } = props;
  const { issues, draft } = data;
  const [mode, setMode] = useState('queue');
  // 删题只是打标记（用户 2026-12-20：入库时统一删，之前随时能撤销）
  const marked = new Set(draft.deleted || []);
  // 题库里（或者这份资料前面）已经有的题：入库时不加，也不用核对；想加的在名单里点「还是要加」
  const dups = data.duplicates || [];
  const dupOf = new Map(dups.flatMap((d) => d.ids.map((id) => [id, d])));
  const excluded = new Set(dups.filter((d) => !d.kept).flatMap((d) => d.ids));
  const keepQ = (ids, keep) => act(keep ? '留下这道题' : '不加这道题', () => postIdempotent(`/admin/import/jobs/${jobId}/questions/keep`, { ids, keep }));
  // 和题库里几乎一样（差一两个字，多半是拍照认错的）、答案没有不一样的：可以一起不要，不用一道道点
  const nearIds = [...new Set(issues.filter((i) => i.rule === 'dup' && i.kind === 'near' && i.sameAnswer && !i.resolved && !marked.has(i.qid)).map((i) => i.qid))];
  const resolve = (ids, resolved = true) => act(resolved ? '处理可疑处' : '撤销',
    () => postIdempotent(`/admin/import/jobs/${jobId}/issues/resolve`, resolved ? { ids } : { ids, resolved: false }));
  const markQ = (ids, deleted) => act(deleted ? '标记删除' : '撤销删除',
    () => postIdempotent(`/admin/import/jobs/${jobId}/questions/marks`, { ids, deleted }));
  // 选项不齐的选择题（拆题时模型常把选项整个丢掉）：一键从原文抄回来，不用一道道手动补
  const optionIssues = issues.filter((i) => i.rule === 'options').length;
  async function fillOptions() {
    const r = await act('找回选项', () => postIdempotent(`/admin/import/jobs/${jobId}/fill-options`));
    if (!r) return;
    setMsg(r.filled
      ? `从原文找回了 ${r.filled} 道题的选项${r.missing ? `；还有 ${r.missing} 道在原文里没找到，请对照原文手动补` : ''}`
      : '原文里没找到这些题的选项（题干和原文对不上，或者原文里就没有 A、B、C、D），请对照下面的原文手动补');
  }
  async function retakePage(pageNo, file) {
    if (!file) return;
    const edited = draft.sections.flatMap((s) => s.questions).filter((q) => q.pageNo === pageNo && (draft.edited || {})[q.id]).length;
    if (edited && !confirm(`这一页你改过 ${edited} 道题，重拍会用新识别的结果覆盖。继续吗？`)) return;
    const qc = await assessFile(file).catch(() => null);
    if (qc?.level === 'red') { alert(`这张也不行：${qc.problems.map((p) => p.message).join('；')}`); return; }
    const image = await prepareUpload(file, UPLOAD_LONG);
    const r = await act('重拍', () => put(`/admin/import/jobs/${jobId}/pages/${pageNo}/retake`, { image }));
    if (r) setMsg(`第 ${pageNo} 张已重新排队识别，识别完会替换这一页的题`);
  }
  async function commit() {
    if (marked.size && !confirm(`入库时会删掉标记的 ${marked.size} 道题，删了就找不回来了。继续吗？`)) return;
    const r = await act('入库', () => post(`/admin/import/jobs/${jobId}/commit`));
    if (!r) return;
    onCommitted(r);
    const notes = [r.deleted ? `删掉了标记的 ${r.deleted} 道` : '', r.duplicates ? `${r.duplicates} 道已经有了、没有重复加` : ''].filter(Boolean);
    const done = `已入库 ${r.words === r.questions ? `${r.words} 个单词` : `${r.questions} 道题`}${notes.length ? `（${notes.join('；')}）` : ''}`;
    if (!r.toAnswer) { goAnswers(r.examId, `${done}。答案就是资料上的英文，点下面的大按钮全部确认并发布，就能背了。`); return; }
    setMsg(`${done}，正在生成答案和解析…`);
    // 一批 20 道，一批一批出到完（一百多道一次出不完，见 lib/ai-answers.js）；每出完一批报一次进度
    try {
      const a = await generateAllAnswers(r.examId, {
        onProgress: (p) => setMsg(`${done}，正在生成答案和解析…（已做 ${p.attempted} 道，还剩 ${p.remaining} 道）`),
      });
      const text = `${done}；AI 生成了 ${a.generated} / ${a.attempted} 道的答案和解析（待你核对）` +
        `${a.withMaterialAnswer ? `，其中 ${a.withMaterialAnswer} 道按资料上的答案出` : ''}。`;
      // 中途停了：留在这里说清楚（「去核答案」在上面）；出完了：直接进第 2 步核答案
      if (a.interrupted) setMsg(`${text}还剩 ${a.remaining} 道没做：${a.interrupted}`);
      else goAnswers(r.examId, text);
    } catch (e) {
      setMsg(`${done}；生成答案这一步没成功（${e.message}）。题已经在题库里了，可以去核答案、或在校对页逐题填答案。`);
    }
  }
  // 加多选题型之前拆好的草稿：大题名写着多选、资料答案有几个字母的，都还按单选放着。一下改过来（和拆题时是同一套认法）
  const manyIssues = useMemo(() => {
    const copy = structuredClone(draft.sections);
    settleChoiceTypes(copy, data.types);
    const now = new Map(draft.sections.flatMap((s) => s.questions.map((q) => [q.id, q.questionType])));
    return copy.flatMap((s) => s.questions).filter((q) => !marked.has(q.id) && !excluded.has(q.id) && now.get(q.id) !== q.questionType).length;
  }, [data]);
  async function settleChoices() {
    const r = await act('改题型', () => postIdempotent(`/admin/import/jobs/${jobId}/settle-choices`));
    if (r) setMsg(`${r.changed} 道选择题的题型改好了（单选 / 多选）`);
  }
  // 单词表：答案就是资料上的英文，不用逐个核对，收着列出来，想看点开
  const wordSecs = draft.sections.filter((s) => s.words && s.questions.length);
  const live = draft.sections.flatMap((s) => s.questions.map((q) => ({ q, word: isListedWord(s, q) }))).filter(({ q }) => !marked.has(q.id) && !excluded.has(q.id));
  const wordCount = live.filter((x) => x.word).length;
  const headFixes = (
    <>
      {wordSecs.length ? (
        <div data-testid="review-words" style={{ marginTop: 8 }}>
          <p className="small" style={{ margin: 0 }}>
            <strong>单词表 {wordSecs.length} 组，要加 {wordCount} 个单词</strong>：答案就是资料上的英文，不用一个个核。
            {draft.wordsRepeated ? `资料里重复的 ${draft.wordsRepeated} 个只留了一份。` : ''}
            {data.wordsElsewhere ? `有 ${data.wordsElsewhere} 个题库里别处也考过，为了每一组完整，照样加。` : ''}
          </p>
          <WordLists busy={busy} onMark={markQ}
            lists={wordSecs.map((s) => ({ title: s.title, words: s.questions.map((q) => ({ id: q.id, word: q.answer || '（没写英文）', stem: q.stem })) }))}
            stateOf={(w) => (marked.has(w.id) ? '不要' : excluded.has(w.id) ? '已经有了' : '')} />
        </div>
      ) : null}
      <Duplicates dups={dups} sections={draft.sections} busy={busy} keepQ={keepQ} />
      {nearIds.length > 1 ? (
        <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }} data-testid="near-row">
          <span className="small">{nearIds.length} 道和题库里的几乎一样，只差一两个字（多半是拍照认错的）</span>
          <button className="btn" data-testid="near-drop" disabled={Boolean(busy)} onClick={() => markQ(nearIds, true)}>这 {nearIds.length} 道都不要</button>
        </div>
      ) : null}
      {optionIssues ? (
        <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }} data-testid="fill-options-row">
          <span className="small">{optionIssues} 道选择题的选项不齐</span>
          <button className="btn" data-testid="fill-options" disabled={Boolean(busy)} onClick={fillOptions}>从原文找回选项</button>
        </div>
      ) : null}
      {manyIssues ? (
        <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }} data-testid="settle-choices-row">
          <span className="small">{manyIssues} 道选择题的题型和资料对不上（写着多选、或者答案有几个字母）</span>
          <button className="btn" data-testid="settle-choices" disabled={Boolean(busy)} onClick={settleChoices}>都按资料改题型</button>
        </div>
      ) : null}
    </>
  );
  const shared = { wordCount, liveCount: live.length, marked, excluded, dupOf, keepQ, resolve, markQ, headFixes, retakePage, commit };
  const toPages = (pageNo) => {
    if (pageNo != null) {
      setOnlyIssues(false);
      setPageIdx(Math.max(0, data.pages.findIndex((p) => p.pageNo === pageNo)));
    }
    setMode('pages');
  };
  return mode === 'queue'
    ? <QueueReview {...props} {...shared} toPages={toPages} />
    : <PageReview {...props} {...shared} toQueue={() => setMode('queue')} />;
}

// 题库里已经有的题（2026-12-22，用户："如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）：
// 说有几道、和哪一道一样；名单收着，点开能看、能说"还是要加"
function dupPlace(d) {
  if (d.where !== 'bank') return `和这份资料里${d.no != null ? `第 ${d.no} 题` : '另一道'}一样`;
  return d.passage ? `和《${d.label}》里的一样` : `和《${d.label}》第 ${d.no} 题一样`;
}
function Duplicates({ dups, sections, busy, keepQ }) {
  if (!dups.length) return null;
  const noOf = new Map(sections.flatMap((s) => s.questions.map((q) => [q.id, q.no])));
  const count = (list) => list.reduce((n, d) => n + d.ids.length, 0);
  const out = count(dups.filter((d) => !d.kept));
  const kept = count(dups.filter((d) => d.kept));
  return (
    <div data-testid="dup-row" style={{ marginTop: 8 }}>
      <span className="small" data-testid="dup-summary">
        {out ? `${out} 道已经有了（题目、答案都一样），入库时不再加，也不用核对` : '重复的题都说了还是要加'}
        {out && kept ? `；另外 ${kept} 道说了还是要加` : ''}
      </span>
      <details className="dup-list" data-testid="dup-list">
        <summary className="small">看看是哪些</summary>
        <ul>
          {dups.map((d) => (
            <li key={d.ids[0]} data-testid="dup-item" data-kept={d.kept ? 1 : undefined}>
              <div className="small" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                {d.passage ? `一篇原文和它的 ${d.ids.length} 道题` : `第 ${noOf.get(d.ids[0]) ?? '?'} 题`} · {d.stem}
                <div className="tiny muted">
                  {dupPlace(d)}{d.noAnswer ? '（这份资料没写答案，按题目认的）' : ''}
                  {d.examId ? <>　<Link to={`/admin/bank/${d.examId}?q=${d.questionId}`} target="_blank" rel="noreferrer">看那一道</Link></> : null}
                </div>
              </div>
              <button className="btn ghost" disabled={Boolean(busy)} data-testid="dup-keep" onClick={() => keepQ(d.ids, !d.kept)}>{d.kept ? '不加了' : '还是要加'}</button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

const placeName = (p) => (p ? `第 ${p.pageNo} ${p.source ? '段' : '张'}` : '');
function itemName(it) {
  if (it.kind === 'q') return `第 ${it.q.no ?? '?'} 题`;
  if (it.kind === 'page') return placeName(it.page);
  return '整份资料的这一处';
}

function QueueReview({ data, jobId, busy, act, latestRef, wordCount, liveCount, marked, excluded, resolve, markQ, headFixes, retakePage, commit, toPages }) {
  const { draft, types, pages } = data;
  const queue = useMemo(() => buildQueue(data), [data]);
  const byKey = useMemo(() => new Map(queue.map((it) => [it.key, it])), [queue]);
  const [curKey, setCurKey] = useState(() => pickPending(queue));
  const [nav, setNav] = useState(null);       // 做完一下之后按这个顺序找下一处（等刷新完的数据）
  const [trail, setTrail] = useState([]);     // 处理过的，「上一题」往回走
  const [undo, setUndo] = useState(null);     // { text, key, run }
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState('');
  const [wide, setWide] = useState(false);    // 原文看整页
  const top = useRef(null);
  useEffect(() => {
    if (!nav) return;
    setCurKey(pickPending(queue, nav));
    setNav(null);
  }, [queue, nav]);

  // 标记删除了的题不在队列里了（没有可疑处了），「上一题」、撤销回到它时照样显示
  const markedItem = (key) => {
    const id = key?.startsWith('q:') ? key.slice(2) : null;
    if (!id || !marked.has(id)) return null;
    for (const s of draft.sections) {
      const q = s.questions.find((x) => x.id === id);
      if (q) return { key, kind: 'q', q, issues: [], pending: false, markedGone: true };
    }
    return null;
  };
  const cur = (curKey && (byKey.get(curKey) || markedItem(curKey))) || byKey.get(pickPending(queue)) || null;
  const typeIssue = cur?.issues.some((i) => i.rule === 'type' && !i.resolved);
  useEffect(() => {
    setEditing(Boolean(typeIssue));   // 题型不对点没问题消不掉，直接把编辑框打开
    setNote(''); setWide(false);
    const r = top.current?.getBoundingClientRect();
    if (r && r.top < 0) top.current.scrollIntoView({ block: 'start' });
  }, [cur?.key]);

  // 原文里这道题是哪几行（拆题、找回选项用的同一个定位：worker/src/lib/import-options.js）
  const [loc, setLoc] = useState(null);
  useEffect(() => {
    let live = true;
    import('../../../../worker/src/lib/import-options.js').then((m) => { if (live) setLoc(m); })
      .catch((e) => console.warn('原文定位没加载上，原文整页显示', e));
    return () => { live = false; };
  }, []);
  const lineMap = useMemo(() => (loc ? sourceLines(loc.sourceLocator(pages), draft) : null), [loc, data]);

  const latestItem = (key) => (latestRef.current ? buildQueue(latestRef.current).find((x) => x.key === key) : null);
  function handled(it, text, run) {
    setTrail((t) => [...t.filter((k) => k !== it.key), it.key]);
    setUndo(run ? { text, key: it.key, run } : null);
  }
  // 没问题：这一屏的可疑处都点掉，到下一处
  async function ok(it) {
    const next = keysAfter(queue, it.key);
    const ids = openIds(it);
    if (ids.length) {
      if (!(await resolve(ids))) return;
      handled(it, `${itemName(it)}：没问题`, () => resolve(ids, false));
    }
    setNav(next);
  }
  // 点选项字母：资料答案就是它（和现在的一样就是"没问题"），到下一题
  // （多选题是选好的几个字母；单选 / 多选认错了的，换成的题型一起存）
  async function choose(it, letters, newType) {
    const prev = it.q.answer ?? null;
    if (!newType && String(prev || '').trim().toUpperCase() === letters) return ok(it);
    const next = keysAfter(queue, it.key);
    const path = `/admin/import/jobs/${jobId}/questions/${it.q.id}`;
    const undoBody = { answer: prev, ...(newType ? { questionType: it.q.questionType } : {}) };
    if (!(await act('改答案', () => patch(path, { answer: letters || null, ...(newType ? { questionType: newType } : {}) })))) return;
    const fresh = latestItem(it.key);
    const ids = fresh ? openIds(fresh) : [];
    if (ids.length && !(await resolve(ids))) return;
    const typeName = newType && types.find((t) => t.code === newType)?.name;
    handled(it, `${itemName(it)}：${typeName ? `改成「${typeName}」，` : ''}资料答案${letters ? `是 ${letters}` : '清空了，入库后交给 AI 出'}`, async () => {
      if (!(await act('撤销', () => patch(path, undoBody)))) return null;
      return ids.length ? resolve(ids, false) : true;
    });
    setNav(next);
  }
  // 改题目保存了：模型自己说拿不准的那几条算看过了；体检查出来的（跳号、选项不齐、题型……）按改完的样子重新查过，
  // 改好了自然就没了，还在的留在这一屏上让人看（不替人点掉——比如答案改成了选项里没有的字母）
  async function saved(it) {
    const next = keysAfter(queue, it.key);
    const fresh = latestItem(it.key);
    const ids = fresh ? fresh.issues.filter((i) => !i.resolved && i.rule === 'doubt').map((i) => i.id) : [];
    if (ids.length && !(await resolve(ids))) return;
    const left = fresh ? fresh.issues.filter((i) => !i.resolved && !ids.includes(i.id)).length : 0;
    if (left) {
      setEditing(false);
      setNote(`存上了。还有 ${left} 处没解决（见上面）：改了还不对就再改，没问题就点「没问题」`);
      return;
    }
    handled(it, `${itemName(it)}：改好了`, ids.length ? () => resolve(ids, false) : null);
    setNav(next);
  }
  async function del(it) {
    const next = keysAfter(queue, it.key);
    if (!(await markQ([it.q.id], true))) return;
    handled(it, `${itemName(it)}：标记删除（入库时删掉）`, () => markQ([it.q.id], false));
    setNav(next);
  }
  async function reopen(it) {
    const ids = resolvedIds(it);
    if (ids.length && (await resolve(ids, false))) setCurKey(it.key);
  }
  async function runUndo() {
    const u = undo;
    if (!u) return;
    setUndo(null);
    if (await u.run()) setCurKey(u.key);
  }
  const backKey = [...trail].reverse().find((k) => k !== cur?.key);
  function back() {
    if (!backKey) return;
    setTrail((t) => t.slice(0, t.lastIndexOf(backKey)));
    setCurKey(backKey);
  }

  const choice = cur?.kind === 'q' && !cur.markedGone && (cur.q.options || []).length > 0
    && types.find((t) => t.code === cur.q.questionType)?.widget === 'choice';
  const pick = useChoicePick({
    id: choice ? `${cur.key}|${cur.q.questionType}|${cur.q.answer}` : '', options: choice ? cur.q.options : null,
    answer: choice ? cur.q.answer : null, many: choice && isManyShape(types.find((t) => t.code === cur.q.questionType)), types,
  });
  // 大按钮：多选题选的几个字母（或者题型）和现在存的不一样，按下去就是"资料答案是它"；一样的就是"没问题"
  const mine = choice && (pick.many || pick.newType)
    && (pick.newType || pick.sel !== String(cur.q.answer || '').trim().toUpperCase());
  const mainRun = () => (mine ? choose(cur, pick.sel, pick.newType) : ok(cur));

  // 键盘（电脑上）：Enter 没问题、A–H 选答案、← 上一题。在输入框里打字时不管
  const keys = useRef(null);
  keys.current = { cur, busy, editing, mainRun, choose, back, pick, choice };
  useEffect(() => {
    const onKey = (e) => {
      const k = keys.current;
      if (!k?.cur || k.busy || k.editing || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const tag = e.target?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || e.target?.isContentEditable) return;
      if (e.key === 'Enter') {
        // 焦点在按钮上：让按钮自己响应；多选题刚点过的选项除外（选好了按 Enter 就是要确认）
        if (['BUTTON', 'A', 'SUMMARY', 'LABEL'].includes(tag) && !(k.choice && k.pick.many && e.target?.dataset?.letter)) return;
        e.preventDefault(); k.mainRun();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault(); k.back();
      } else if (/^[a-h]$/i.test(e.key) && k.choice && k.pick.letters.includes(e.key.toUpperCase())) {
        e.preventDefault();
        const L = e.key.toUpperCase();
        if (k.pick.many) k.pick.toggle(L); else k.choose(k.cur, L, k.pick.newType);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const { left, done, total } = progressOf(queue);
  const curPage = cur?.kind === 'q' ? pages.find((p) => p.pageNo === cur.q.pageNo) : cur?.page;
  const lines = cur?.kind === 'q' ? lineMap?.get(cur.q.id) : null;
  const srcPage = lines ? pages.find((p) => p.pageNo === lines.pageNo) : curPage;
  const open = cur ? cur.issues.filter((i) => !i.resolved) : [];
  const seen = cur ? cur.issues.filter((i) => i.resolved) : [];

  return (
    <div data-testid="import-review" data-mode="queue">
      <div className="card card-pad" style={{ marginBottom: 12 }} data-testid="queue-head">
        <div className="spread">
          <strong className="small" data-testid="queue-progress">{left ? `还剩 ${left} 处要看` : '要看的都看完了'} · 已看 {done}</strong>
          <button className="btn ghost sm" onClick={() => toPages(curPage?.pageNo)} data-testid="review-mode-pages">按页看</button>
        </div>
        <div className="queue-bar" aria-hidden="true"><span style={{ width: `${total ? Math.round((done / total) * 100) : 100}%` }} /></div>
        {headFixes}
        {marked.size ? (
          <div className="row small" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }} data-testid="review-marked-total">
            <span>已标记删除 {marked.size} 道，入库时删掉</span>
            <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => markQ([...marked], false)} data-testid="review-undelete-all">全部撤销</button>
          </div>
        ) : null}
        <p className="tiny muted queue-keys" style={{ margin: '6px 0 0' }}>键盘：Enter 没问题 · 字母键选答案（多选题是选上 / 取消） · ← 上一题</p>
      </div>

      {undo ? (
        <div className="queue-toast" data-testid="queue-toast">
          <span className="small" style={{ flex: 1, minWidth: 0 }}>{undo.text}</span>
          <button className="btn ghost sm" disabled={Boolean(busy)} onClick={runUndo} data-testid="queue-undo">撤销</button>
        </div>
      ) : null}

      {!cur ? (
        <div className="card card-pad stack" data-testid="queue-end" ref={top}>
          <strong>{liveCount ? '题面都看完了' : '没有要加的题'}</strong>
          {liveCount ? (
            <p className="small" style={{ margin: 0 }}>
              {wordCount === liveCount ? `共 ${wordCount} 个单词` : `共 ${liveCount} 道题${wordCount ? `（其中 ${wordCount} 个单词）` : ''}`}{marked.size ? `（标记删除的 ${marked.size} 道入库时删掉）` : ''}{excluded.size ? `；${excluded.size} 道已经有了，不再加` : ''}。
              {wordCount === liveCount ? '下一步：入库，再点一下全部确认并发布，就能在「背单词」里背了。'
                : `下一步：入库，AI 给每道题出答案和解析（资料上有答案的按资料${wordCount ? '，单词不用出' : ''}），出完自动进第 2 步「核答案」。`}
            </p>
          ) : (
            <p className="small" style={{ margin: 0 }} data-testid="queue-nothing">
              {excluded.size ? `这份资料里的题，题库里都已经有了（${excluded.size} 道${marked.size ? `，另外标记删除了 ${marked.size} 道` : ''}）。` : `题都标记删除了（${marked.size} 道）。`}
              不用入库了，点上面的「放弃这次导入」就行；要加的话，点「看看是哪些」、在那道题旁边点「还是要加」。
            </p>
          )}
          {data.pendingIssues ? <p className="small" style={{ color: 'var(--danger)', margin: 0 }}>还有 {data.pendingIssues} 处可疑没处理，处理完才能入库（点「按页看」找）。</p> : null}
          {liveCount ? (
            <div className="answer-actions">
              <button className="btn big" data-testid="queue-commit" disabled={Boolean(busy) || data.pendingIssues > 0} onClick={commit}>{wordCount === liveCount ? `入库 ${wordCount} 个单词` : '入库并出答案'}</button>
            </div>
          ) : null}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn ghost sm" disabled={!backKey || Boolean(busy)} onClick={back} data-testid="queue-back">上一题</button>
          </div>
        </div>
      ) : (
        <div className="card card-pad stack queue-card" data-testid="queue-card" data-kind={cur.kind} data-key={cur.key} ref={top} style={{ scrollMarginTop: 12 }}>
          <div className="spread">
            <strong data-testid="queue-title">
              {itemName(cur)}
              {cur.kind === 'q' ? ` · ${types.find((t) => t.code === cur.q.questionType)?.name || cur.q.questionType}${curPage ? ` · 出自${placeName(curPage)}` : ''}` : ''}
              {cur.kind === 'page' && cur.page.source ? ` · ${DOC_NAME[cur.page.source.kind] || '文档'}「${cur.page.source.filename}」第 ${cur.page.source.part}/${cur.page.source.parts} 段` : ''}
              {cur.kind === 'page' && !cur.page.source && cur.page.printedPage ? `（书上第 ${cur.page.printedPage} 页）` : ''}
            </strong>
            {cur.markedGone ? <span className="badge gray">已标记删除</span> : !cur.pending ? <span className="badge ok" data-testid="queue-done-badge">已看过</span> : null}
          </div>
          {open.map((i) => <div key={i.id} className={`import-issue ${i.level}`} data-testid="queue-reason"><span className="small" style={{ overflowWrap: 'anywhere' }}>⚠ {i.message}{i.bank ? <>　<Link to={`/admin/bank/${i.bank.examId}?q=${i.bank.questionId}`} target="_blank" rel="noreferrer" data-testid="queue-bank-link">看题库里那道</Link></> : null}</span></div>)}
          {seen.length ? <div className="tiny muted" data-testid="queue-seen">看过的：{seen.map((i) => i.message).join('；')}</div> : null}
          {note ? <p className="small" style={{ margin: 0, color: 'var(--warn-dark, #8a5a00)' }} data-testid="queue-note">{note}</p> : null}

          {cur.kind === 'q' ? (
            <>
              <div className="queue-stem" data-testid="queue-stem">{cur.q.stem || '（题干是空的）'}</div>
              {choice ? (
                <>
                  <div className="tiny muted">{pick.many
                    ? `多选题${cur.q.answer ? `，资料答案：${cur.q.answer}` : '，资料上没有答案'}。点选项选上 / 取消，选好了按下面的大按钮；不知道就都不选，入库后交给 AI 出`
                    : cur.q.answer ? `资料答案：${cur.q.answer}。点一个选项 = 资料答案就是它，自动下一题` : '资料上没有答案：点一个选项当资料答案；不知道就点「没问题」，入库后交给 AI 出'}</div>
                  <ChoicePick pick={pick} options={cur.q.options} disabled={Boolean(busy)} testid="queue"
                    onChoose={(L) => choose(cur, L, pick.newType)} />
                </>
              ) : (
                <>
                  {(cur.q.options || []).length ? <div className="stack" style={{ gap: 6 }}>{cur.q.options.map((o, k) => <div key={k} className="answer-opt">{o}</div>)}</div> : null}
                  <div>
                    <div className="tiny muted">资料答案</div>
                    <div className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-testid="queue-answer">{cur.q.answer || '（资料上没有，入库后交给 AI 出）'}</div>
                  </div>
                </>
              )}
              {cur.q.handwrittenAnswer || cur.q.handwrittenStruck ? <div className="tiny muted" data-testid="queue-handwritten">{handwritingLine(cur.q)}</div> : null}
              {srcPage?.text ? (
                <details data-testid="queue-source">
                  <summary className="small">原文（{lines ? `这道题在${placeName(srcPage)}的那几行，标亮了` : `${placeName(srcPage)}整页，没找到这道题在哪`}）</summary>
                  <SourceText text={srcPage.text} testid="queue-source-text" style={{ maxHeight: 360, overflow: 'auto' }}
                    hl={lines ? new Set(Array.from({ length: lines.to - lines.from + 1 }, (_, k) => lines.from + k)) : null}
                    range={lines && !wide ? [lines.from - 2, lines.to + 2] : null} />
                  {lines ? <button className="btn ghost sm" onClick={() => setWide(!wide)} data-testid="queue-source-wide">{wide ? '只看这几行' : '看整页'}</button> : null}
                </details>
              ) : null}
              {editing && !cur.markedGone ? (
                <QuestionEditor key={`${cur.q.id}-${cur.q.stem}-${(cur.q.options || []).join('|')}-${cur.q.no}-${cur.q.questionType}-${cur.q.answer}-${cur.q.explanation}`}
                  q={cur.q} types={types} jobId={jobId} issues={[]} edited={(draft.edited || {})[cur.q.id]} busy={busy} act={act}
                  queueMode onSaved={() => saved(cur)} />
              ) : null}
            </>
          ) : null}

          {cur.kind === 'page' ? (
            <>
              {cur.page.status === '失败' ? <p className="small" style={{ color: 'var(--danger)', margin: 0 }}>识别失败：{cur.page.error || '没有识别出文字'}</p> : null}
              <SourceText text={cur.page.text || '（没有识别出文字）'} testid="queue-page-text" style={{ maxHeight: 360, overflow: 'auto' }}
                hl={new Set(cur.issues.filter((i) => i.line != null).map((i) => i.line))} />
              {cur.page.textAlt ? (
                <details>
                  <summary className="small">第二遍识别</summary>
                  <pre className="bench-text" style={{ whiteSpace: 'pre-wrap' }}>{cur.page.textAlt}</pre>
                </details>
              ) : null}
            </>
          ) : null}

          {cur.markedGone ? (
            <div className="answer-actions sticky">
              <button className="btn big" disabled={Boolean(busy)} data-testid="queue-unmark"
                onClick={async () => { if (await markQ([cur.q.id], false)) setCurKey(cur.key); }}>撤销删除</button>
            </div>
          ) : (
            <div className="answer-actions sticky">
              <button className="btn big" data-testid="queue-ok" disabled={Boolean(busy) || typeIssue} onClick={mainRun}
                title={typeIssue ? '题型不对，要先在下面改成这门课有的题型' : ''}>
                {mine ? `✓ ${pick.newType ? `改成${pick.many ? '多选' : '单选'}，` : ''}${pick.sel ? `资料答案 ${pick.sel}` : '资料上没有答案'}，下一题`
                  : cur.pending ? (cur.kind === 'q' ? '✓ 没问题，下一题' : '✓ 没问题，下一处') : '下一处'}
              </button>
            </div>
          )}
          <div className="row queue-more">
            {cur.kind === 'q' && !cur.markedGone ? (
              <>
                <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => setEditing(!editing)} data-testid="queue-edit">{editing ? '先不改' : '改题目'}</button>
                <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => del(cur)} data-testid="queue-delete"
                  title="只是打个标记，入库时才删；之前随时能撤销">删掉这道</button>
              </>
            ) : null}
            {cur.kind === 'page' && !cur.page.source ? (
              <label className={`btn ghost sm${busy ? ' disabled' : ''}`}>重拍这页
                <input type="file" accept="image/*" className="visually-hidden" data-testid="queue-retake"
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; retakePage(cur.page.pageNo, f); }} />
              </label>
            ) : null}
            {cur.kind === 'page' ? <button className="btn ghost sm" onClick={() => toPages(cur.page.pageNo)} data-testid="queue-to-page">按页看这页</button> : null}
            <button className="btn ghost sm" disabled={!backKey || Boolean(busy)} onClick={back} data-testid="queue-back">上一题</button>
            {!cur.pending && !cur.markedGone && resolvedIds(cur).length ? (
              <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => reopen(cur)} data-testid="queue-reopen">重新标成要看</button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function PageReview({ data, jobId, cur, shown, pageIdx, setPageIdx, onlyIssues, setOnlyIssues, busy, act, wordCount, liveCount, marked, excluded, dupOf, keepQ, resolve, markQ, headFixes, retakePage, commit, toQueue }) {
  const { issues, pendingIssues, draft, types } = data;
  // 勾选几道一起标记删除
  const [picked, setPicked] = useState(() => new Set());
  const allIds = new Set(draft.sections.flatMap((s) => s.questions.map((q) => q.id)));
  const live = (q) => !marked.has(q.id) && !excluded.has(q.id);
  const pickedNow = [...picked].filter((id) => allIds.has(id) && live({ id }));
  const togglePick = (id, on) => setPicked((old) => { const n = new Set(old); if (on) n.add(id); else n.delete(id); return n; });
  async function mark(ids, deleted) {
    const r = await markQ(ids, deleted);
    if (r && deleted) setPicked((old) => { const n = new Set(old); for (const id of ids) n.delete(id); return n; });
    return r;
  }
  // 「这页没问题」点完跳到下一页（用户 2026-12-20：以前点了页面上看不出变化，像没用）；最后一页留在原地、说还剩什么。
  // 跳到哪一页按页号记：刷新之后"只看有可疑处的页"里这一页会消失，按下标跳会跳过一页
  const pageTop = useRef(null);
  const [goNo, setGoNo] = useState(null);
  const [lastDone, setLastDone] = useState(null);
  useEffect(() => {
    if (goNo == null) return;
    const i = shown.findIndex((p) => p.pageNo === goNo);
    if (i >= 0) setPageIdx(i);
    setGoNo(null);
    pageTop.current?.scrollIntoView({ block: 'start' });
  }, [goNo, shown]);
  const goPage = (i) => { setLastDone(null); setPageIdx(i); };
  async function pageOk() {
    const at = shown.findIndex((p) => p.pageNo === cur.pageNo);
    const next = at >= 0 ? shown[at + 1] : null;
    const r = await act('这页没问题', () => postIdempotent(`/admin/import/jobs/${jobId}/pages/${cur.pageNo}/ok`));
    if (!r) return;
    if (next) { setLastDone(null); setGoNo(next.pageNo); } else setLastDone(cur.pageNo);
  }
  const intoBank = wordCount === liveCount ? '入库' : '入库并出答案';   // 全是单词：没有答案要出
  const firstIssuePage = shown.findIndex((p) => issues.some((i) => !i.resolved && i.pageNo === p.pageNo));
  const jobIssues = issues.filter((i) => i.pageNo == null || i.scope === 'job');
  const qsOn = (p) => draft.sections.flatMap((s, si) => s.questions.map((q) => ({ ...q, si, section: s }))).filter((q) => q.pageNo === p.pageNo);

  return (
    <div data-testid="import-review" data-mode="pages">
      <div className="card card-pad" style={{ marginBottom: 12 }}>
        <div className="spread">
          <strong className="small" data-testid="review-head">第 {cur ? cur.pageNo : '—'}/{data.pages.length} {cur?.source ? '段' : '张'} · 还剩 {pendingIssues} 处可疑</strong>
          <span className="row" style={{ gap: 8 }}>
            <label className="small row" style={{ gap: 6 }}>
              <input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} data-testid="review-only-issues" /> 只看有可疑处的页
            </label>
            <button className="btn ghost sm" onClick={toQueue} data-testid="review-mode-queue">逐题看</button>
          </span>
        </div>
        {jobIssues.filter((i) => !i.resolved).map((i) => (
          <IssueLine key={i.id} issue={i} busy={busy} onOk={() => resolve([i.id])} />
        ))}
        {headFixes}
        {marked.size ? (
          <div className="row small" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }} data-testid="review-marked-total">
            <span>已标记删除 {marked.size} 道，入库时删掉</span>
            <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => mark([...marked], false)} data-testid="review-undelete-all">全部撤销</button>
          </div>
        ) : null}
        <div className="row" style={{ gap: 6, marginTop: 8 }}>
          <button className="btn ghost sm" disabled={pageIdx <= 0} onClick={() => goPage(pageIdx - 1)}>上一页</button>
          <button className="btn ghost sm" disabled={pageIdx >= shown.length - 1} onClick={() => goPage(pageIdx + 1)} data-testid="review-next">下一页</button>
          <span className="tiny muted">{shown.length ? `${pageIdx + 1} / ${shown.length}${onlyIssues ? '（有可疑处的页）' : ''}` : '没有要看的页'}</span>
        </div>
      </div>

      {lastDone != null ? (
        <div className="card card-pad" data-testid="review-all-done" style={{ background: pendingIssues ? 'var(--warn-tint)' : 'var(--primary-tint)' }}>
          {pendingIssues ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="small">已经是最后一页了，还有 {pendingIssues} 处可疑没处理{firstIssuePage < 0 ? '（在上面整份资料的提示里）' : ''}，处理完才能入库。</span>
              {firstIssuePage >= 0 ? <button className="btn ghost sm" onClick={() => goPage(firstIssuePage)} data-testid="review-goto-issue">去第一处可疑</button> : null}
            </div>
          ) : (
            <span className="small">{liveCount ? `都看完了，可以入库${marked.size ? `（入库时删掉标记的 ${marked.size} 道）` : ''}。` : '都看完了，没有要加的题，点上面的「放弃这次导入」就行。'}</span>
          )}
        </div>
      ) : null}

      {cur ? (
        <div className="card card-pad stack" data-testid="review-page" ref={pageTop} style={{ scrollMarginTop: 12 }}>
          <div className="spread">
            <strong data-testid="review-page-title">{cur.source
              ? `第 ${cur.pageNo} 段 · ${DOC_NAME[cur.source.kind] || '文档'}「${cur.source.filename}」第 ${cur.source.part}/${cur.source.parts} 段`
              : `第 ${cur.pageNo} 张${cur.printedPage ? `（书上第 ${cur.printedPage} 页）` : ''}`}</strong>
            {cur.status === '失败' ? <span className="badge danger">识别失败</span> : null}
          </div>
          {issues.filter((i) => i.pageNo === cur.pageNo && !i.qid && !i.resolved && i.scope !== 'job').map((i) => (
            <IssueLine key={i.id} issue={i} busy={busy} onOk={() => resolve([i.id])} />
          ))}
          {issues.filter((i) => i.pageNo === cur.pageNo && !i.resolved).length === 0 ? <p className="small" style={{ color: 'var(--ok)', margin: 0 }} data-testid="review-clean">本页没有可疑处</p> : null}
          {qsOn(cur).some(live) ? (
            <div className="import-batch" data-testid="review-batch">
              <label className="import-pick small">
                <input type="checkbox" data-testid="review-pick-page"
                  checked={qsOn(cur).filter(live).every((q) => picked.has(q.id))}
                  onChange={(e) => { for (const q of qsOn(cur)) if (live(q)) togglePick(q.id, e.target.checked); }} />
                全选这一页
              </label>
              <span className="small" data-testid="review-picked">{pickedNow.length ? `已勾选 ${pickedNow.length} 道` : '勾选要删的题，一起标记删除'}</span>
              {pickedNow.length ? (
                <>
                  <button className="btn sm" disabled={Boolean(busy)} onClick={() => mark(pickedNow, true)} data-testid="review-delete-picked">删除勾选的 {pickedNow.length} 道</button>
                  <button className="btn ghost sm" onClick={() => setPicked(new Set())}>取消勾选</button>
                </>
              ) : null}
            </div>
          ) : null}
          {qsOn(cur).map((q) => (
            <QuestionEditor key={`${q.id}-${q.stem}-${(q.options || []).join('|')}-${q.no}-${q.questionType}-${q.answer}-${q.explanation}`} q={q} types={types} jobId={jobId}
              issues={issues.filter((i) => i.qid === q.id && !i.resolved)} edited={(draft.edited || {})[q.id]}
              busy={busy} act={act} resolve={resolve}
              dup={excluded.has(q.id) ? dupOf.get(q.id) : null} onKeep={() => keepQ(dupOf.get(q.id).ids, true)}
              marked={marked.has(q.id)} picked={picked.has(q.id)} onPick={(on) => togglePick(q.id, on)} onMark={(on) => mark([q.id], on)} />
          ))}
          {!qsOn(cur).length && cur.status !== '失败' ? <p className="small muted">这一页没有拆出题（说明、页眉之类）。</p> : null}
          <details>
            <summary className="small">{cur.source ? '看这一段的原文' : '看这一页识别出的原文'}</summary>
            <SourceText text={cur.text || '（没有识别出文字）'} />
            {cur.textAlt ? (<><div className="tiny muted">第二遍识别：</div><pre className="bench-text" style={{ whiteSpace: 'pre-wrap' }}>{cur.textAlt}</pre></>) : null}
          </details>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn sm" data-testid="review-page-ok" disabled={Boolean(busy)} onClick={pageOk}
              title={pageIdx < shown.length - 1 ? '这一页的可疑处都算看过了，接着看下一页' : '这一页的可疑处都算看过了'}>
              {pageIdx < shown.length - 1 ? '这页没问题，看下一页' : '这页没问题'}</button>
            {cur.source ? null : (
              <label className={`btn ghost sm${busy ? ' disabled' : ''}`}>这页重拍
                <input type="file" accept="image/*" className="visually-hidden" data-testid="review-retake"
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; retakePage(cur.pageNo, f); }} />
              </label>
            )}
          </div>
        </div>
      ) : null}

      <div className="sticky-actions">
        <button className="btn" data-testid="review-commit" disabled={Boolean(busy) || pendingIssues > 0 || !liveCount} onClick={commit}>
          {pendingIssues > 0 ? `入库（还剩 ${pendingIssues} 处可疑）` : !liveCount ? '没有要加的题' : marked.size ? `${intoBank}（删掉标记的 ${marked.size} 道）` : intoBank}
        </button>
      </div>
    </div>
  );
}

function IssueLine({ issue, busy, onOk }) {
  return (
    <div className={`import-issue ${issue.level}`} data-testid="review-issue">
      <span className="small" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{issue.message}</span>
      {issue.rule !== 'type' ? <button className="btn ghost sm" disabled={Boolean(busy)} onClick={onOk} data-testid="review-issue-ok">没问题</button> : null}
    </div>
  );
}

/** 核对页上"书上手写的"那一行：写的是什么、划掉了什么、用没用上（拆题时定的，lib/import-split.js 的 adoptHandAnswers）。 */
function handwritingLine(q) {
  const struck = q.handwrittenStruck ?? q.handwrittenFrom ?? null;   // handwrittenFrom：2026-12-19 那一版拆的草稿
  if (!q.handwrittenAnswer) return `书上手写的 ${struck} 都划掉了，没有可用的手写答案`;
  if (q.handwrittenUnclear) return `书上手写了 ${q.handwrittenAnswer}，都没划掉，看不出哪个算数——没当资料答案用`;
  const head = `书上手写的：${q.handwrittenAnswer}${struck ? `（划掉了 ${struck}）` : ''}`;
  if (q.answerFromHand || q.answerFromRed) return `${head}，已经当资料答案用了`;
  if (!q.answer) return `${head}（没当资料答案用）`;
  return q.answer === q.handwrittenAnswer ? `${head}，和资料上印的一样` : `${head}（资料上印着答案，先按印的）`;
}

// queueMode：逐题核对里点「改题目」打开的（可疑处、勾选、删掉在外面那张卡片上；保存叫「改好了，下一题」，存上之后 onSaved）
function QuestionEditor({ q, types, jobId, issues, edited, busy, act, resolve, marked, dup, onKeep, picked, onPick, onMark, queueMode, onSaved }) {
  const [no, setNo] = useState(q.no ?? '');
  const [type, setType] = useState(q.questionType);
  const [stem, setStem] = useState(q.stem || '');
  const [opts, setOpts] = useState((q.options || []).join('\n'));
  const [ans, setAns] = useState(q.answer || '');
  const [expl, setExpl] = useState(q.explanation || '');
  const dirty = String(no) !== String(q.no ?? '') || type !== q.questionType || stem !== (q.stem || '') || opts !== (q.options || []).join('\n')
    || ans !== (q.answer || '') || expl !== (q.explanation || '');
  const save = async () => {
    const r = await act('保存', () => patch(`/admin/import/jobs/${jobId}/questions/${q.id}`, {
      no: no === '' ? null : Number(no), questionType: type, stem, options: opts.trim() ? opts.split('\n').map((x) => x.trim()).filter(Boolean) : null,
      answer: ans.trim() || null, explanation: expl.trim() || null,
    }));
    if (r && onSaved) onSaved(r);
  };
  if (marked) {
    // 标记删除了：只留一行和"撤销"，入库时才真的删掉（可疑处也不再算它的）
    return (
      <div className="import-q marked" data-testid="review-question" data-marked="1">
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <span className="import-q-stem small">第 {q.no ?? '?'} 题 · {q.stem || '（题干是空的）'}</span>
          <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => onMark(false)} data-testid="review-undelete">撤销</button>
        </div>
        <span className="tiny">已标记删除，入库时删掉</span>
      </div>
    );
  }
  if (dup) {
    return (
      <div className="import-q marked" data-testid="review-question" data-dup="1">
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <span className="import-q-stem small">第 {q.no ?? '?'} 题 · {q.stem || '（题干是空的）'}</span>
          <button className="btn ghost sm" disabled={Boolean(busy)} onClick={onKeep} data-testid="review-dup-keep">还是要加{dup.ids.length > 1 ? `（整篇 ${dup.ids.length} 道）` : ''}</button>
        </div>
        <span className="tiny">已经有了，{dupPlace(dup)}，入库时不再加</span>
      </div>
    );
  }
  return (
    <div className={`import-q${issues.length ? ' suspect' : ''}`} data-testid="review-question">
      {issues.map((i) => <IssueLine key={i.id} issue={i} busy={busy} onOk={() => resolve([i.id])} />)}
      <div className="row" style={{ gap: 8 }}>
        {queueMode ? null : (
          <label className="import-pick" title="勾选，和别的题一起标记删除">
            <input type="checkbox" aria-label={`勾选第 ${q.no ?? '?'} 题`} checked={picked} onChange={(e) => onPick(e.target.checked)} data-testid="review-pick" />
          </label>
        )}
        <input className="input" style={{ width: 80 }} inputMode="numeric" aria-label="题号" value={no} onChange={(e) => setNo(e.target.value)} />
        <select className="input" style={{ flex: 1, minWidth: 0 }} aria-label="题型" value={type} onChange={(e) => setType(e.target.value)}>
          {types.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
          {!types.some((t) => t.code === type) ? <option value={type}>{type}（这门课没有）</option> : null}
        </select>
      </div>
      <textarea className="input" rows={2} aria-label="题干" value={stem} onChange={(e) => setStem(e.target.value)} data-testid="review-stem" />
      <textarea className="input" rows={Math.max(2, opts.split('\n').length)} aria-label="选项（一行一个）" placeholder="选项，一行一个（没有就空着）" value={opts} onChange={(e) => setOpts(e.target.value)} />
      {/* 资料上的答案、解析：拆题时读出来的，入库后出答案以它为准；资料上没有就空着，交给 AI。
          选择题是一个字母，单行框；名词解释、简答、论述、翻译的参考答案是大段文字，用多行框——
          单行框看不全，浏览器还会把换行吞掉（2026-12，用户的复习资料：论述题的答案一千多字、几十行） */}
      {types.find((t) => t.code === type)?.widget === 'choice' ? (
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <label className="tiny muted" htmlFor={`ans-${q.id}`} style={{ whiteSpace: 'nowrap' }}>资料答案</label>
          <input id={`ans-${q.id}`} className="input" style={{ flex: 1, minWidth: 0 }} value={ans} placeholder="资料上没有就空着，交给 AI"
            onChange={(e) => setAns(e.target.value)} data-testid="review-answer" />
        </div>
      ) : (
        <div>
          <label className="tiny muted" htmlFor={`ans-${q.id}`}>资料答案</label>
          <textarea id={`ans-${q.id}`} className="input" rows={Math.min(10, Math.max(2, ans.split('\n').length))} value={ans}
            placeholder="资料上的参考答案（没有就空着，交给 AI）" onChange={(e) => setAns(e.target.value)} data-testid="review-answer" />
        </div>
      )}
      {/* 书上手写的答案：没划掉的那个当资料答案用，划掉的不算（用户 2026-12-20：按划没划掉认，不按笔的颜色） */}
      {q.handwrittenAnswer || q.handwrittenStruck ? (
        <div className="tiny muted" data-testid="review-handwritten">{handwritingLine(q)}</div>
      ) : null}
      {expl || q.explanation ? (
        <textarea className="input" rows={2} aria-label="资料上的解析" placeholder="资料上的解析（没有就空着）" value={expl}
          onChange={(e) => setExpl(e.target.value)} data-testid="review-explanation" />
      ) : null}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn sm" disabled={!dirty || Boolean(busy)} onClick={save} data-testid="review-save">{queueMode ? '改好了，下一题' : '保存'}</button>
        {queueMode ? null : (
          <button className="btn ghost sm" disabled={Boolean(busy)} onClick={() => onMark(true)} data-testid="review-delete"
            title="只是打个标记，入库时才删；之前随时能撤销">删掉这道</button>
        )}
        {edited?.length ? <span className="tiny muted">改过：{edited.join('、')}</span> : null}
      </div>
    </div>
  );
}
