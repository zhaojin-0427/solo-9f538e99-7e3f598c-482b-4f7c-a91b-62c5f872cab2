/*
 * 端到端核对脚本（Playwright + Chromium）
 *
 * 运行方式（需要可访问的 Chromium 与 playwright 包）：
 *   NODE_PATH=/path/to/node_modules LD_LIBRARY_PATH=... node tests/verify.cjs
 *
 * 核对内容：
 *  A. 讲师版内置示例：基本分页与页内脚注一致性
 *  B. 同号跨页讲义：每页页底分别排出且同页只排一次
 *  C. 空白页也放不下的行 -> 标红 + 问题面板 + 两版停用打印；缩短脚注后恢复
 *  D. 改字号后重新分页
 *  E. 打印一致性（print 媒体不溢出 + PDF 页数 / A5 尺寸）
 *  F. 同号跨页讲义的 PDF 也与预览一致
 *  G. 同页同号多次引用只排一次 + 编号空白归一化
 *  H. 窄屏（390px）布局不产生整页横向溢出
 *
 * 讲师版 / 学员版专项（见分节 I–L）：
 *  I.  两版共用页界：页数、每页起止行完全一致；公开文字逐字符同位
 *  J.  学员版答案留白：预览 DOM 与打印 PDF 都不含答案文字 / 答案内引用标记
 *  K.  学员版页底只看公开引用；仅答案引用原位留白且不含编号与内容
 *  L.  含答案版超限 -> 两版都停用打印；答案内引用同号脚注逐页判断
 */

const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");
const { PDFDocument } = require("pdf-lib");

const BASE = process.env.BASE_URL || "http://127.0.0.1:8000";
const SHOT_DIR = process.env.SHOT_DIR || "/tmp/shots";
const PDF_PATH = process.env.PDF_PATH || "/tmp/handout.pdf";

fs.mkdirSync(SHOT_DIR, { recursive: true });

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log("  ✅ " + name);
  } else {
    failures++;
    console.error("  ❌ " + name + (extra !== undefined ? " :: " + JSON.stringify(extra) : ""));
  }
}
function section(t) { console.log("\n=== " + t + " ==="); }

async function getDebug(page) {
  return page.evaluate(() => window.__paginateApp.runNow()).then(() =>
    page.evaluate(() => window.__paginationDebug)
  );
}

async function setVersion(page, version) {
  await page.evaluate((v) => window.__paginateApp.setVersion(v), version);
  await page.waitForTimeout(260);
  return page.evaluate(() => window.__paginationDebug);
}

/** 讲师版 / 学员版页界与公开文字位置对照 */
async function geometrySnapshot(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    };
    return [...document.querySelectorAll("#pages .page")].map((pg) => ({
      version: pg.dataset.version,
      lines: [...pg.querySelectorAll(".page-body .body-line")].map((el) => ({
        index: el.dataset.lineIndex,
        rect: rect(el),
        // 公开字符：不在任何 .ans-run 里的字符 / 引用
        tokens: [...el.querySelectorAll(".tok, .fn-ref")]
          .filter((n) => !n.closest(".ans-run"))
          .map((n) => ({ text: n.textContent, rect: rect(n) })),
      })),
      footnoteSlots: [...pg.querySelectorAll(".page-footnotes .fn-item")].map((el) => ({
        id: el.dataset.id || null,
        blank: el.classList.contains("is-blank"),
        rect: rect(el),
        text: el.textContent,
      })),
    }));
  });
}

function compareGeometry(teacher, student) {
  const problems = [];
  if (teacher.length !== student.length) {
    problems.push({ kind: "page-count", teacher: teacher.length, student: student.length });
    return problems;
  }
  teacher.forEach((tp, i) => {
    const sp = student[i];
    if (tp.lines.length !== sp.lines.length) {
      problems.push({ kind: "line-count", page: i + 1, teacher: tp.lines.length, student: sp.lines.length });
      return;
    }
    tp.lines.forEach((tl, j) => {
      const sl = sp.lines[j];
      if (tl.index !== sl.index ||
          Math.abs(tl.rect.y - sl.rect.y) > 0.6 ||
          Math.abs(tl.rect.h - sl.rect.h) > 0.6 ||
          Math.abs(tl.rect.w - sl.rect.w) > 0.6) {
        problems.push({ kind: "line-rect", page: i + 1, line: tl.index, teacher: tl.rect, student: sl.rect });
        return;
      }
      if (tl.tokens.length !== sl.tokens.length) {
        problems.push({ kind: "token-count", page: i + 1, line: tl.index, teacher: tl.tokens.length, student: sl.tokens.length });
        return;
      }
      tl.tokens.forEach((tk, k) => {
        const sk = sl.tokens[k];
        if (tk.text !== sk.text ||
            Math.abs(tk.rect.x - sk.rect.x) > 0.15 ||
            Math.abs(tk.rect.y - sk.rect.y) > 0.15) {
          problems.push({ kind: "token-rect", page: i + 1, line: tl.index, teacher: tk, student: sk });
        }
      });
    });
  });
  return problems;
}

async function setText(page, text) {
  await page.fill("#source-input", text);
  await page.waitForTimeout(220); // 120ms debounce + layout
  return getDebug(page);
}

async function setFontSize(page, size) {
  await page.evaluate((s) => {
    const el = document.getElementById("font-size");
    el.value = String(s);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, size);
  await page.waitForTimeout(220);
  return page.evaluate(() => window.__paginationDebug);
}

/** 在浏览器内核对每页 DOM：脚注集合与正文引用一致、页内无重复 */
async function auditPageDom(page) {
  return page.evaluate(() => {
    const out = [];
    document.querySelectorAll("#pages .page").forEach((pg, i) => {
      const bodyRefs = Array.from(pg.querySelectorAll(".page-body .fn-ref")).map((e) => e.dataset.ref);
      const seen = new Set();
      const uniqueOrdered = [];
      for (const id of bodyRefs) if (!seen.has(id)) { seen.add(id); uniqueOrdered.push(id); }

      const fnIds = Array.from(pg.querySelectorAll(".page-footnotes .fn-item")).map((e) => e.dataset.id);
      const dupFn = fnIds.filter((id, idx) => fnIds.indexOf(id) !== idx);

      out.push({
        page: i + 1,
        bodyRefCount: bodyRefs.length,
        uniqueOrdered,
        fnIds,
        dupFn,
        equal: JSON.stringify(uniqueOrdered) === JSON.stringify(fnIds),
        bodyLineCount: pg.querySelectorAll(".page-body .body-line").length,
      });
    });
    return out;
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1180, height: 980 }, deviceScaleFactor: 1 });
  page.on("pageerror", (e) => { failures++; console.error("  ❌ 页面 JS 错误:", e.message); });
  page.on("console", (m) => { if (m.type() === "error") console.error("  [browser console.error]", m.text()); });

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector("#pages .page", { timeout: 8000 });
  await page.waitForTimeout(400); // 等 document.fonts.ready 的防抖重排

  // ---------------------------------------------------------------
  section("A. 内置示例：基本分页与页内脚注一致性");
  let dbg = await getDebug(page);
  console.log("  示例分页:", dbg.pageCount, "页 /", dbg.lineCount, "视觉行 / A5高", dbg.a5HeightPx, "px");
  check("示例至少排出 3 页", dbg.pageCount >= 3, dbg.pageCount);
  check("没有纵向排不下的行", dbg.verticalIssues.length === 0, dbg.verticalIssues);
  check("没有横向溢出行", dbg.horizontalIssues.length === 0, dbg.horizontalIssues);

  let audit = await auditPageDom(page);
  check("每一页的脚注集合都与该页正文引用一致", audit.every((p) => p.equal), audit.filter((p) => !p.equal));
  check("任何一页的脚注都没有重复编号", audit.every((p) => p.dupFn.length === 0));
  check("每页至少有 1 个正文行", audit.every((p) => p.bodyLineCount > 0));

  // 连续性：页与页覆盖 1..N 行
  let contiguous = dbg.pages[0].startLine === 1;
  for (let i = 1; i < dbg.pages.length; i++) {
    if (dbg.pages[i].startLine !== dbg.pages[i - 1].endLine + 1) contiguous = false;
  }
  if (dbg.pages.length) {
    contiguous = contiguous && dbg.pages[dbg.pages.length - 1].endLine === dbg.lineCount;
  }
  check("所有页连续、不重不漏地覆盖全部视觉行", contiguous, dbg.pages.map((p) => [p.startLine, p.endLine]));

  // 最大性：被接受页高度 <= A5；若有下一行被拒，其试排高度 > A5(+容差)
  let maxima = true;
  for (const p of dbg.pages) {
    if (p.invalidLine) continue;
    if (p.acceptedHeightPx != null && p.acceptedHeightPx > dbg.a5HeightPx + 1.5) maxima = false;
    if (p.rejectHeightPx != null && p.rejectHeightPx <= dbg.a5HeightPx + 1) maxima = false;
  }
  check("每页都是最大可容纳连续前缀（采纳不超高、加下一行必超高）", maxima,
    dbg.pages.map((p) => ({ n: p.page, h: p.acceptedHeightPx, reject: p.rejectHeightPx })));

  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "sample-page1.png") });
  await page.screenshot({ path: path.join(SHOT_DIR, "ui-overview.png") });
  const midIdx = Math.floor(dbg.pageCount / 2);
  await page.locator("#pages .page").nth(midIdx).screenshot({ path: path.join(SHOT_DIR, `sample-page${midIdx + 1}.png`) });

  // ---------------------------------------------------------------
  section("B. 同号跨页讲义（专门构造）");
  const crossLines = [];
  for (let i = 1; i <= 46; i++) {
    crossLines.push(
      `第${i}段：社区夜校的大字讲义试排文字，学员翻到任何一页都能在页底看到本页脚注。同一条编号一会在很多段里重复出现。[^1]`
    );
    if (i % 7 === 0) crossLines.push("");
  }
  crossLines.push("最后一段引用另一条较长的脚注。[^2]");
  const crossText = crossLines.join("\n");

  // 通过 UI 填入，并填写两条脚注
  await setText(page, crossText);
  await page.fill('.note-field[data-id="1"] textarea', "这是编号一的脚注，内容中等长度，用来观察跨页时各页页底是否分别排出、且同页只排一次。");
  await page.fill('.note-field[data-id="2"] textarea', "另一条脚注。");
  await page.waitForTimeout(220);
  dbg = await getDebug(page);

  const pagesWith1 = dbg.pages.filter((p) => p.footnoteIds.includes("1")).map((p) => p.page);
  console.log("  含 [^1] 脚注的页:", pagesWith1.join(", "));
  check("编号 1 出现在至少两页（同号跨页）", pagesWith1.length >= 2, pagesWith1);
  check("跨页讲义无排不下的行", dbg.verticalIssues.length === 0, dbg.verticalIssues);
  check("跨页讲义无横向溢出", dbg.horizontalIssues.length === 0, dbg.horizontalIssues);

  audit = await auditPageDom(page);
  check("跨页讲义每页脚注仍与正文引用一致", audit.every((p) => p.equal));
  check("跨页讲义没有任何一页重复排出同一注号", audit.every((p) => p.dupFn.length === 0));
  // 每个正文有 [^1] 的页，脚注区恰好一个 [1]
  const oneOnce = audit
    .filter((p) => p.uniqueOrdered.includes("1"))
    .every((p) => p.fnIds.filter((x) => x === "1").length === 1);
  check("每个相关页的页底 [1] 恰好出现一次", oneOnce);

  // 截图前两页与跨页边界相邻两页
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "cross-page1.png") });
  if (pagesWith1.length >= 2) {
    const b = pagesWith1[1] - 1;
    await page.locator("#pages .page").nth(Math.max(0, b - 1)).screenshot({ path: path.join(SHOT_DIR, "cross-boundary-a.png") });
    await page.locator("#pages .page").nth(b).screenshot({ path: path.join(SHOT_DIR, "cross-boundary-b.png") });
  }

  // ---------------------------------------------------------------
  section("C. 空白页也放不下的行 -> 标记 + 停用打印 + 可恢复");
  await setText(page, "这是一行本身很短、但拖着一条超长脚注的测试行。[^9]");
  const longNote = "超长脚注内容。".repeat(180); // ~1620 字，必然超过整页
  await page.waitForSelector('.note-field[data-id="9"] textarea');
  await page.fill('.note-field[data-id="9"] textarea', longNote);
  await page.waitForTimeout(220);
  dbg = await getDebug(page);

  const printDisabledWhenBad = await page.$eval("#print-btn", (b) => b.disabled);
  const invalidPages = await page.$$eval(".page.is-invalid", (e) => e.length);
  const badLines = await page.$$eval(".body-line.line-bad", (e) => e.length);
  const issueItems = await page.$$eval("#issues-list .issue-item", (e) => e.length);

  check("报告 1 个纵向排不下问题", dbg.verticalIssues.length === 1, dbg.verticalIssues);
  check("打印按钮已停用", printDisabledWhenBad === true);
  check("预览中有 1 张标红的问题页", invalidPages === 1, invalidPages);
  check("问题行有 line-bad 标记", badLines === 1, badLines);
  check("问题面板列出问题", issueItems >= 1, issueItems);
  await page.locator("#pages .page.is-invalid").screenshot({ path: path.join(SHOT_DIR, "invalid-line.png") });

  // 即使绕过禁用按钮（模拟 Ctrl+P / 菜单打印），打印样式也只给停用说明页
  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(120);
  const blockedBodyClass = await page.$eval("body", (b) => b.classList.contains("print-blocked"));
  await page.pdf({ path: "/tmp/blocked.pdf", preferCSSPageSize: true, printBackground: true });
  const blockedPdf = await PDFDocument.load(fs.readFileSync("/tmp/blocked.pdf"));
  check("阻断时 body 带 print-blocked", blockedBodyClass);
  check("阻断时打印结果只有 1 页停用说明", blockedPdf.getPageCount() === 1, blockedPdf.getPageCount());
  await page.emulateMedia({ media: "screen" });

  // 缩短脚注后应恢复
  await page.fill('.note-field[data-id="9"] textarea', "短脚注。");
  await page.waitForTimeout(220);
  dbg = await getDebug(page);
  const printEnabledAfterFix = await page.$eval("#print-btn", (b) => b.disabled === false);
  check("缩短脚注后问题消失", dbg.verticalIssues.length === 0, dbg.verticalIssues);
  check("缩短脚注后打印恢复可用", printEnabledAfterFix);

  // ---------------------------------------------------------------
  section("D. 改字号后重新分页");
  // 回到示例
  await page.click("#load-sample-btn");
  await page.waitForTimeout(220);
  const d18 = await getDebug(page);
  const d28 = await setFontSize(page, 28);
  const d14 = await setFontSize(page, 14);
  console.log(`  14pt=${d14.pageCount}页, 18pt=${d18.pageCount}页, 28pt=${d28.pageCount}页`);
  check("字号变大页数不减少", d28.pageCount >= d18.pageCount, { p18: d18.pageCount, p28: d28.pageCount });
  check("字号变小页数不增多", d14.pageCount <= d18.pageCount, { p14: d14.pageCount, p18: d18.pageCount });
  check("28pt 下无横向溢出", d28.horizontalIssues.length === 0, d28.horizontalIssues);
  check("14pt 下无横向溢出", d14.horizontalIssues.length === 0);
  // 恢复 18
  await setFontSize(page, 18);

  // ---------------------------------------------------------------
  section("E. 打印一致性（print 媒体不溢出 + PDF 页数）");
  dbg = await getDebug(page);
  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(150);

  const overflow = await page.evaluate(() => {
    const bad = [];
    document.querySelectorAll("#pages .page").forEach((pg, i) => {
      // 打印 CSS 下页面仍是固定 A5；内容不应超出
      if (pg.scrollHeight > pg.clientHeight + 1) {
        bad.push({ page: i + 1, scrollHeight: pg.scrollHeight, clientHeight: pg.clientHeight });
      }
    });
    const measureHidden = getComputedStyle(document.getElementById("measure-stage")).display === "none";
    const headerHidden = getComputedStyle(document.querySelector(".app-header")).display === "none";
    return { bad, measureHidden, headerHidden };
  });
  check("print 媒体下测量台被隐藏", overflow.measureHidden);
  check("print 媒体下编辑顶栏被隐藏", overflow.headerHidden);
  check("print 媒体下没有任何 A5 页内容溢出", overflow.bad.length === 0, overflow.bad);

  await page.pdf({ path: PDF_PATH, preferCSSPageSize: true, printBackground: true });
  const pdfBytes = fs.readFileSync(PDF_PATH);
  const pdf = await PDFDocument.load(pdfBytes);
  const pdfPages = pdf.getPageCount();
  const p0 = pdf.getPage(0);
  const { width: pw, height: ph } = p0.getSize();
  console.log("  预览页数:", dbg.pageCount, " PDF 页数:", pdfPages, " 尺寸(pt):", pw.toFixed(1) + "x" + ph.toFixed(1));
  check("PDF 纸张为 A5（约 419.5×595.3pt）", Math.abs(pw - 419.5) < 1.5 && Math.abs(ph - 595.3) < 1.5, { pw, ph });
  check("导出的 PDF 页数与预览分页完全一致", pdfPages === dbg.pageCount, { pdfPages, preview: dbg.pageCount });

  await page.emulateMedia({ media: "screen" });

  // 额外：直接对“同号跨页”场景出一份 PDF 并核对页数
  section("F. 同号跨页讲义的 PDF 也与预览一致");
  await setText(page, crossText);
  await page.fill('.note-field[data-id="1"] textarea', "这是编号一的脚注，内容中等长度，用来观察跨页时各页页底是否分别排出、且同页只排一次。");
  await page.fill('.note-field[data-id="2"] textarea', "另一条脚注。");
  await page.waitForTimeout(220);
  const crossDbg = await getDebug(page);
  // 注意：page.pdf 默认用 print 媒体，但若测试此前显式 emulate 过 screen，
  // 该覆盖会持续生效，所以出 PDF 前必须显式切回 print。
  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(150);
  const pdf2Path = "/tmp/cross-handout.pdf";
  await page.pdf({ path: pdf2Path, preferCSSPageSize: true, printBackground: true });
  const pdf2 = await PDFDocument.load(fs.readFileSync(pdf2Path));
  check("跨页讲义 PDF 页数 == 预览页数", pdf2.getPageCount() === crossDbg.pageCount,
    { pdf: pdf2.getPageCount(), preview: crossDbg.pageCount });
  await page.emulateMedia({ media: "screen" });

  // ---------------------------------------------------------------
  section("G. 同页同号多次引用只排一次 + 编号空白归一化");
  await setText(page, "第一处[^7]和第二处[^7]在同一页，还有带空格的[^ 7 ]。");
  await page.waitForSelector('.note-field[data-id="7"] textarea');
  await page.fill('.note-field[data-id="7"] textarea', "第七条脚注只应在页底出现一次。");
  await page.waitForTimeout(200);
  const gAudit = await auditPageDom(page);
  check("同页多次引用 [^7] 时页底脚注恰好 1 条", gAudit.length === 1 && gAudit[0].fnIds.length === 1 && gAudit[0].fnIds[0] === "7", gAudit);
  check("正文里 3 个引用标记都被保留（含空格写法）", gAudit[0] && gAudit[0].bodyRefCount === 3, gAudit[0]);
  check("该场景无横向溢出", (await getDebug(page)).horizontalIssues.length === 0);

  // ---------------------------------------------------------------
  section("H. 窄屏（390px）布局不产生整页横向溢出");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const scroll = await page.evaluate(() => ({
    docScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  check("document 不出现横向溢出（A5 在预览区内滚动）", scroll.docScrollWidth <= scroll.innerWidth + 1, scroll);
  await page.screenshot({ path: path.join(SHOT_DIR, "mobile-390.png") });
  await page.setViewportSize({ width: 1180, height: 980 });
  await page.waitForTimeout(200);

  // =================================================================
  // 讲师版 / 学员版专项
  // =================================================================

  // 讲义：答案折行 + 公开文字 + 答案内引用 + 跨页同号脚注
  const VERSIONS_TEXT = (() => {
    const lines = [];
    lines.push("各位学员，今天先看一段带答案的原文。老师说这一句的答案是：" +
      "{{把字体调大，然后到设置里关掉自动更新，再回到首页确认图标没有变化并且能够正常打开}}" +
      "，答案后面这句公开文字要继续对齐在同一行里，看看学员版是否也留在原处。[^T1]");
    lines.push("");
    lines.push("第二段没有答案，只有公开正文，用来说明页界按讲师版计算之后，学员版也照样分页。[^T2]");
    for (let i = 1; i <= 18; i++) {
      lines.push(`第${i}段公开正文：社区夜校的讲义要能让老师和学员翻到同一页、对上同一行，` +
        `所以学员版必须沿用讲师版的页界，${i === 9 ? "这里的答案是{{按住电源键三秒再松开}}" : "正文照常连续排下去"}` +
        (i % 4 === 0 ? "。[^T1]" : "。"));
    }
    lines.push("最后一段的答案里引用一条只在答案中出现的脚注：{{这条脚注只给老师看[^T3]}}，后面还是公开文字。[^T2]");
    return lines.join("\n");
  })();

  const VERSIONS_NOTES = {
    T1: "公开引用与答案引用都会用到的一条同号脚注，同一页只排一次。",
    T2: "公开正文引用的另一条脚注。",
    T3: "只被答案引用的脚注，学员版应原位留白，不能出现编号或内容。",
  };

  async function loadVersionsFixture(page) {
    await setVersion(page, "teacher");
    await setText(page, VERSIONS_TEXT);
    for (const [id, value] of Object.entries(VERSIONS_NOTES)) {
      const sel = `.note-field[data-id="${id}"] textarea`;
      await page.waitForSelector(sel);
      await page.fill(sel, value);
    }
    await page.waitForTimeout(260);
    return getDebug(page);
  }

  // ---------------------------------------------------------------
  section("I. 讲师版 / 学员版共用页界，公开文字逐字符同位");
  let vdbg = await loadVersionsFixture(page);
  const wrappedAnswerLines = await page.evaluate(() => {
    // 讲师版里 .ans-run 落在几个不同行带（用于确认答案确实折行）
    const bands = new Set();
    document.querySelectorAll("#pages .page .ans-run").forEach((r) => {
      for (const rect of r.getClientRects()) bands.add(Math.round(rect.top));
    });
    return bands.size;
  });
  const teacherGeom = await geometrySnapshot(page);
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "teacher-page1.png") });
  const sdbg = await setVersion(page, "student");
  const studentGeom = await geometrySnapshot(page);
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "student-page1.png") });

  console.log("  讲师版 " + vdbg.pageCount + " 页 / 学员版 " + sdbg.pageCount + " 页");
  check("两版页数一致", vdbg.pageCount === sdbg.pageCount, { teacher: vdbg.pageCount, student: sdbg.pageCount });
  const breakKey = (dbg) => JSON.stringify(dbg.pages.map((p) => [p.startLine, p.endLine]));
  check("两版每页起止行完全一致（共用页界）", breakKey(vdbg) === breakKey(sdbg),
    { teacher: breakKey(vdbg), student: breakKey(sdbg) });
  check("两版每个正文整行位置 / 高度一致，公开字符逐字同位",
    compareGeometry(teacherGeom, studentGeom).length === 0,
    compareGeometry(teacherGeom, studentGeom).slice(0, 5));
  console.log("  讲师版答案底色跨 " + wrappedAnswerLines + " 个视觉行带");
  check("示例讲义的折行答案跨至少 2 个视觉行", wrappedAnswerLines >= 2, wrappedAnswerLines);

  // ---------------------------------------------------------------
  section("J. 学员版预览 / 打印都不含答案文字与答案内引用标记");
  const answerWords = ["把字体调大", "按住电源键三秒", "这条脚注只给老师看", "关掉自动更新"];
  const studentDom = await page.evaluate(() => {
    const preview = document.getElementById("pages");
    const bodyHtml = preview.innerHTML;
    const bodyText = preview.textContent;
    const blankHtml = [...preview.querySelectorAll(".fn-item.is-blank")].map((el) => el.innerHTML);
    const bodyRefs = [...preview.querySelectorAll(".page-body .fn-ref")].map((el) => el.dataset.ref);
    return { bodyHtml, bodyText, blankHtml, bodyRefs };
  });
  check("学员版预览 DOM 没有 .ans-run（答案容器）", !studentDom.bodyHtml.includes("ans-run"));
  check("学员版预览正文不含任何答案文字", answerWords.every((w) => !studentDom.bodyText.includes(w)), answerWords.filter((w) => studentDom.bodyText.includes(w)));
  check("学员版预览正文没有答案内的 [T3] 引用标记", !studentDom.bodyRefs.includes("T3"), studentDom.bodyRefs);
  check("学员版答案留白节点内部为空（不含答文字或标记）", studentDom.blankHtml.every((h) => h === ""), studentDom.blankHtml);
  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(150);
  const studentPrintText = await page.evaluate(() => document.getElementById("pages").textContent);
  await page.pdf({ path: "/tmp/student-handout.pdf", preferCSSPageSize: true, printBackground: true });
  await page.emulateMedia({ media: "screen" });
  check("print 媒体下学员版也不含答案文字", answerWords.every((w) => !studentPrintText.includes(w)));
  const studentPdf = await PDFDocument.load(fs.readFileSync("/tmp/student-handout.pdf"));
  check("学员版导出 PDF 页数与预览一致", studentPdf.getPageCount() === sdbg.pageCount,
    { pdf: studentPdf.getPageCount(), preview: sdbg.pageCount });

  // 用 pdfjs 读 PDF 文字层，确认打印件也没有答案与留白脚注
  let pdfTextReader = null;
  try {
    // pdfjs-dist 只发 ESM；用 require.resolve 找到路径后再按 file URL 载入，
    // 这样 NODE_PATH / 本地 node_modules 两种安装方式都能用。
    const { pathToFileURL } = require("url");
    const entry = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
    pdfTextReader = await import(pathToFileURL(entry).href);
  } catch (err) {
    console.warn("  （未安装 pdfjs-dist，跳过 PDF 文字层核对：" + err.message + "）");
  }  if (pdfTextReader) {
    const readPdfText = async (file) => {
      const doc = await pdfTextReader.getDocument({
        data: new Uint8Array(fs.readFileSync(file)),
        useSystemFonts: true,
      }).promise;
      const pages = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const pg = await doc.getPage(i);
        const tc = await pg.getTextContent();
        pages.push(tc.items.map((x) => x.str).join(""));
      }
      return pages;
    };
    const sPdfText = (await readPdfText("/tmp/student-handout.pdf")).join("\n");
    check("学员版 PDF 文字层不含答案文字", answerWords.every((w) => !sPdfText.includes(w)),
      answerWords.filter((w) => sPdfText.includes(w)));
    check("学员版 PDF 文字层不含留白脚注 T3 的编号与内容",
      !sPdfText.includes("T3") && !sPdfText.includes(VERSIONS_NOTES.T3));

    await setVersion(page, "teacher");
    await page.emulateMedia({ media: "print" });
    await page.waitForTimeout(150);
    await page.pdf({ path: "/tmp/teacher-handout.pdf", preferCSSPageSize: true, printBackground: true });
    await page.emulateMedia({ media: "screen" });
    const tPdfText = (await readPdfText("/tmp/teacher-handout.pdf")).join("\n");
    // 对照：讲师版 PDF 应出现答案内的 [T3] 引用与留白脚注内容（pdfjs 会把
    // 部分汉字映射成康熙部首，无法逐字比对，所以用编号与整体差异做对照）。
    check("讲师版 PDF 文字层带有答案内的 [T3] 引用（对照）", tPdfText.includes("T3"), tPdfText.slice(0, 200));
    check("讲师版 PDF 与学员版 PDF 的正文文字不同（学员版确实留白）", tPdfText !== sPdfText);
  }

  // ---------------------------------------------------------------
  section("K. 学员版页底只看本页公开引用；仅答案脚注原位留白");
  vdbg = await setVersion(page, "teacher");
  const tSlots = (await geometrySnapshot(page)).map((p) => p.footnoteSlots);
  const sSlotsGeom = await setVersion(page, "student");
  const sSlots = (await geometrySnapshot(page)).map((p) => p.footnoteSlots);

  let footnoteAuditOk = true;
  let pageFooterOk = true;
  const detail = [];
  for (let i = 0; i < sdbg.pages.length; i++) {
    const page = sdbg.pages[i];
    const publicSet = new Set(page.publicFootnoteIds);
    const visible = sSlots[i].filter((s) => !s.blank);
    const visibleIds = visible.map((s) => s.id);
    const expected = page.publicFootnoteIds;
    const blanks = sSlots[i].filter((s) => s.blank);
    const teacherSlotIds = tSlots[i].map((s) => s.id);
    detail.push({ page: i + 1, visibleIds, expected, blanks: blanks.length, teacherSlotIds });
    if (JSON.stringify(visibleIds) !== JSON.stringify(expected)) footnoteAuditOk = false;
    if (blanks.some((b) => b.text !== "")) footnoteAuditOk = false;
    // 学员版脚注槽位数 == 讲师版（留白占住位置与高度），且无编号重复
    if (sSlots[i].length !== tSlots[i].length) pageFooterOk = false;
    if (new Set(visibleIds).size !== visibleIds.length) pageFooterOk = false;
  }
  check("学员版每页页底只显示本页公开正文引用的脚注", footnoteAuditOk, detail);
  check("学员版留白槽位数量与讲师版一致、公开脚注不重复", pageFooterOk, detail);

  const anyBlank = sSlots.some((slots) => slots.some((s) => s.blank));
  check("讲义中存在“仅答案引用”的脚注，并已在学员版留白", anyBlank);
  // 留白槽位高度 == 讲师版同槽位高度（原位留白）
  let heightOk = true;
  for (let i = 0; i < sSlots.length; i++) {
    for (let k = 0; k < sSlots[i].length; k++) {
      const a = tSlots[i][k];
      const b = sSlots[i][k];
      if (Math.abs(a.rect.h - b.rect.h) > 0.6 || Math.abs(a.rect.y - b.rect.y) > 0.6) heightOk = false;
    }
  }
  check("留白槽位与讲师版同高同位（页底几何不变）", heightOk, tSlots.map((s, i) => ({ teacher: s.map((x) => x.rect.h), student: sSlots[i].map((x) => x.rect.h) })));

  // ---------------------------------------------------------------
  section("L. 含答案版超限 -> 两版都停用打印；答案内引用同号脚注逐页判断");
  // L1. 两版停用打印
  await setVersion(page, "teacher");
  await setText(page, "一行短正文，答案里带一条超长脚注：{{很长的答案[^HUGE]}}。");
  await page.waitForSelector('.note-field[data-id="HUGE"] textarea');
  await page.fill('.note-field[data-id="HUGE"] textarea', "超长答案脚注。".repeat(300));
  await page.waitForTimeout(300);
  const tBlocked = await page.evaluate(() => ({
    dbg: window.__paginationDebug,
    disabled: document.getElementById("print-btn").disabled,
    body: document.body.classList.contains("print-blocked"),
  }));
  await setVersion(page, "student");
  const sBlocked = await page.evaluate(() => ({
    dbg: window.__paginationDebug,
    disabled: document.getElementById("print-btn").disabled,
    body: document.body.classList.contains("print-blocked"),
    label: document.getElementById("print-btn-label").textContent,
  }));
  check("含答案版面超限时讲师版停用打印", tBlocked.dbg.verticalIssues.length === 1 && tBlocked.disabled && tBlocked.body, tBlocked.dbg.verticalIssues);
  check("同一超限下切换到学员版仍停用打印（共用页界）", sBlocked.disabled && sBlocked.body && sBlocked.dbg.verticalIssues.length === 1, sBlocked);
  check("学员版按钮文案随版本切换", sBlocked.label.includes("学员版"), sBlocked.label);
  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(120);
  await page.pdf({ path: "/tmp/blocked-student.pdf", preferCSSPageSize: true, printBackground: true });
  await page.emulateMedia({ media: "screen" });
  const blockedStudentPdf = await PDFDocument.load(fs.readFileSync("/tmp/blocked-student.pdf"));
  check("学员版阻断时打印结果只有 1 页停用说明", blockedStudentPdf.getPageCount() === 1, blockedStudentPdf.getPageCount());
  await page.locator("#pages .page.is-invalid").screenshot({ path: path.join(SHOT_DIR, "invalid-line-student.png") });

  // L2. 同一注号：一页公开引用、另一页只在答案里引用 —— 各页分别判断
  const sameIdLines = [];
  for (let i = 1; i <= 12; i++) sameIdLines.push(`公开段落${i}，引用同一注号[^SAME]。`);
  for (let i = 1; i <= 14; i++) sameIdLines.push(`中间第${i}行公开文字，不含任何注号。`);
  sameIdLines.push("这一行的答案里也引用同一个注号：{{老师答案[^SAME]}}。");
  sameIdLines.push("收尾公开文字。[^TAIL]");
  await setVersion(page, "teacher");
  await setText(page, sameIdLines.join("\n"));
  for (const [id, value] of Object.entries({
    SAME: "同号脚注：公开引用页要显示，答案引用页在学员版留白。",
    TAIL: "收尾公开脚注。",
  })) {
    const sel = `.note-field[data-id="${id}"] textarea`;
    await page.waitForSelector(sel);
    await page.fill(sel, value);
  }
  await page.waitForTimeout(300);
  const sameIdTeacher = await getDebug(page);
  const sameIdStudent = await setVersion(page, "student");
  const sameIdSlots = (await geometrySnapshot(page)).map((p) => p.footnoteSlots);
  const samePages = sameIdStudent.pages.filter((p) => p.footnoteIds.includes("SAME"));
  const publicPage = samePages.find((p) => p.publicFootnoteIds.includes("SAME"));
  const answerOnlyPage = samePages.find((p) => p.answerOnlyFootnoteIds.includes("SAME"));
  check("同号脚注确实同时出现在公开页与仅答案页", !!publicPage && !!answerOnlyPage,
    samePages.map((p) => ({ page: p.page, pub: p.publicFootnoteIds, only: p.answerOnlyFootnoteIds })));
  if (publicPage && answerOnlyPage) {
    const pubSlot = sameIdSlots[publicPage.page - 1].find((s) => s.id === "SAME");
    check("公开引用页的页底显示 [SAME] 与内容",
      !!pubSlot && !pubSlot.blank && pubSlot.text.includes("同号脚注"), pubSlot);
    const blankSlots = sameIdSlots[answerOnlyPage.page - 1].filter((s) => s.blank);
    check("仅答案引用页的学员版对 [SAME] 留白（无编号、无内容）",
      blankSlots.length >= 1 && blankSlots.every((s) => s.text === ""), blankSlots);
  }
  check("同号脚注两版页界仍一致",
    JSON.stringify(sameIdTeacher.pages.map((p) => [p.startLine, p.endLine])) ===
    JSON.stringify(sameIdStudent.pages.map((p) => [p.startLine, p.endLine])));
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "same-id-public.png") });

  // ---------------------------------------------------------------
  section("M. 答案语法错误提示不打乱排版，学员版也不泄露");
  await setVersion(page, "teacher");
  await setText(page, "公开开头{{没有闭合的答案[^U1] 后面还有公开文字");
  const unclosed = await getDebug(page);
  check("未闭合答案被提示", unclosed.answerIssues.some((x) => x.kind === "unclosed-answer"), unclosed.answerIssues);
  const unclosedIssues = await page.$$eval("#issues-list .warn-item", (els) => els.map((e) => e.textContent));
  check("问题面板给出可读提示", unclosedIssues.some((t) => t.includes("没有在同一行用")), unclosedIssues);
  await setVersion(page, "student");
  const unclosedStudent = await page.evaluate(() => document.getElementById("pages").textContent);
  check("未闭合的答案文字也不会出现在学员版", !unclosedStudent.includes("没有闭合的答案"));
  await setVersion(page, "teacher");

  // ---------------------------------------------------------------
  section("N. 验收场景：折行答案 + 跨页同号脚注，从网页试排并两版打印");
  const wrapLines = [];
  wrapLines.push("开场公开文字。" +
    "{{这一段答案会折成好几行，用来同时验证折行留白、行内公开文字定位，以及答案里的脚注[^W1]是否只在讲师版出现}}" +
    "答案后面的公开文字仍然要落在讲师版的同一位置。[^W1]");
  for (let i = 1; i <= 30; i++) {
    wrapLines.push(`第${i}行公开正文，带着同一个注号[^W1]，让它在多页页底分别排出，` +
      `同时${i === 12 ? "第12行还有一段折行答案{{答案十二要继续写满一行并且折到下一行去，看看学员版是否仍然对齐}}" : "保持普通正文"}` +
      (i % 5 === 0 ? "。" : "，继续写。"));
  }
  wrapLines.push("讲到这里再补一句仅答案用的提示：{{这条提示只给老师看，并引用一条只在答案中出现的注脚[^W2]}}，随后回到公开结尾。[^W1]");

  await setVersion(page, "teacher");
  await setText(page, wrapLines.join("\n"));
  for (const [id, value] of Object.entries({
    W1: "跨页同号脚注 W1：每个公开引用页都应排出，学员版也同样排出。",
    W2: "只在答案里引用的 W2：学员版不得出现。",
  })) {
    const sel = `.note-field[data-id="${id}"] textarea`;
    await page.waitForSelector(sel);
    await page.fill(sel, value);
  }
  await page.waitForTimeout(300);
  const wTeacher = await getDebug(page);
  const wTeacherGeom = await geometrySnapshot(page);
  const wTeacherFns = wTeacher.pages.filter((p) => p.footnoteIds.includes("W1"));
  console.log("  讲师版 " + wTeacher.pageCount + " 页，W1 出现在 " +
    wTeacherFns.map((p) => p.page).join("/") + " 页");

  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(150);
  await page.pdf({ path: "/tmp/accept-teacher.pdf", preferCSSPageSize: true, printBackground: true });
  await page.emulateMedia({ media: "screen" });
  const acceptTeacherPdf = await PDFDocument.load(fs.readFileSync("/tmp/accept-teacher.pdf"));
  check("验收讲义两版页数一致", (await setVersion(page, "student")).pageCount === wTeacher.pageCount);
  const wStudent = await getDebug(page);
  const wStudentGeom = await geometrySnapshot(page);
  check("验收讲义两版每页起止行一致",
    breakKey(wTeacher) === breakKey(wStudent), { teacher: breakKey(wTeacher), student: breakKey(wStudent) });
  check("验收讲义公开文字逐字符同位", compareGeometry(wTeacherGeom, wStudentGeom).length === 0,
    compareGeometry(wTeacherGeom, wStudentGeom).slice(0, 5));
  check("W1 在至少两页页底分别排出（跨页同号）", wTeacherFns.length >= 2, wTeacherFns.map((p) => p.page));
  check("学员版 W1 同样按公开引用页排出", wStudent.pages.filter((p) => p.publicFootnoteIds.includes("W1")).length === wTeacherFns.length);
  const wStudentBlankPages = wStudent.pages.filter((p) => p.answerOnlyFootnoteIds.includes("W2")).map((p) => p.page);
  check("仅答案引用的 W2 在学员版对应页留白", wStudentBlankPages.length >= 1, wStudentBlankPages);
  const wStudentText = await page.evaluate(() => document.getElementById("pages").textContent);
  check("验收讲义学员版不含两段答案文字", !wStudentText.includes("折成好几行") && !wStudentText.includes("答案十二") && !wStudentText.includes("只给老师看"));
  check("验收讲义学员版不含 W2 编号与内容", !wStudentText.includes("W2") && !wStudentText.includes("只在答案中出现的注脚"));

  await page.emulateMedia({ media: "print" });
  await page.waitForTimeout(150);
  await page.pdf({ path: "/tmp/accept-student.pdf", preferCSSPageSize: true, printBackground: true });
  await page.emulateMedia({ media: "screen" });
  const acceptStudentPdf = await PDFDocument.load(fs.readFileSync("/tmp/accept-student.pdf"));
  check("验收讲义学员版打印页数与预览一致", acceptStudentPdf.getPageCount() === wStudent.pageCount,
    { pdf: acceptStudentPdf.getPageCount(), preview: wStudent.pageCount });
  check("验收讲义讲师版 / 学员版打印页数相同", acceptTeacherPdf.getPageCount() === acceptStudentPdf.getPageCount(),
    { teacher: acceptTeacherPdf.getPageCount(), student: acceptStudentPdf.getPageCount() });
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "accept-student-page1.png") });
  await setVersion(page, "teacher");
  await page.locator("#pages .page").nth(0).screenshot({ path: path.join(SHOT_DIR, "accept-teacher-page1.png") });

  await page.click("#load-sample-btn");
  await page.waitForTimeout(300);
  await setVersion(page, "teacher");

  await browser.close();

  console.log("\n========================================");
  if (failures === 0) {
    console.log("全部核对通过 ✅  截图目录: " + SHOT_DIR + "  PDF: " + PDF_PATH);
  } else {
    console.error("共有 " + failures + " 项核对失败 ❌");
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error("验证脚本异常：", e);
  process.exit(2);
});
