import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { get } from '../../api.js';
import { Alert, Empty, Loading, PageHead, StatusBadge } from '../../components/ui.jsx';
import { recall, scrollToItem } from '../../lib/last-seen.js';

const STATUSES = ['', '待校对', '已发布'];

export default function BankList() {
  // 校对页删完内容组跳回这里，带着一句"已删除「…」"（CR-M4）。
  // 不显示的话，人看到的是列表里少了一行，分不清是删成功了还是筛选条件变了。
  const notice = useLocation().state?.notice;
  const [exams, setExams] = useState(null);
  const [courses, setCourses] = useState([]);
  // 开新课引导"核答案"那一步点过来时带着课程码
  const [params] = useSearchParams();
  const [courseCode, setCourseCode] = useState(params.get('course') || '');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    get('/courses').then((r) => setCourses(r.courses)).catch(() => {});
  }, []);

  useEffect(() => {
    const qs = new URLSearchParams();
    if (courseCode) qs.set('courseCode', courseCode);
    if (status) qs.set('status', status);
    setExams(null);
    get(`/admin/bank/exams${qs.toString() ? `?${qs}` : ''}`)
      .then((r) => setExams(r.exams))
      .catch((e) => setError(e.message));
  }, [courseCode, status]);

  // 从一章里退回来：停在刚才那一章，不从第一章重新找（用户 2026-12-22）。只在刚进来时滚一次，换筛选条件不滚
  const last = recall('chapters');
  const landed = useRef(false);
  useEffect(() => {
    if (!exams || landed.current) return;
    landed.current = true;
    if (last && !notice) scrollToItem(`[data-exam="${CSS.escape(last)}"]`);
  }, [exams]);

  return (
    <>
      <PageHead title="试卷与题库" desc="校对预解析结果，确认无误后发布整卷" />

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="row">
          <select className="input" style={{ width: 'auto', minWidth: 200 }}
            value={courseCode} onChange={(e) => setCourseCode(e.target.value)}>
            <option value="">全部课程</option>
            {courses.map((c) => (
              <option key={c.course_code} value={c.course_code}>
                {c.course_name}（{c.course_code}）
              </option>
            ))}
          </select>
          <select className="input" style={{ width: 'auto', minWidth: 140 }}
            value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUSES.map((s) => <option key={s} value={s}>{s || '全部状态'}</option>)}
          </select>
        </div>
      </div>

      <p className="small" style={{ marginBottom: 12 }}>

        <Link className="btn ghost sm" to="/admin/bank/import">上传题库</Link>
        <Link className="btn ghost sm" to="/admin/import/new" data-testid="bank-import-photos">导入资料（拍照 / Word / Excel）</Link>

      </p>

      {notice ? <div style={{ marginBottom: 12 }}><Alert kind="success">{notice}</Alert></div> : null}
      {error ? <Alert>{error}</Alert> : null}
      {!exams ? <Loading /> : exams.length === 0 ? <Empty>没有符合条件的试卷</Empty> : (
        <div className="card" style={{ overflowX: 'auto' }}>
          <table className="table responsive">
            <thead>
              <tr>
                <th>内容组</th><th>课程</th><th>题量</th><th>已确认答案</th>
                <th>缺答案</th><th>存疑</th><th>状态</th><th></th>
              </tr>
            </thead>
            <tbody>
              {exams.map((e) => (
                <tr key={e.exam_id} data-exam={e.exam_id} className={e.exam_id === last ? 'last-seen' : undefined}>
                  {/* 显示名一律走 label（§6.4.2）：生化的内容组是教材章节，没有年月。
                      拼 "{year} 年 {month} 月" 的话生化会显示成 "0 年 0 月"。 */}
                  <td data-label="内容组">{e.label || e.title}</td>
                  <td data-label="课程">{e.course_name}</td>
                  <td data-label="题量">{e.question_count}</td>
                  {/* 以前这里数的是旧校对页里手动勾的「标记为已校对」：核答案页整章确认、发布了还是 0 / 7（用户 2026-12-22）。
                      分母不算停用的，和「缺答案」同一套口径——停用一道的章节核完了也是满的 */}
                  <td data-label="已确认答案">{e.confirmed_count} / {e.confirmed_count + e.missing_answer_count}</td>
                  <td data-label="缺答案">
                    {e.missing_answer_count > 0
                      ? <span className="badge warn">{e.missing_answer_count}</span>
                      : <span className="faint">—</span>}
                  </td>
                  <td data-label="存疑">
                    {e.open_notes > 0
                      ? <span className="badge danger">{e.open_notes}</span>
                      : <span className="faint">—</span>}
                  </td>
                  <td data-label="状态"><StatusBadge status={e.status} /></td>
                  <td data-label="">
                    {/* 还有答案没确认的，默认进核答案（一屏一题、只出有疑点的）；整章平铺的校对页留着，改题面、考点用
                        （用户 2026-12-22：从这里点开的一直是旧校对页，"还是需要一个个点校对"） */}
                    <span className="row" style={{ gap: 6 }}>
                      {e.missing_answer_count > 0
                        ? <Link className="btn sm" to={`/admin/bank/${e.exam_id}/answers`} data-testid="list-answers">核答案</Link> : null}
                      <Link className="btn ghost sm" to={`/admin/bank/${e.exam_id}`} data-testid="list-bank">校对页</Link>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
