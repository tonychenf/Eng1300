// OOXML（docx）里我们真正需要的那一小块：段落文本 + 自动编号。
//
// **必须还原自动编号**（§6.4.3 硬性要求 1）。只取 <w:t> 的话，附件里 13 道选择题
// 全部丢题号、12 道题的 A 选项全部丢字母——因为那些数字和字母根本不在文本里，
// 它们由 numbering.xml 生成。丢了题号，题目边界就断了，切出来的题数会对不上。
//
// 这不是一个通用 docx 解析器：只认这份资料用到的元素，碰到没见过的编号覆盖
// （w:lvlOverride）直接抛错而不是忽略——忽略的后果是题号从某一处开始整体错位，
// 而文本本身看着一切正常。

function fail(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescapeXml(s) {
  return s.replace(/&(#x?[0-9A-Fa-f]+|[a-z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

// 标签扫描。属性值里可能有 > ，所以要认引号，不能简单地找下一个 >。
const TAG_RE = /<(\/?)([A-Za-z0-9:_.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;

function attrs(raw) {
  const out = {};
  for (const m of String(raw).matchAll(/([A-Za-z0-9:_.-]+)\s*=\s*"([^"]*)"/g)) {
    out[m[1]] = unescapeXml(m[2]);
  }
  return out;
}

/**
 * document.xml → 段落数组。
 * 每项：{ index, text, numId, ilvl, style, images, cell, textChars, boldChars, spaceBefore, spaceAfter }
 *
 * textChars / boldChars：正文里不算空白的字数、其中加粗的字数（通用文档导入拿来认"整段加粗"——问答题的题目常是加粗的，
 * 答案不加粗，2026-12 用户的复习资料）。加粗只认字上直接设的（w:rPr 里的 w:b）和 boldStyles 里的字符样式、段落样式；
 * 修订前的旧格式（w:rPrChange）、段落标记的格式（w:pPr 里那份 w:rPr）不算。
 * spaceBefore / spaceAfter：段落上直接写的段前、段后距（单位 twip，"几行"按一行 240 折算），没写是 0。
 * 这几个字段结构化导入（生化）不看。
 *
 * index 是**正文段落序号**（0 起），会回写进题目的 sourcePara，
 * 人工核对时照着它就能翻回原文（§6.4.3 硬性要求 4）。
 */
export function parseParagraphs(xml, { math = false, boldStyles = null } = {}) {
  const paras = [];
  const stack = [];          // 开着的段落，处理表格里嵌套段落的情形
  let inPPr = 0;             // 只认段落自己的 pPr，不认 pPrChange 里那份
  let inDeleted = 0;         // 修订删除的文字不算数
  let textTag = null;        // 正在收集文本的标签名
  let last = 0;
  let run = null;            // 正在读的 w:r：{ bold: true/false/null（没直接设）, style }
  let inRPr = 0;             // run 自己的 w:rPr 里
  let inRPrChange = 0;       // 修订前的旧格式，不算
  const isBold = (p) => (run && run.bold !== null ? run.bold
    : !!boldStyles && ((run?.style && boldStyles.has(run.style)) || (p.style && boldStyles.has(p.style))));
  // 表格位置（通用文档导入要把一行的几格拼回一行，2026-12）：每个 w:tr 一个行号，w:tc 是列。
  // 嵌套的表格各自一层，段落记最里面那一层。结构化导入（生化）不看这两个字段。
  const cells = [];
  let rowSeq = 0;

  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(xml)) !== null) {
    const [whole, close, name, rawAttrs, selfClose] = m;
    if (textTag && stack.length) {
      // 两个标签之间的内容就是文本
      const chunk = xml.slice(last, m.index);
      if (chunk) {
        const p = stack[stack.length - 1];
        const t = unescapeXml(chunk);
        p.text += t;
        const n = t.replace(/\s+/g, '').length;
        p.textChars += n;
        if (n && textTag === 'w:t' && isBold(p)) p.boldChars += n;
      }
    }
    last = m.index + whole.length;

    const closing = close === '/';
    const self = selfClose === '/';

    if (name === 'w:tr') {
      if (closing) cells.pop(); else if (!self) cells.push({ row: ++rowSeq, col: -1 });
      continue;
    }
    if (name === 'w:tc' && !closing && !self) { if (cells.length) cells[cells.length - 1].col++; continue; }
    if (name === 'w:p') {
      if (closing) { const p = stack.pop(); if (p) paras.push(p); }
      else if (!self) {
        const at = cells[cells.length - 1];
        stack.push({ index: paras.length + stack.length, text: '', numId: null, ilvl: null, style: null,
          images: 0, cell: at ? { row: at.row, col: at.col } : null, textChars: 0, boldChars: 0, spaceBefore: 0, spaceAfter: 0 });
      }
      continue;
    }
    if (!stack.length) continue;
    const cur = stack[stack.length - 1];
    // 图（嵌入的图片、老式 VML 图）：文字导不进来，记个数，由调用方标出"这里有一张图"
    if ((name === 'w:drawing' || name === 'w:pict') && !closing) { cur.images++; textTag = null; continue; }

    if (name === 'w:pPrChange' || name === 'w:del') {
      if (closing) inDeleted--; else if (!self) inDeleted++;
      continue;
    }
    if (inDeleted > 0) { textTag = null; continue; }

    if (name === 'w:pPr') { if (closing) inPPr--; else if (!self) inPPr++; continue; }
    if (name === 'w:numPr' && !closing) continue;
    if (inPPr > 0) {
      const a = attrs(rawAttrs);
      if (name === 'w:ilvl' && a['w:val'] !== undefined) cur.ilvl = String(a['w:val']);
      if (name === 'w:numId' && a['w:val'] !== undefined) cur.numId = String(a['w:val']);
      if (name === 'w:pStyle' && a['w:val'] !== undefined) cur.style = String(a['w:val']);
      // 段前段后距（w:pPr 里 w:rPr 下的 w:spacing 是字距，带 w:val，不是这个）
      if (name === 'w:spacing' && a['w:val'] === undefined && !closing) {
        const tw = (k, lines) => (a[lines] !== undefined ? Number(a[lines]) * 2.4 : a[k] !== undefined ? Number(a[k]) : 0) || 0;
        cur.spaceBefore = tw('w:before', 'w:beforeLines');
        cur.spaceAfter = tw('w:after', 'w:afterLines');
      }
      continue;
    }
    // 字的格式：加粗（只看 run 自己的 rPr，不看修订前的旧格式）
    if (name === 'w:r') { run = closing || self ? null : { bold: null, style: null }; inRPr = 0; inRPrChange = 0; continue; }
    if (run && name === 'w:rPr') { if (closing) inRPr--; else if (!self) inRPr++; continue; }
    if (run && name === 'w:rPrChange') { if (closing) inRPrChange--; else if (!self) inRPrChange++; continue; }
    if (run && inRPr > 0) {
      if (inRPrChange === 0 && !closing) {
        const a = attrs(rawAttrs);
        if (name === 'w:b') run.bold = !/^(?:0|false|off)$/i.test(String(a['w:val'] ?? 'true'));
        if (name === 'w:rStyle' && a['w:val'] !== undefined) run.style = String(a['w:val']);
      }
      continue;
    }
    if (name === 'w:t') { textTag = closing ? null : 'w:t'; continue; }
    // 公式（OMML）里的字只在 math 打开时收：结构化导入一直没收它，打开会改变生化那条管线的产出
    if (math && name === 'm:t') { textTag = closing ? null : 'm:t'; continue; }
    if (name === 'w:tab' && !closing) { cur.text += '\t'; continue; }
    if ((name === 'w:br' || name === 'w:cr') && !closing) { cur.text += '\n'; continue; }
    if (!closing && !self) textTag = null;   // 进了别的元素就不再收文本
  }
  if (stack.length) throw fail('bad_docx', `document.xml 里有 ${stack.length} 个段落没有闭合`);
  // 段落序号在嵌套时会算歪，这里统一按最终顺序重排一遍
  paras.forEach((p, i) => { p.index = i; });
  return paras;
}

const CN_DIGITS = '一二三四五六七八九十';

/**
 * 按 numFmt 把计数渲染成显示用的那个字符。认不出的格式抛错，不猜。
 * warnings 是数组时（通用文档导入）不抛错：按阿拉伯数字写、记一条说明——那边的题号最后有人逐题核对，
 * 整份文档因为一个没见过的编号格式导不进来，比题号写成阿拉伯数字糟得多。
 */
export function renderNumber(fmt, value, warnings = null) {
  switch (fmt) {
    case 'decimal': return String(value);
    case 'upperLetter': return String.fromCharCode(64 + ((value - 1) % 26) + 1);
    case 'lowerLetter': return String.fromCharCode(96 + ((value - 1) % 26) + 1);
    case 'japaneseCounting':
    case 'chineseCounting': return value >= 1 && value <= 10 ? CN_DIGITS[value - 1] : String(value);
    case 'upperRoman': return toRoman(value);
    case 'lowerRoman': return toRoman(value).toLowerCase();
    case 'none': return '';
    default:
      if (warnings) {
        const w = `没见过的编号格式 ${JSON.stringify(fmt)}，按 1、2、3 写了`;
        if (!warnings.includes(w)) warnings.push(w);
        return String(value);
      }
      throw fail('unsupported_numbering', `没见过的编号格式 ${JSON.stringify(fmt)}`);
  }
}

function toRoman(n) {
  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let v = n; let out = '';
  for (const [k, s] of map) while (v >= k) { out += s; v -= k; }
  return out;
}

/**
 * numbering.xml → { numId → { abstractId, levels: { ilvl → {fmt, lvlText, start} } } }
 * warnings 是数组时（通用文档导入）：编号覆盖只认"从几起算"（startOverride），别的覆盖忽略并记一条说明，不抛错。
 */
export function parseNumbering(xml, warnings = null) {
  const abstracts = new Map();
  for (const block of xml.split(/<w:abstractNum\b/).slice(1)) {
    const id = /w:abstractNumId="(\d+)"/.exec(block)?.[1];
    if (id === undefined) continue;
    const body = block.split('</w:abstractNum>')[0];
    const levels = {};
    for (const lvl of body.split(/<w:lvl\b/).slice(1)) {
      const ilvl = /w:ilvl="(\d+)"/.exec(lvl)?.[1];
      if (ilvl === undefined) continue;
      const seg = lvl.split('</w:lvl>')[0];
      levels[ilvl] = {
        start: Number(/<w:start w:val="(-?\d+)"/.exec(seg)?.[1] ?? 1),
        fmt: /<w:numFmt w:val="([^"]+)"/.exec(seg)?.[1] ?? 'decimal',
        lvlText: unescapeXml(/<w:lvlText w:val="([^"]*)"/.exec(seg)?.[1] ?? '%1.'),
      };
    }
    abstracts.set(id, levels);
  }

  const nums = new Map();
  for (const block of xml.split(/<w:num\b/).slice(1)) {
    const numId = /^\s+w:numId="(\d+)"/.exec(block)?.[1] ?? /w:numId="(\d+)"/.exec(block)?.[1];
    if (numId === undefined) continue;
    const body = block.split('</w:num>')[0];
    // 编号覆盖会让某个实例从别的数字起算。这份资料里没有；真碰上了要停下来想，
    // 忽略它的后果是题号从某处开始整体错位，而文本看着一切正常。
    const overrides = {};
    if (/<w:lvlOverride\b/.test(body)) {
      if (!warnings) throw fail('unsupported_numbering', `numId ${numId} 用了 w:lvlOverride，本导入器没有实现`);
      for (const ov of body.split(/<w:lvlOverride\b/).slice(1)) {
        const ilvl = /w:ilvl="(\d+)"/.exec(ov)?.[1];
        const start = /<w:startOverride w:val="(-?\d+)"/.exec(ov)?.[1];
        if (ilvl !== undefined && start !== undefined) overrides[ilvl] = Number(start);
        else if (!warnings.includes('有的自动编号重新定义过格式，按原来的格式算了')) warnings.push('有的自动编号重新定义过格式，按原来的格式算了');
      }
    }
    const abstractId = /<w:abstractNumId w:val="(\d+)"/.exec(body)?.[1];
    if (abstractId === undefined) continue;
    const base = abstracts.get(abstractId) || {};
    const levels = Object.keys(overrides).length
      ? Object.fromEntries(Object.entries(base).map(([k, v]) => [k, overrides[k] !== undefined ? { ...v, start: overrides[k] } : v]))
      : base;
    nums.set(numId, { abstractId, levels });
  }
  return nums;
}

/**
 * 给每个带编号的段落算出它显示出来的那个编号（如 `1.`、`A.`、`三、`）。
 *
 * 计数器按 **numId 实例** 维护：本资料里每个 numId 各自对应一个 abstractNum，
 * 两种口径结果一样。将来若有多个 numId 共用一个 abstractNum，这里要重新想——
 * 而题数自检（34 题 / 50 空）会替你发现那件事。
 */
export function applyNumbering(paras, nums, warnings = null) {
  const counters = new Map();   // numId → { ilvl → 当前值 }
  for (const p of paras) {
    p.number = '';
    if (!p.numId) continue;
    const def = nums.get(p.numId);
    if (!def) continue;
    const ilvl = p.ilvl ?? '0';
    const lvl = def.levels[ilvl];
    if (!lvl) continue;

    if (!counters.has(p.numId)) counters.set(p.numId, {});
    const c = counters.get(p.numId);
    c[ilvl] = (c[ilvl] === undefined ? lvl.start - 1 : c[ilvl]) + 1;
    // 深一层的计数器要跟着上层递增而重置，否则"二、"下面的第 1 题会接着上一节数
    for (const other of Object.keys(c)) {
      if (Number(other) > Number(ilvl)) delete c[other];
    }
    p.number = lvl.lvlText.replace(/%(\d)/g, (whole, k) => {
      const li = String(Number(k) - 1);
      const sub = def.levels[li];
      const val = c[li] !== undefined ? c[li] : (sub ? sub.start : 1);
      return renderNumber(sub ? sub.fmt : 'decimal', val, warnings);
    });
  }
  return paras;
}
