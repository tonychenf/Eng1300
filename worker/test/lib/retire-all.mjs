// 界面测试三种宽度依次传的是同一份资料；题库里已经有的题不再加（2026-12-22）。一种宽度跑完，把它入库的那一章整章停用
//（停用了的不算"已经有了"），下一种宽度才照样是第一次传。用登录着的页面去调，不另外拿令牌。
export async function retireAll(page, examId) {
  const r = await page.evaluate(async (id) => {
    const h = { Authorization: `Bearer ${localStorage.getItem('eng1300_token')}`, 'Content-Type': 'application/json' };
    const exam = await (await fetch(`/api/admin/bank/exams/${id}`, { headers: h })).json();
    const ids = (exam.sections || []).flatMap((s) => s.questions).map((q) => q.question_id);
    const codes = await Promise.all(ids.map((q) => fetch(`/api/admin/bank/questions/${q}/retire`, { method: 'POST', headers: h, body: '{}' }).then((x) => x.status)));
    return { n: ids.length, bad: codes.filter((x) => x !== 200 && x !== 409) };
  }, examId);
  if (!r.n || r.bad.length) throw new Error(`测试自己的步骤没做到：停用 ${examId} 的 ${r.n} 道题，失败 ${r.bad.join(',') || '（一道题都没读到）'}`);
}
