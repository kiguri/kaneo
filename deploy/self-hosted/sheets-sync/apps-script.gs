/**
 * Kaneo -> Google Sheets Report Sync (Apps Script Web App)
 *
 * Setup:
 * 1. Open your Google Sheet -> Extensions -> Apps Script.
 * 2. Paste this file into Code.gs and save.
 * 3. Project Settings (gear icon) -> Script Properties -> Add:
 *      Property: SYNC_SECRET
 *      Value:    <same random secret as SHEETS_SYNC_SECRET in sheets.env>
 * 4. Deploy -> New deployment -> Web app:
 *      Execute as: Me
 *      Who has access: Anyone
 *    Copy the Web App URL (https://script.google.com/macros/s/.../exec)
 *    into SHEETS_WEBAPP_URL in sheets.env.
 */

const REPORT_COLORS = {
  headerBg: "#1C3473",
  headerFg: "#FFFFFF",
  sectionBg: "#D9DDF2",
  sectionFg: "#1C3473",
  zebraEven: "#FFFFFF",
  zebraOdd: "#F2F5FA",
  border: "#D9E1F2",
  statuses: {
    Todo: { bg: "#E8EAED", fg: "#3C4043" },
    Doing: { bg: "#C9E2F8", fg: "#1155CC" },
    "In Review": { bg: "#E6D5F3", fg: "#674EA7" },
    Completed: { bg: "#CBEAD1", fg: "#137333" },
  },
};

function doGet() {
  return jsonOut({ ok: true, service: "kaneo-sheets-sync" });
}

function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : "";
    if (!raw) return jsonOut({ ok: false, error: "Empty request body" });

    const payload = JSON.parse(raw);
    const expectedSecret = PropertiesService.getScriptProperties().getProperty("SYNC_SECRET");
    if (!expectedSecret) {
      return jsonOut({ ok: false, error: "SYNC_SECRET is not set in Script Properties" });
    }
    if (!payload.secret || payload.secret !== expectedSecret) {
      return jsonOut({ ok: false, error: "Unauthorized" });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tabs = payload.tabs || {};
    const reportTabName = tabs.report || "Report";
    const summaryTabName = tabs.summary || "Summary";
    const rawTabName = tabs.raw || "All_Tasks";

    const reportRows = renderReportSheet(ss, reportTabName, payload.groups || []);
    const summaryRows = renderSummarySheet(ss, summaryTabName, payload.summary || {}, payload.generatedAt || "");
    const rawRows =
      payload.includeRawTab !== false
        ? renderRawTasksSheet(ss, rawTabName, payload.allTasks || [])
        : 0;

    return jsonOut({
      ok: true,
      updatedAt: new Date().toISOString(),
      tabs: {
        report: { name: reportTabName, rows: reportRows },
        summary: { name: summaryTabName, rows: summaryRows },
        raw: payload.includeRawTab !== false ? { name: rawTabName, rows: rawRows } : null,
      },
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}

function getOrCreateSheet(ss, name) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  return sheet;
}

function resetSheet(sheet) {
  const bandings = sheet.getBandings();
  for (let i = 0; i < bandings.length; i++) {
    bandings[i].remove();
  }
  sheet.clear();
  sheet.clearConditionalFormatRules();
}

/**
 * Renders the main Report tab matching the PODLOVERS REPORT layout:
 * Cols A-H: [=COUNTA(A2:A)] | No | Task | Status | Start Date | Deadline | Pic | Note
 */
function renderReportSheet(ss, sheetName, groups) {
  const sheet = getOrCreateSheet(ss, sheetName);
  resetSheet(sheet);

  const values = [];
  const sectionRowIndices = [];
  const taskRowIndices = [];

  // Row 1: Header (A1 holds formula counting non-empty project group headers in Col A)
  values.push(["=COUNTA(A2:A)", "No", "Task", "Status", "Start Date", "Deadline", "Pic", "Note"]);

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    const tasks = group.tasks || [];
    if (tasks.length === 0 && group.hideWhenEmpty) continue;

    sectionRowIndices.push(values.length + 1); // 1-based row index
    values.push([group.name || "", "", "", "", "", "", "", ""]);

    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      taskRowIndices.push(values.length + 1);
      values.push([
        "",
        t.no !== undefined && t.no !== null ? t.no : i + 1,
        t.title || "",
        t.status || "Todo",
        t.startDate || "",
        t.deadline || "",
        t.pic || "",
        t.note || "",
      ]);
    }
  }

  const totalRows = values.length;
  const totalCols = 8;

  const fullRange = sheet.getRange(1, 1, totalRows, totalCols);
  fullRange.setValues(values);
  fullRange.setFontFamily("Roboto");
  fullRange.setFontSize(10);
  fullRange.setVerticalAlignment("middle");

  // Header styling (Row 1)
  const headerRange = sheet.getRange(1, 1, 1, totalCols);
  headerRange.setBackground(REPORT_COLORS.headerBg);
  headerRange.setFontColor(REPORT_COLORS.headerFg);
  headerRange.setFontWeight("bold");
  headerRange.setHorizontalAlignment("left");
  sheet.getRange(1, 1).setHorizontalAlignment("right");
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 32);

  // Build row backgrounds & styling for body rows
  if (totalRows > 1) {
    const bodyRows = totalRows - 1;
    const bgMatrix = [];
    const weightMatrix = [];
    const fgMatrix = [];

    const sectionSet = {};
    for (let s = 0; s < sectionRowIndices.length; s++) {
      sectionSet[sectionRowIndices[s]] = true;
    }

    for (let r = 2; r <= totalRows; r++) {
      if (sectionSet[r]) {
        bgMatrix.push(Array(totalCols).fill(REPORT_COLORS.sectionBg));
        weightMatrix.push(["bold", "normal", "normal", "normal", "normal", "normal", "normal", "normal"]);
        fgMatrix.push(Array(totalCols).fill(REPORT_COLORS.sectionFg));
      } else {
        const bg = r % 2 === 1 ? REPORT_COLORS.zebraOdd : REPORT_COLORS.zebraEven;
        bgMatrix.push(Array(totalCols).fill(bg));
        weightMatrix.push(Array(totalCols).fill("normal"));
        fgMatrix.push(Array(totalCols).fill("#202124"));
      }
    }

    const bodyRange = sheet.getRange(2, 1, bodyRows, totalCols);
    bodyRange.setBackgrounds(bgMatrix);
    bodyRange.setFontWeights(weightMatrix);
    bodyRange.setFontColors(fgMatrix);
    bodyRange.setBorder(
      true,
      true,
      true,
      true,
      true,
      true,
      REPORT_COLORS.border,
      SpreadsheetApp.BorderStyle.SOLID,
    );

    // Column alignments & wrapping
    sheet.getRange(2, 1, bodyRows, 1).setHorizontalAlignment("left");
    sheet.getRange(2, 2, bodyRows, 1).setHorizontalAlignment("right");
    sheet.getRange(2, 3, bodyRows, 1).setHorizontalAlignment("left").setWrap(true);
    sheet.getRange(2, 4, bodyRows, 1).setHorizontalAlignment("center");
    sheet.getRange(2, 5, bodyRows, 2).setHorizontalAlignment("center").setNumberFormat("@");
    sheet.getRange(2, 7, bodyRows, 1).setHorizontalAlignment("center");
    sheet.getRange(2, 8, bodyRows, 1).setHorizontalAlignment("left").setWrap(true);

    // Status dropdown validation on task rows + color formatting
    const statusList = ["Todo", "Doing", "In Review", "Completed"];
    const rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(statusList, true)
      .setAllowInvalid(true)
      .build();

    const statusColors = REPORT_COLORS.statuses;
    for (let i = 0; i < taskRowIndices.length; i++) {
      const rowNum = taskRowIndices[i];
      const cell = sheet.getRange(rowNum, 4);
      cell.setDataValidation(rule);
      const val = values[rowNum - 1][3];
      if (statusColors[val]) {
        cell.setBackground(statusColors[val].bg);
        cell.setFontColor(statusColors[val].fg);
        cell.setFontWeight("bold");
      }
    }

    // Conditional formatting so manual dropdown edits keep exact colors too
    const statusRange = sheet.getRange(2, 4, bodyRows, 1);
    const cfRules = statusList.map(function (st) {
      return SpreadsheetApp.newConditionalFormatRule()
        .whenTextEqualTo(st)
        .setBackground(statusColors[st].bg)
        .setFontColor(statusColors[st].fg)
        .setBold(true)
        .setRanges([statusRange])
        .build();
    });
    sheet.setConditionalFormatRules(cfRules);

    for (let s = 0; s < sectionRowIndices.length; s++) {
      sheet.setRowHeight(sectionRowIndices[s], 28);
    }
    sheet.autoResizeRows(2, bodyRows);
  }

  // Clean column widths matching PODLOVERS REPORT
  const widths = [130, 42, 390, 110, 105, 105, 95, 420];
  for (let c = 0; c < widths.length; c++) {
    sheet.setColumnWidth(c + 1, widths[c]);
  }

  return totalRows;
}

/**
 * Renders the Summary tab (overview by Project and by Pic, including overdue counts).
 */
function renderSummarySheet(ss, sheetName, summary, generatedAt) {
  const sheet = getOrCreateSheet(ss, sheetName);
  resetSheet(sheet);

  const rows = [];
  rows.push(["KANEO REPORT SUMMARY", "", "", "", "", "", "Updated:", generatedAt]);
  rows.push(["", "", "", "", "", "", "", ""]);

  // Table 1: By Project
  rows.push(["By Project", "Total", "Todo", "Doing", "In Review", "Completed", "Overdue", "Done %"]);
  const byProject = summary.byProject || [];
  for (let i = 0; i < byProject.length; i++) {
    const p = byProject[i];
    rows.push([
      p.name,
      p.total,
      p.todo,
      p.doing,
      p.inReview,
      p.completed,
      p.overdue,
      p.total > 0 ? p.completed / p.total : 0,
    ]);
  }
  const totals = summary.totals || { total: 0, todo: 0, doing: 0, inReview: 0, completed: 0, overdue: 0 };
  rows.push([
    "TOTAL",
    totals.total,
    totals.todo,
    totals.doing,
    totals.inReview,
    totals.completed,
    totals.overdue,
    totals.total > 0 ? totals.completed / totals.total : 0,
  ]);

  rows.push(["", "", "", "", "", "", "", ""]);

  // Table 2: By Pic
  const picHeaderRow = rows.length + 1;
  rows.push(["By Pic", "Total", "Todo", "Doing", "In Review", "Completed", "Overdue", "Done %"]);
  const byPic = summary.byPic || [];
  for (let i = 0; i < byPic.length; i++) {
    const m = byPic[i];
    rows.push([
      m.name,
      m.total,
      m.todo,
      m.doing,
      m.inReview,
      m.completed,
      m.overdue,
      m.total > 0 ? m.completed / m.total : 0,
    ]);
  }

  const range = sheet.getRange(1, 1, rows.length, 8);
  range.setValues(rows);
  range.setFontFamily("Roboto");
  range.setFontSize(10);
  range.setVerticalAlignment("middle");

  // Title banner
  sheet.getRange(1, 1, 1, 8).setBackground(REPORT_COLORS.headerBg).setFontColor("#FFFFFF").setFontWeight("bold");
  sheet.setRowHeight(1, 32);

  // Table headers
  sheet.getRange(3, 1, 1, 8).setBackground(REPORT_COLORS.sectionBg).setFontColor(REPORT_COLORS.sectionFg).setFontWeight("bold");
  const totalRowIdx = 4 + byProject.length;
  sheet.getRange(totalRowIdx, 1, 1, 8).setBackground("#F2F5FA").setFontWeight("bold");

  sheet.getRange(picHeaderRow, 1, 1, 8).setBackground(REPORT_COLORS.sectionBg).setFontColor(REPORT_COLORS.sectionFg).setFontWeight("bold");

  // Align numbers & percentages
  sheet.getRange(4, 2, rows.length - 3, 6).setHorizontalAlignment("center");
  sheet.getRange(4, 8, rows.length - 3, 1).setNumberFormat("0%").setHorizontalAlignment("center");

  // Highlight overdue > 0 in soft red
  const overdueRange = sheet.getRange(4, 7, rows.length - 3, 1);
  const overdueRule = SpreadsheetApp.newConditionalFormatRule()
    .whenNumberGreaterThan(0)
    .setBackground("#FCE8E6")
    .setFontColor("#C5221F")
    .setBold(true)
    .setRanges([overdueRange])
    .build();
  sheet.setConditionalFormatRules([overdueRule]);

  const widths = [180, 75, 75, 75, 90, 95, 85, 85];
  for (let c = 0; c < widths.length; c++) {
    sheet.setColumnWidth(c + 1, widths[c]);
  }
  sheet.setFrozenRows(1);

  return rows.length;
}

/**
 * Renders All_Tasks raw table (for Pivot Tables / QUERY / filtering by Type, Repo, Branch, PR).
 */
function renderRawTasksSheet(ss, sheetName, tasks) {
  const sheet = getOrCreateSheet(ss, sheetName);
  resetSheet(sheet);

  const headers = [
    "Ticket",
    "Project",
    "Title",
    "Status",
    "Kaneo Status",
    "Pic",
    "Assignee",
    "Type",
    "Repo",
    "Branch",
    "Priority",
    "Start Date",
    "Deadline",
    "Overdue",
    "PR Status",
    "PR Links",
    "Note",
    "Task URL",
  ];

  const rows = [headers];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    rows.push([
      t.ticket || "",
      t.project || "",
      t.title || "",
      t.reportStatus || "",
      t.rawStatus || "",
      t.pic || "",
      t.assignee || "",
      t.type || "",
      t.repo || "",
      t.branch || "",
      t.priority || "",
      t.startDate || "",
      t.deadline || "",
      t.overdue ? "YES" : "",
      t.prStatus || "",
      t.prLinks || "",
      t.note || "",
      t.taskUrl || "",
    ]);
  }

  const range = sheet.getRange(1, 1, rows.length, headers.length);
  range.setValues(rows);
  range.setFontFamily("Roboto");
  range.setFontSize(10);
  range.setVerticalAlignment("middle");

  sheet
    .getRange(1, 1, 1, headers.length)
    .setBackground(REPORT_COLORS.headerBg)
    .setFontColor("#FFFFFF")
    .setFontWeight("bold");
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 30);

  if (rows.length > 1) {
    sheet.getRange(2, 12, rows.length - 1, 2).setNumberFormat("@").setHorizontalAlignment("center");
  }

  return rows.length;
}
