// Word（.docx）、Excel（.xlsx）→ 一段一段的文字，交给 AI 拆题（2026-12，用户："为什么不能上传 word 文档，要支持 word、excel"）。
//
// 和照片走同一条导入任务：照片要先让读图模型认字，文档里本来就有字，读出来直接当"已识别"的一页，
// 省掉识别那一步的钱和错字。之后拆题、逐页核对、入库、出答案全是同一套。
//
// **在浏览器里解析**（导入页按需加载这个文件），服务端只收解析好的文字：
// Worker 免费档一次请求的 CPU 时间很少，几百行的 Excel 在 Worker 里逐格拼字算不动；而且原件不用上传。
// node 的单测也直接调它（zip.js 只用 Web 标准，两边都有）。
//
// 和生化那条 docx 结构化管线（docx-structured.js）的分别：那条认一份固定格式的资料、规则切题、一个字都不许错，
// 碰到没见过的东西就停；这条是通用的，读出来的字有人逐题核对，所以没见过的编号格式按 1、2、3 写、记一条说明，不停。
import { readZip, entryText } from './zip.js';
import { parseParagraphs, parseNumbering, applyNumbering } from './ooxml.js';

export const DOC_LIMITS = {
  softChars: 1500,     // 一段攒到这么多字以后，碰到下一道题的开头就断开
  pageChars: 2500,     // 一段最多这么多字（一行就超了的单独成段）
  maxPages: 50,        // 和照片一样：一次导入最多 50 页 / 段
};

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const KIND_NAME = { docx: 'Word 文档', xlsx: 'Excel 表格' };
export const kindName = (k) => KIND_NAME[k] || '文档';

/** 按文件名和开头几个字节认是什么。老版本的 .doc / .xls 是 OLE 复合文档（D0 CF 11 E0），读不了，要明说另存。 */
export function documentKind(name, bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const lower = String(name || '').toLowerCase();
  const ole = u8[0] === 0xd0 && u8[1] === 0xcf && u8[2] === 0x11 && u8[3] === 0xe0;
  if (ole || /\.(doc|xls|wps|et)$/.test(lower)) {
    const what = /\.(xls|et)$/.test(lower) ? 'Excel' : 'Word';
    throw fail('old_office_format', `「${name}」是老版本的 ${what} 文件（${lower.match(/\.[a-z]+$/)?.[0] || '旧格式'}），读不了。请在 ${what} 里「另存为」${what === 'Excel' ? '.xlsx' : '.docx'} 再传`);
  }
  const zip = u8[0] === 0x50 && u8[1] === 0x4b;
  if (!zip) throw fail('not_office_document', `「${name}」不是 Word（.docx）或 Excel（.xlsx）文件`);
  if (/\.docx$/.test(lower)) return 'docx';
  if (/\.xlsx$/.test(lower)) return 'xlsx';
  return null;   // 扩展名看不出来：打开压缩包再认
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => String(s).replace(/&(#x?[0-9A-Fa-f]+|[a-z]+);/g, (whole, b) => {
  if (b[0] === '#') {
    const code = b[1] === 'x' || b[1] === 'X' ? parseInt(b.slice(2), 16) : parseInt(b.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
  }
  return ENT[b] ?? whole;
});

// 一道题的开头：1. / 1、/ （1）/ 一、/ 第1题。按这个断段，尽量不把一道题切到两段里
// （拆题是几段一次调用，切开的题要是正好落在两次调用之间，题干和选项就分家了）
// 拆题分段时估输出量也按它数题（lib/import-split.js 的 estimateSplitTokens）
export const QUESTION_START = /^\s*(?:\d{1,3}\s*[.．、)）]|[（(]\s*\d{1,3}\s*[)）]|[一二三四五六七八九十]{1,3}\s*[、.．]|第\s*\d{1,3}\s*题)/;
const Q_START = QUESTION_START;

/** 若干行 → 若干段：每段不超过 pageChars，攒够 softChars 以后在下一道题的开头断开。head 是每段开头都带的一行（Excel 的表头）。 */
export function chunkLines(lines, { softChars = DOC_LIMITS.softChars, pageChars = DOC_LIMITS.pageChars, head = null, isStart = (l) => Q_START.test(l) } = {}) {
  const out = [];
  let cur = [];
  let n = 0;
  const flush = () => { if (cur.length) out.push((head ? [head, ...cur] : cur).join('\n')); cur = []; n = 0; };
  for (const raw of lines) {
    const line = String(raw);
    if (!line.trim()) continue;
    if (cur.length && (n + line.length > pageChars || (n >= softChars && isStart(line)))) flush();
    // 一行就超长的（一大段阅读原文）：按 pageChars 硬切
    if (line.length > pageChars) {
      for (let i = 0; i < line.length; i += pageChars) { cur.push(line.slice(i, i + pageChars)); n += pageChars; flush(); }
      continue;
    }
    cur.push(line);
    n += line.length + 1;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- Word

/** styles.xml 里带自动编号的段落样式：styleId → { numId, ilvl }（"列表编号"这类样式的编号写在样式上，不在段落上） */
function styleNumbering(xml) {
  const map = new Map();
  for (const block of String(xml || '').split(/<w:style\b/).slice(1)) {
    const id = /w:styleId="([^"]+)"/.exec(block)?.[1];
    const body = block.split('</w:style>')[0];
    const numId = /<w:numId w:val="(\d+)"/.exec(body)?.[1];
    if (id && numId) map.set(id, { numId, ilvl: /<w:ilvl w:val="(\d+)"/.exec(body)?.[1] ?? '0' });
  }
  return map;
}

/** docx → { lines, images, warnings }：段落一行一段；表格同一行的几格拼成一行，用 " | " 隔开；图的位置写 [图]。 */
export async function docxLines(bytes) {
  const files = await readZip(bytes);
  const doc = files.get('word/document.xml');
  if (!doc) throw fail('bad_docx', '这个 Word 文件里没有正文（word/document.xml），可能已经损坏');
  const warnings = [];
  const paras = parseParagraphs(entryText(doc), { math: true });
  const styles = styleNumbering(files.has('word/styles.xml') ? entryText(files.get('word/styles.xml')) : '');
  for (const p of paras) {
    if (!p.numId && p.style && styles.has(p.style)) { p.numId = styles.get(p.style).numId; p.ilvl = p.ilvl ?? styles.get(p.style).ilvl; }
  }
  if (files.has('word/numbering.xml')) {
    applyNumbering(paras, parseNumbering(entryText(files.get('word/numbering.xml')), warnings), warnings);
  }
  const lines = [];
  let images = 0;
  let row = null;   // 正在拼的表格行 { id, cols: Map(col → 文字) }
  const flushRow = () => {
    if (!row) return;
    const cols = [...row.cols.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t.trim());
    if (cols.some(Boolean)) lines.push(cols.join(' | '));
    row = null;
  };
  for (const p of paras) {
    const text = (p.number ? `${p.number} ${p.text || ''}` : (p.text || '')).replace(/\t+/g, ' ').replace(/[ \u00a0]{3,}/g, '  ');
    const pic = p.images ? ` ${'[图]'.repeat(p.images)}` : '';
    images += p.images || 0;
    if (p.cell) {
      if (!row || row.id !== p.cell.row) { flushRow(); row = { id: p.cell.row, cols: new Map() }; }
      const prev = row.cols.get(p.cell.col);
      const piece = `${text}${pic}`.trim();
      row.cols.set(p.cell.col, prev ? `${prev} ${piece}` : piece);
      continue;
    }
    flushRow();
    for (const ln of `${text}${pic}`.split('\n')) if (ln.trim()) lines.push(ln.replace(/\s+$/, ''));
  }
  flushRow();
  return { lines, images, warnings };
}

// ---------------------------------------------------------------- Excel

const colIndex = (ref) => {
  const letters = /^([A-Z]+)/.exec(String(ref || ''))?.[1];
  if (!letters) return null;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
export const colName = (i) => { let s = ''; let n = i + 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

// 一格里的文字：<t> 都拼起来，注音（<rPh>）里的不算
function runsText(xml) {
  const body = String(xml || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += unescapeXml(m[1]);
  return out;
}

function sharedStrings(xml) {
  return String(xml || '').split(/<si\b[^>]*>/).slice(1).map((b) => runsText(b.split('</si>')[0]));
}

// 浮点数原样写会是 0.30000000000000004，按 12 位有效数字收一下
const numText = (v) => { const n = Number(v); return Number.isFinite(n) ? String(Number(n.toPrecision(12))) : String(v); };

function sheetRows(xml, shared) {
  const rows = [];
  for (const rm of String(xml).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rNo = Number(/\br="(\d+)"/.exec(rm[1])?.[1]) || rows.length + 1;
    const cells = [];
    let seq = 0;
    for (const cm of String(rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = cm[1];
      const at = colIndex(/\br="([A-Z]+\d+)"/.exec(a)?.[1]);
      const col = at ?? seq;
      seq = col + 1;
      const t = /\bt="([^"]+)"/.exec(a)?.[1] || 'n';
      const inner = cm[2] || '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let val = '';
      if (t === 's') val = v !== undefined ? (shared[Number(v)] ?? '') : '';
      else if (t === 'inlineStr') val = runsText(/<is>([\s\S]*?)<\/is>/.exec(inner)?.[1] || '');
      else if (t === 'b') val = v === '1' ? '是' : v === '0' ? '否' : '';
      else if (t === 'str' || t === 'e') val = v !== undefined ? unescapeXml(v) : '';
      else val = v !== undefined ? numText(unescapeXml(v)) : '';
      val = val.replace(/\r\n?/g, '\n').trim();
      if (val) cells[col] = val;
    }
    if (cells.some(Boolean)) rows.push({ rNo, cells });
  }
  return rows;
}

/** xlsx → [{ name, rows: [{ rNo, cells: [文字…] }] }]，按工作簿里的先后。 */
export async function xlsxSheets(bytes) {
  const files = await readZip(bytes);
  const wb = files.get('xl/workbook.xml');
  if (!wb) throw fail('bad_xlsx', '这个 Excel 文件里没有工作簿（xl/workbook.xml），可能已经损坏');
  const rels = new Map();
  const relXml = files.has('xl/_rels/workbook.xml.rels') ? entryText(files.get('xl/_rels/workbook.xml.rels')) : '';
  for (const m of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(m[1])?.[1];
    if (id && target) rels.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`);
  }
  const shared = sharedStrings(files.has('xl/sharedStrings.xml') ? entryText(files.get('xl/sharedStrings.xml')) : '');
  const sheets = [];
  for (const m of entryText(wb).matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = unescapeXml(/\bname="([^"]*)"/.exec(m[1])?.[1] || `表${sheets.length + 1}`);
    const rid = /\br:id="([^"]+)"/.exec(m[1])?.[1];
    const path = rels.get(rid);
    if (!path || !files.has(path)) continue;   // 图表页（chartsheet）之类没有格子
    sheets.push({ name, rows: sheetRows(entryText(files.get(path)), shared) });
  }
  const images = [...files.keys()].filter((k) => /^xl\/media\//.test(k)).length;
  return { sheets, images };
}

// 第一行像不像表头：每一格都是不长的文字、不是纯数字
const looksLikeHeader = (cells) => {
  const xs = cells.filter(Boolean);
  return xs.length >= 2 && xs.every((x) => x.length <= 20 && !/^-?\d+(?:\.\d+)?$/.test(x));
};

/** 一个工作表 → 行文字。有表头的写成「表头：内容；表头：内容」，没有的写成「A列：内容」。 */
export function sheetLines(sheet) {
  const rows = sheet.rows;
  if (!rows.length) return { head: null, lines: [] };
  const header = looksLikeHeader(rows[0].cells) ? rows[0].cells : null;
  const names = (i) => (header && header[i] ? header[i] : `${colName(i)}列`);
  const body = header ? rows.slice(1) : rows;
  const lines = body.map((r) => {
    const parts = [];
    r.cells.forEach((v, i) => { if (v) parts.push(`${names(i)}：${v.replace(/\n+/g, ' / ')}`); });
    return `第 ${r.rNo} 行　${parts.join('；')}`;
  });
  const head = `【工作表「${sheet.name}」${header ? `，表头：${header.filter(Boolean).join(' | ')}` : ''}】`;
  return { head, lines };
}

/**
 * 一个文件 → 若干段文字（导入任务里一段算一页）。
 * @returns { kind, pages: [文字…], chars, images, warnings }
 */
export async function documentPages(name, bytes) {
  let kind = documentKind(name, bytes);
  if (!kind) {
    const files = await readZip(bytes);
    kind = files.has('word/document.xml') ? 'docx' : files.has('xl/workbook.xml') ? 'xlsx' : null;
    if (!kind) throw fail('not_office_document', `「${name}」不是 Word（.docx）或 Excel（.xlsx）文件`);
  }
  const warnings = [];
  let pages = [];
  let images = 0;
  if (kind === 'docx') {
    const r = await docxLines(bytes);
    images = r.images;
    warnings.push(...r.warnings);
    pages = chunkLines(r.lines);
  } else {
    const r = await xlsxSheets(bytes);
    images = r.images;
    for (const sh of r.sheets) {
      const { head, lines } = sheetLines(sh);
      // Excel 一行一般就是一道题：按行断，每段开头都带上表头，拆题时每一段都知道哪一列是什么
      pages.push(...chunkLines(lines, { head, isStart: () => true }));
    }
  }
  const chars = pages.reduce((n, p) => n + p.replace(/\s+/g, '').length, 0);
  if (!chars) throw fail('empty_document', `「${name}」里没有读出文字${images ? `（只有 ${images} 张图——图里的字要拍照导入）` : ''}`);
  if (images) warnings.push(`有 ${images} 张图没有导进来（文字里标了 [图]）。要靠图才能做的题，核对时补上或删掉`);
  if (pages.length > DOC_LIMITS.maxPages) {
    throw fail('document_too_long', `「${name}」分出来有 ${pages.length} 段（约 ${chars} 字），一次最多 ${DOC_LIMITS.maxPages} 段。请拆成几份分别导入`);
  }
  return { kind, pages, chars, images, warnings };
}
