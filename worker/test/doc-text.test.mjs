// Word / Excel → 一段一段的文字（src/import/doc-text.js，2026-12）。纯 node：文件在内存里现拼（test/lib/office-fixtures.mjs）。
// 导入页在浏览器里调的是同一个函数，这里证明读出来的字对、顺序对、表格拼回一行、编号还原、图的位置标出来、
// 老格式和太长的文件说清楚。
import { documentPages, documentKind, chunkLines, sheetLines, DOC_LIMITS, isBoldLine } from '../src/import/doc-text.js';
import { stripMarks } from '../src/lib/import-hand.js';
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

console.log('== 加粗、空行（问答题的题目常加粗、题和题之间空一行，2026-12-20）==');
{
  const B = (body, opts) => documentPages('粗.docx', makeDocx(body, opts)).then((d) => d.pages.join('\n---\n').split('\n'));
  const lines = await B([
    { text: '1. 简述意义学习及其条件。', bold: true },
    '答：有意义学习是……',
    { runs: [{ text: '替代性强化', bold: true }, { text: '：观察者因看到榜样受强化而受到的强化。' }] },
    { text: '只有段落标记加粗', markBold: true },
    { runs: [{ text: '现在不粗、修订前粗的', oldBold: true }] },
    { runs: [{ text: '九成以上加粗的一整段文字', bold: true }, { text: '，' }] },
  ]);
  check('整段加粗的行末尾标【加粗】', lines[0], '1. 简述意义学习及其条件。 【加粗】');
  check('没加粗的、只有开头术语加粗的、只有段落标记加粗的、修订前才加粗的：都不标',
    [lines[1], lines[2], lines[3], lines[4]].map(isBoldLine), [false, false, false, false]);
  check('九成以上的字加粗（末尾一个标点没加粗）也算整段加粗', isBoldLine(lines[5]), true);
  const styles = '<w:style w:type="paragraph" w:styleId="QHead"><w:rPr><w:b/></w:rPr></w:style>'
    + '<w:style w:type="paragraph" w:styleId="QHead2"><w:basedOn w:val="QHead"/></w:style>'
    + '<w:style w:type="paragraph" w:styleId="Plain"><w:basedOn w:val="QHead"/><w:rPr><w:b w:val="0"/></w:rPr></w:style>'
    + '<w:style w:type="character" w:styleId="Strong"><w:rPr><w:b/></w:rPr></w:style>';
  const st = await B([{ text: '样式加粗的题', style: 'QHead' }, { text: '基于加粗样式的题', style: 'QHead2' }, { text: '基于加粗、自己关掉的', style: 'Plain' },
    { text: '用加粗字符样式的题', rStyle: 'Strong' }, { runs: [{ text: '段落样式加粗、字上关掉的', boldOff: true }], style: 'QHead' }], { styles });
  check('加粗写在样式里的（段落样式、基于它的样式、字符样式）也认；样式关掉、字上关掉的不认',
    st.map(isBoldLine), [true, true, false, true, false]);
  const blank = await B(['', '', '一、简答题', '', '', '', { text: '1. 题一', bold: true }, '答一', '', '2. 题二', '答二', '', '']);
  check('空段落留成空行：开头、末尾的去掉，连着几个只留一个', blank, ['一、简答题', '', '1. 题一 【加粗】', '答一', '', '2. 题二', '答二']);
  const gap = await B([{ text: '一、简答题', spaceAfter: 240 }, '1. 题一', '答一', { text: '2. 题二', spaceBefore: 300 }, '答二']);
  check('段距明显比别处大的地方也算空行', gap, ['一、简答题', '', '1. 题一', '答一', '', '2. 题二', '答二']);
  const even = await B([{ text: '甲', spaceAfter: 240 }, { text: '乙', spaceAfter: 240 }, { text: '丙', spaceAfter: 240 }]);
  check('每段段距都一样的不算（不然处处是空行）', even, ['甲', '乙', '丙']);
  const sm = stripMarks('1. 简述意义学习及其条件。 【加粗】');
  check('拆出来的题干里的【加粗】去掉、不当手写', [sm.text, sm.hands], ['1. 简述意义学习及其条件。', []]);
}
{
  // 问答题的答案很长、里面的分点「1.」「2.」也像题号：只在题和题之间（空行后、加粗的行）断段，答案不切成两半
  const essay = (n) => [`${n}. 简述第 ${n} 个问题。 【加粗】`, ...Array.from({ length: 6 }, (_, i) => `${i + 1}.第 ${i + 1} 个分点：${'答'.repeat(140)}`), ''];
  const lines = [...essay(1), ...essay(2), ...essay(3), ...essay(4)];
  const pages = chunkLines(lines, { blank: true });
  check('（前提）切成了不止一段', pages.length > 1, true);
  check('每段都从一道题（加粗那一行）开始、在空行处断开，答案里的分点没被切到下一段开头', pages.every((p) => /^\d+\. 简述/.test(p) && !/\n$/.test(p)), true);
  check('一行都不丢、空行留着', pages.join('\n\n').split('\n'), lines.slice(0, -1));
  const noBlank = chunkLines(lines.filter(Boolean).map((l) => l.replace(' 【加粗】', '')));
  check('没有空行、没有加粗的（照旧）：攒够了在下一个像题号的行断开', noBlank.some((p) => /^\d+\.第/.test(p)), true);
  const weak = chunkLines([...essay(1).slice(0, 1), ...Array.from({ length: 16 }, (_, i) => `${i + 1}.分点 ${'答'.repeat(140)}`)], { blank: true });
  check('一道题的答案超过一段：到软上限和硬上限中间才在分点处断开', weak[0].length > DOC_LIMITS.softChars + (DOC_LIMITS.pageChars - DOC_LIMITS.softChars) / 2 - 200
    && weak.every((p) => p.length <= DOC_LIMITS.pageChars), true);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
