// 多选题的一组选项字母："B、A、D""abd" 都折成 "ABD"——先后、分隔符、大小写不算差别，多一个少一个就是不一样。
// 只做这一件事：给不给"少选得一部分分"是评分口径，不在这里（自考的规矩：多选、少选、错选都不得分）。
export function choiceSet(s) {
  return [...new Set(String(s ?? '').toUpperCase().replace(/[^A-Z]/g, ''))].sort().join('');
}
