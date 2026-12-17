// Word / Excel → 一段一段的文字（src/import/doc-text.js，2026-12）。纯 node：文件在内存里现拼（test/lib/office-fixtures.mjs）。
// 导入页在浏览器里调的是同一个函数，这里证明读出来的字对、顺序对、表格拼回一行、编号还原、图的位置标出来、
// 老格式和太长的文件说清楚。
import { documentPages, documentKind, chunkLines, sheetLines, DOC_LIMITS } from '../src/import/doc-text.js';
import { makeDocx, makeXlsx, zipBytes, SAMPLE_DOCX_BODY, SAMPLE_XLSX_SHEETS } from './lib/office-fixtures.mjs';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};
const code = async (p) => { try { await p; return 'no error'; } catch (e) { return e.code; } };

console.log('== Word ==');
{
  const d = await documentPages('样例.docx', makeDocx(SAMPLE_DOCX_BODY, { numbering: true }));
  const lines = d.pages.join('\n').split('\n');
  check('认出是 Word、一段', [d.kind, d.pages.length], ['docx', 1]);
  // 带自动编号的段：编号不在文字里，要从 numbering.xml 还原（不还原的话题号全丢、题目边界就断了）
  const numbered = SAMPLE_DOCX_BODY.filter((b) => b && b.numId).map((b, i) => `${i + 1}. ${b.text}`);
  check('自动编号还原成「1. 」「2. 」…，接在题干前面', numbered.every((t) => lines.some((l) => l.startsWith(t))), true);
  check('段落按原来的先后', lines.indexOf('答案：B') > lines.findIndex((l) => l.startsWith('1. ')) && lines.indexOf('参考答案') > lines.indexOf('答案：B'), true);
  check('有图的段落末尾标 [图]、数出 1 张、说明里提一句', [lines.some((l) => /choose\. \[图\]$/.test(l)), d.images, d.warnings.some((w) => /1 张图/.test(w))], [true, 1, true]);
  check('选项之间的两个空格留着（拆题靠它分选项）', lines.includes('A) small  B) large  C) thin  D) short'), true);
}
{
  const d = await documentPages('表.docx', makeDocx(['前言', { table: [['题号', '题干', '答案'], ['1', 'x = ?', 'B']] }, '后记']));
  check('表格同一行的几格拼成一行（" | " 隔开）、前后段落不乱', d.pages[0].split('\n'), ['前言', '题号 | 题干 | 答案', '1 | x = ? | B', '后记']);
  const m = await documentPages('式.docx', makeDocx([{ text: '求 ', math: 'x^2+1' }]));
  check('公式里的字也读出来', m.pages[0], '求 x^2+1');
  const noNum = await documentPages('无编号.docx', makeDocx([{ text: '题干', numId: 1 }]));
  check('段落说有编号、文件里却没有编号定义：照样读出正文，不报错', noNum.pages[0], '题干');
}

console.log('== Excel ==');
{
  const d = await documentPages('样例.xlsx', makeXlsx(SAMPLE_XLSX_SHEETS));
  const [head, ...rows] = d.pages[0].split('\n');
  const hdr = SAMPLE_XLSX_SHEETS[0].rows[0];
  check('认出是 Excel；每段开头带工作表名和表头', [d.kind, head], ['xlsx', `【工作表「选择题」，表头：${hdr.join(' | ')}】`]);
  check('表头那一行不当题、其余每行一行', rows.length, SAMPLE_XLSX_SHEETS[0].rows.length - 1);
  const r1 = SAMPLE_XLSX_SHEETS[0].rows[1];
  check('一行写成「第 N 行　表头：内容；…」（数字格也读出来）', rows[0], `第 2 行　${hdr.map((h, i) => `${h}：${r1[i]}`).join('；')}`);
  const two = await documentPages('两张.xlsx', makeXlsx([{ name: '甲', rows: [['题干', '答案'], ['q', 'A']] }, { name: '乙', rows: [['题干', '答案'], ['p', 'B']] }]));
  check('几个工作表各自成段、按工作簿里的先后', two.pages.map((p) => p.split('\n')[0]), ['【工作表「甲」，表头：题干 | 答案】', '【工作表「乙」，表头：题干 | 答案】']);
  const noHead = sheetLines({ name: 'S', rows: [{ rNo: 1, cells: ['1', '2'] }, { rNo: 2, cells: ['3', undefined, '5'] }] });
  check('第一行是数字（不像表头）：按列字母写、空格子跳过', noHead.lines, ['第 1 行　A列：1；B列：2', '第 2 行　A列：3；C列：5']);
  const fl = await documentPages('浮点.xlsx', makeXlsx([{ name: 'S', rows: [['题干', '分值'], ['q', 0.1 + 0.2]] }]));
  check('浮点数不写成 0.30000000000000004', fl.pages[0].includes('分值：0.3') && !fl.pages[0].includes('0000000'), true);
}

console.log('== 认不了的文件 ==');
{
  const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]);
  check('老版本 .doc → old_office_format，并说要另存为 .docx', await code(documentPages('老.doc', ole)), 'old_office_format');
  let msg = '';
  try { documentKind('老.xls', ole); } catch (e) { msg = e.message; }
  check('老版本 .xls 的提示说的是 Excel、.xlsx', /Excel.*\.xlsx/.test(msg), true);
  check('不是 zip 的 → not_office_document', await code(documentPages('假.docx', new TextEncoder().encode('hello'))), 'not_office_document');
  check('zip 里既没有 Word 正文也没有工作簿 → not_office_document', await code(documentPages('包.zip', zipBytes({ 'a.txt': 'x' }))), 'not_office_document');
  check('扩展名不对但里面是 Word：照样认', (await documentPages('无扩展名', makeDocx(['正文']))).kind, 'docx');
  check('一个字都没有 → empty_document', await code(documentPages('空.docx', makeDocx([' ']))), 'empty_document');
  const many = Array.from({ length: (DOC_LIMITS.maxPages + 1) * 2 }, (_, i) => `${i + 1}. ${'题'.repeat(DOC_LIMITS.softChars)}`);
  check(`切出来超过 ${DOC_LIMITS.maxPages} 段 → document_too_long`, await code(documentPages('长.docx', makeDocx(many))), 'document_too_long');
}

console.log('== 切段 ==');
{
  // 一道题 = 题干一行（约 300 字）+ 选项一行（约 700 字）。只按字数硬切的话，切口会落在题干和选项之间
  const lines = Array.from({ length: 12 }, (_, i) => [`${i + 1}. ${'字'.repeat(300)}`, `A) ${'选'.repeat(700)}`]).flat();
  const pages = chunkLines(lines);
  check(`每段不超过 ${DOC_LIMITS.pageChars} 字`, pages.every((p) => p.length <= DOC_LIMITS.pageChars), true);
  check('攒够了在题目开头断开：每段都从一道题开始', pages.every((p) => /^\d+\. /.test(p)), true);
  check('一行都不丢、顺序不变', pages.join('\n').split('\n'), lines);
  const opts = chunkLines(['1. 题干' + '字'.repeat(1500), 'A) 甲  B) 乙', '2. 下一题']);
  check('选项行不是题目开头：跟着题干留在同一段', opts[0].includes('A) 甲'), true);
  const long = chunkLines(['x'.repeat(DOC_LIMITS.pageChars * 2 + 10)]);
  check('一行就超长：硬切成几段', long.map((p) => p.length), [DOC_LIMITS.pageChars, DOC_LIMITS.pageChars, 10]);
  const withHead = chunkLines(['a', 'b'], { head: 'H', softChars: 1, isStart: () => true });
  check('带表头的：每段开头都有表头', withHead, ['H\na', 'H\nb']);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
