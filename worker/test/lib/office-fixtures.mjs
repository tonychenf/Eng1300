// 测试用的 Word / Excel 文件：在内存里现拼（不放二进制进仓库），给 doc-text 单测、导入套件和浏览器测试用。
// 只拼解析器要读的那几个部件，外加 [Content_Types].xml——真 Word / Excel 打开它们不是这里要证明的。
import { crc32, deflateRawSync } from 'node:zlib';

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };

/** { 名字: 字符串 | Buffer } → zip 的字节（deflate）。 */
export function zipBytes(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = deflateRawSync(data);
    const common = [u16(20), u16(0x0800), u16(8), u16(0), u16(33), u32(crc32(data)), u32(comp.length), u32(data.length), u16(nameBuf.length), u16(0)];
    const local = Buffer.concat([u32(0x04034b50), ...common, nameBuf, comp]);
    centrals.push(Buffer.concat([u32(0x02014b50), u16(20), ...common, u16(0), u16(0), u16(0), u32(0), u32(offset), nameBuf]));
    locals.push(local);
    offset += local.length;
  }
  const cen = Buffer.concat(centrals);
  const n = Object.keys(entries).length;
  return Buffer.concat([...locals, cen, Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(n), u16(n), u32(cen.length), u32(offset), u16(0)])]);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

function para(p) {
  if (typeof p === 'string') return `<w:p><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`;
  // 段落属性按 schema 的先后：样式、编号、段距、段落标记的字格式（markBold：只有段落标记加粗，字不算加粗）
  const ppr = [];
  if (p.style) ppr.push(`<w:pStyle w:val="${p.style}"/>`);
  if (p.numId) ppr.push(`<w:numPr><w:ilvl w:val="${p.ilvl ?? 0}"/><w:numId w:val="${p.numId}"/></w:numPr>`);
  if (p.spaceBefore || p.spaceAfter) ppr.push(`<w:spacing${p.spaceBefore ? ` w:before="${p.spaceBefore}"` : ''}${p.spaceAfter ? ` w:after="${p.spaceAfter}"` : ''} w:line="276" w:lineRule="auto"/>`);
  if (p.markBold) ppr.push('<w:rPr><w:b/></w:rPr>');
  const pPr = ppr.length ? `<w:pPr>${ppr.join('')}</w:pPr>` : '';
  const pic = p.image ? '<w:r><w:drawing><wp:inline xmlns:wp="x"><wp:docPr id="1" name="图 1"/></wp:inline></w:drawing></w:r>' : '';
  const math = p.math ? `<m:oMath><m:r><m:t>${esc(p.math)}</m:t></m:r></m:oMath>` : '';
  // 一段里几截格式不同的字：runs: [{ text, bold, boldOff, rStyle, oldBold }]（oldBold：修订前是加粗的，现在不是）
  const rpr = (r) => {
    const x = [];
    if (r.rStyle) x.push(`<w:rStyle w:val="${r.rStyle}"/>`);
    if (r.bold) x.push('<w:b/>');
    if (r.boldOff) x.push('<w:b w:val="0"/>');
    if (r.oldBold) x.push('<w:rPrChange w:id="1" w:author="x"><w:rPr><w:b/></w:rPr></w:rPrChange>');
    return x.length ? `<w:rPr>${x.join('')}</w:rPr>` : '';
  };
  const run = (r) => `<w:r>${rpr(r)}<w:t xml:space="preserve">${esc(r.text || '')}</w:t></w:r>`;
  const runs = p.runs ? p.runs.map(run).join('') : run({ text: p.text, bold: p.bold, rStyle: p.rStyle });
  return `<w:p>${pPr}${runs}${math}${pic}</w:p>`;
}

/**
 * 拼一个 docx。body 一项一段：字符串（'' 是空段落）、{ text, numId, ilvl, image, math, bold, style, rStyle, runs, spaceBefore, spaceAfter, markBold }，
 * 或 { table: [[格, 格], …] }。
 * numbering: true 时带一份 numId=1 的"1. 2. 3."编号定义。styles：styles.xml 里 <w:styles> 中间那段（测样式加粗）。
 */
export function makeDocx(body, { numbering = false, styles = null } = {}) {
  const parts = body.map((b) => (b && b.table
    ? `<w:tbl>${b.table.map((row) => `<w:tr>${row.map((c) => `<w:tc>${para(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`
    : para(b))).join('');
  const entries = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${parts}</w:body></w:document>`,
  };
  if (numbering) {
    entries['word/numbering.xml'] = `<?xml version="1.0" encoding="UTF-8"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
  }
  if (styles) entries['word/styles.xml'] = `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>${styles}</w:styles>`;
  return zipBytes(entries);
}

/** 拼一个 xlsx。sheets: [{ name, rows: [[格, …], …] }]；字符串进共享字符串表，数字写成数值格。 */
export function makeXlsx(sheets) {
  const shared = [];
  const sidx = (s) => { let i = shared.indexOf(s); if (i < 0) { shared.push(s); i = shared.length - 1; } return i; };
  const col = (i) => String.fromCharCode(65 + i);
  const entries = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="officeDocument" Target="xl/workbook.xml"/></Relationships>',
  };
  const sheetTags = [];
  const rels = [];
  sheets.forEach((sh, k) => {
    const rows = sh.rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      if (v === null || v === undefined || v === '') return '';
      const ref = `${col(ci)}${ri + 1}`;
      return typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="s"><v>${sidx(String(v))}</v></c>`;
    }).join('')}</row>`).join('');
    entries[`xl/worksheets/sheet${k + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
    sheetTags.push(`<sheet name="${esc(sh.name)}" sheetId="${k + 1}" r:id="rId${k + 1}"/>`);
    rels.push(`<Relationship Id="rId${k + 1}" Type="worksheet" Target="worksheets/sheet${k + 1}.xml"/>`);
  });
  entries['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags.join('')}</sheets></workbook>`;
  entries['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;
  entries['xl/sharedStrings.xml'] = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>`;
  return zipBytes(entries);
}

// 导入套件和浏览器测试共用的两份样例：一份 Word（题后带答案、文末有答案表、有一张图），一份 Excel（一行一题、有答案列）。
// 题目格式照替身的拆题规则写（"数字. 题干"、"A) …"），替身才拆得出来。
export const SAMPLE_DOCX_BODY = [
  '一、单项选择题',
  { text: 'Which word means "big"?', numId: 1 },
  'A) small  B) large  C) thin  D) short',
  '答案：B',
  '解析：large 和 big 同义。',
  { text: 'She ___ to school every day.', numId: 1 },
  'A) go  B) goes  C) going  D) gone',
  { text: 'Look at the picture and choose.', numId: 1, image: true },
  'A) cat  B) dog  C) bird  D) fish',
  '参考答案',
  '2. B',
  '3. C',
];
export const SAMPLE_XLSX_SHEETS = [{
  name: '选择题',
  rows: [
    ['题号', '题干', 'A', 'B', 'C', 'D', '答案'],
    [1, 'The opposite of "hot" is ___.', 'cold', 'warm', 'wet', 'dry', 'A'],
    [2, 'I have ___ apple.', 'a', 'an', 'the', 'two', 'B'],
    [3, 'He is good ___ maths.', 'in', 'on', 'at', 'for', 'C'],
  ],
}];
