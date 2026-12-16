/**
 * Kaneo -> Google Sheets Weekly Report Sync (Apps Script Web App)
 *
 * Weekly multi-tab report layout:
 * - Creates/updates ONLY the current week's tab (e.g. "W52 (14-12 - 20-12)") at position 0 (leftmost).
 * - Never modifies historical weekly tabs (W51, W50, ..., W1-2026).
 * - Columns A-H: [=COUNTA(A2:A)] | No | Task | Status | Start Date | Deadline | Pic | Note
 * - Optional Summary & All_Tasks tabs are placed at the far right if enabled.
 *
 * Setup:
 * 1. Open your Google Sheet -> Extensions -> Apps Script.
 * 2. Paste this file into Code.gs and save.
 * 3. Project Settings (gear icon) -> Script Properties -> Add:
 *      Property: SYNC_SECRET
 *      Value:    <same secret as SHEETS_SYNC_SECRET in sheets.env>
 * 4. Deploy -> New deployment -> Web app:
 *      Execute as: Me
 *      Who has access: Anyone
 *    Copy the Web App URL into SHEETS_WEBAPP_URL in sheets.env.
 */

const REPORT_COLORS = {
  headerBg: "#1C3473",
  headerFg: "#FFFFFF",
  sectionBg: "#D9DDF2",
  sectionFg: "#1C3473",
  parentBg: "#EEF2FB",
  parentFg: "#1A237E",
  zebraEven: "#FFFFFF",
  zebraOdd: "#F2F5FA",
  subtaskEven: "#FFFFFF",
  subtaskOdd: "#F8FAFD",
  subtaskFg: "#3C4043",
  subtaskNoFg: "#5F6368",
  border: "#D9E1F2",
  statuses: {
    Todo: { bg: "#E8EAED", fg: "#3C4043" },
    Doing: { bg: "#C9E2F8", fg: "#1155CC" },
    "In Review": { bg: "#E6D5F3", fg: "#674EA7" },
    Pending: { bg: "#FEF3C7", fg: "#B45309" },
    Planned: { bg: "#F1F3F4", fg: "#5F6368" },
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
    const reportTabName = payload.weekTabName || tabs.report || "Report";
    const insertReportFirst = payload.insertWeekTabFirst !== false;
    const summaryTabName = tabs.summary || "Summary";
    const rawTabName = tabs.raw || "All_Tasks";

    const reportRows = renderReportSheet(
      ss,
      reportTabName,
      payload.groups || [],
      insertReportFirst,
    );

    const summaryRows =
      payload.includeSummaryTab === true
        ? renderSummarySheet(
            ss,
            summaryTabName,
            payload.summary || {},
            payload.generatedAt || "",
            reportTabName,
          )
        : 0;

    const rawRows =
      payload.includeRawTab === true
        ? renderRawTasksSheet(ss, rawTabName, payload.allTasks || [])
        : 0;

    return jsonOut({
      ok: true,
      updatedAt: new Date().toISOString(),
      tabs: {
        report: { name: reportTabName, rows: reportRows },
        summary:
          payload.includeSummaryTab === true
            ? { name: summaryTabName, rows: summaryRows }
            : null,
        raw:
          payload.includeRawTab === true
            ? { name: rawTabName, rows: rawRows }
            : null,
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

function getOrCreateSheet(ss, name, insertIndex) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    if (typeof insertIndex === "number") {
      sheet = ss.insertSheet(name, insertIndex);
    } else {
      sheet = ss.insertSheet(name);
    }
  }
  return sheet;
}

function clearRowGroups(sheet) {
  const maxRows = sheet.getMaxRows();
  if (maxRows < 2) return;
  const scanLimit = Math.min(maxRows, Math.max(sheet.getLastRow(), 1) + 20);
  let r = 2;
  while (r <= scanLimit) {
    const depth = sheet.getRowGroupDepth(r);
    if (depth > 0) {
      let end = r;
      while (end + 1 <= scanLimit && sheet.getRowGroupDepth(end + 1) === depth) {
        end++;
      }
      sheet.getRange(r, 1, end - r + 1, 1).shiftRowGroupDepth(-depth);
      r = end + 1;
    } else {
      r++;
    }
  }
}

function resetSheet(sheet) {
  clearRowGroups(sheet);
  const bandings = sheet.getBandings();
  for (let i = 0; i < bandings.length; i++) {
    bandings[i].remove();
  }
  const maxRows = sheet.getMaxRows();
  const maxCols = sheet.getMaxColumns();
  if (maxRows > 0 && maxCols > 0) {
    sheet.getRange(1, 1, maxRows, maxCols).clearDataValidations();
  }
  sheet.clear();
  sheet.clearConditionalFormatRules();
}

function parseYmdDate(val, timeZone) {
  if (!val) return "";
  const m = /^(\d{4})[/-](\d{2})[/-](\d{2})$/.exec(String(val).trim());
  if (!m) return val;
  const normalized = m[1] + "/" + m[2] + "/" + m[3];
  return Utilities.parseDate(normalized, timeZone || "UTC", "yyyy/MM/dd");
}

/**
 * Renders a weekly report tab:
 * Cols A-H: [=COUNTA(A2:A)] | No | Task | Status | Start Date | Deadline | Pic | Note
 */
function renderReportSheet(ss, sheetName, groups, insertFirst) {
  const sheet = getOrCreateSheet(ss, sheetName, insertFirst ? 0 : ss.getNumSheets());
  const tz = ss.getSpreadsheetTimeZone();
  resetSheet(sheet);

  const values = [];
  const sectionRowIndices = [];
  const taskRowIndices = [];
  const taskMetaByRow = {};
  let maxSubtaskDepth = 0;

  values.push(["=COUNTA(A2:A)", "No", "Task", "Status", "Start Date", "Deadline", "Pic", "Note"]);

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    const tasks = group.tasks || [];
    if (tasks.length === 0 && group.hideWhenEmpty) continue;

    sectionRowIndices.push(values.length + 1);
    values.push([group.name || "", "", "", "", "", "", "", ""]);

    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      const rowNum = values.length + 1;
      const depth = Math.max(0, Number(t.depth || 0));
      const isParent = Boolean(t.isParent);
      if (depth > maxSubtaskDepth) maxSubtaskDepth = depth;
      taskRowIndices.push(rowNum);
      taskMetaByRow[rowNum] = { depth: depth, isParent: isParent };

      const noText =
        t.no !== undefined && t.no !== null ? String(t.no) : String(i + 1);
      const rawTitle = t.title || "";
      const displayTitle =
        depth > 0 ? "   ".repeat(depth) + "↳ " + rawTitle : rawTitle;

      values.push([
        "",
        noText,
        displayTitle,
        t.status || "Todo",
        parseYmdDate(t.startDate, tz),
        parseYmdDate(t.deadline, tz),
        t.pic || "",
        t.note || "",
      ]);
    }
  }

  const totalRows = values.length;
  const totalCols = 8;

  // Format No column as plain text BEFORE setValues so "1.10" is never coerced to 1.1
  if (totalRows > 1) {
    sheet.getRange(2, 2, totalRows - 1, 1).setNumberFormat("@");
  }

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

  if (totalRows > 1) {
    const bodyRows = totalRows - 1;
    const bgMatrix = [];
    const weightMatrix = [];
    const fgMatrix = [];

    const sectionSet = {};
    for (let s = 0; s < sectionRowIndices.length; s++) {
      sectionSet[sectionRowIndices[s]] = true;
    }

    const statusColors = REPORT_COLORS.statuses;
    let subtaskStripe = 0;
    for (let r = 2; r <= totalRows; r++) {
      if (sectionSet[r]) {
        subtaskStripe = 0;
        bgMatrix.push(Array(totalCols).fill(REPORT_COLORS.sectionBg));
        weightMatrix.push([
          "bold",
          "normal",
          "normal",
          "normal",
          "normal",
          "normal",
          "normal",
          "normal",
        ]);
        fgMatrix.push(Array(totalCols).fill(REPORT_COLORS.sectionFg));
      } else {
        const meta = taskMetaByRow[r] || { depth: 0, isParent: false };
        let rowBg;
        let rowWeight;
        let rowFg;

        if (meta.isParent) {
          subtaskStripe = 0;
          rowBg = Array(totalCols).fill(REPORT_COLORS.parentBg);
          rowWeight = [
            "normal",
            "bold",
            "bold",
            "normal",
            "normal",
            "normal",
            "normal",
            "normal",
          ];
          rowFg = [
            "#202124",
            REPORT_COLORS.parentFg,
            REPORT_COLORS.parentFg,
            "#202124",
            "#202124",
            "#202124",
            "#202124",
            "#202124",
          ];
        } else if (meta.depth > 0) {
          const sbg =
            subtaskStripe % 2 === 0
              ? REPORT_COLORS.subtaskEven
              : REPORT_COLORS.subtaskOdd;
          subtaskStripe++;
          rowBg = Array(totalCols).fill(sbg);
          rowWeight = Array(totalCols).fill("normal");
          rowFg = [
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskNoFg,
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskFg,
            REPORT_COLORS.subtaskFg,
          ];
        } else {
          subtaskStripe = 0;
          const bg = r % 2 === 1 ? REPORT_COLORS.zebraOdd : REPORT_COLORS.zebraEven;
          rowBg = Array(totalCols).fill(bg);
          rowWeight = Array(totalCols).fill("normal");
          rowFg = Array(totalCols).fill("#202124");
        }

        const st = values[r - 1][3];
        if (statusColors[st]) {
          rowBg[3] = statusColors[st].bg;
          rowFg[3] = statusColors[st].fg;
          rowWeight[3] = "bold";
        }
        bgMatrix.push(rowBg);
        weightMatrix.push(rowWeight);
        fgMatrix.push(rowFg);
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

    sheet.getRange(2, 1, bodyRows, 1).setHorizontalAlignment("left");
    sheet.getRange(2, 2, bodyRows, 1).setHorizontalAlignment("right");
    sheet.getRange(2, 3, bodyRows, 1).setHorizontalAlignment("left").setWrap(true);
    sheet.getRange(2, 4, bodyRows, 1).setHorizontalAlignment("center");
    sheet
      .getRange(2, 5, bodyRows, 2)
      .setHorizontalAlignment("center")
      .setNumberFormat("yyyy/mm/dd");
    sheet.getRange(2, 7, bodyRows, 1).setHorizontalAlignment("center");
    sheet.getRange(2, 8, bodyRows, 1).setHorizontalAlignment("left").setWrap(true);

    const statusList = ["Todo", "Doing", "In Review", "Pending", "Planned", "Completed"];
    const rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(statusList, true)
      .setAllowInvalid(true)
      .build();

    for (let i = 0; i < taskRowIndices.length; i++) {
      sheet.getRange(taskRowIndices[i], 4).setDataValidation(rule);
    }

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

    sheet.autoResizeRows(2, bodyRows);
    for (let s = 0; s < sectionRowIndices.length; s++) {
      sheet.setRowHeight(sectionRowIndices[s], 28);
    }

    // Native collapsible row groups under each parent task (stays expanded by default)
    if (maxSubtaskDepth > 0) {
      try {
        sheet.setRowGroupControlPosition(
          SpreadsheetApp.GroupControlTogglePosition.BEFORE,
        );
      } catch (_err) {
        // Fallback to spreadsheet default control position
      }
      for (let level = 1; level <= maxSubtaskDepth; level++) {
        let r = 2;
        while (r <= totalRows) {
          const meta = taskMetaByRow[r];
          if (meta && meta.depth >= level) {
            let end = r;
            while (
              end + 1 <= totalRows &&
              taskMetaByRow[end + 1] &&
              taskMetaByRow[end + 1].depth >= level
            ) {
              end++;
            }
            sheet.getRange(r, 1, end - r + 1, 1).shiftRowGroupDepth(1);
            r = end + 1;
          } else {
            r++;
          }
        }
      }
    }
  }

  const widths = [130, 48, 420, 110, 105, 105, 95, 320];
  for (let c = 0; c < widths.length; c++) {
    sheet.setColumnWidth(c + 1, widths[c]);
  }

  return totalRows;
}

/**
 * Renders Summary tab at the far right (current week breakdown by Project and Pic).
 */
function renderSummarySheet(ss, sheetName, summary, generatedAt, weekTabName) {
  const sheet = getOrCreateSheet(ss, sheetName, ss.getNumSheets());
  resetSheet(sheet);

  const rows = [];
  rows.push([
    "KANEO WEEKLY SUMMARY — " + (weekTabName || ""),
    "",
    "",
    "",
    "",
    "",
    "Updated:",
    generatedAt,
  ]);
  rows.push(["", "", "", "", "", "", "", ""]);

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
  const totals = summary.totals || {
    total: 0,
    todo: 0,
    doing: 0,
    inReview: 0,
    completed: 0,
    overdue: 0,
  };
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

  sheet
    .getRange(1, 1, 1, 8)
    .setBackground(REPORT_COLORS.headerBg)
    .setFontColor("#FFFFFF")
    .setFontWeight("bold");
  sheet.setRowHeight(1, 32);

  sheet
    .getRange(3, 1, 1, 8)
    .setBackground(REPORT_COLORS.sectionBg)
    .setFontColor(REPORT_COLORS.sectionFg)
    .setFontWeight("bold");
  const totalRowIdx = 4 + byProject.length;
  sheet.getRange(totalRowIdx, 1, 1, 8).setBackground("#F2F5FA").setFontWeight("bold");

  sheet
    .getRange(picHeaderRow, 1, 1, 8)
    .setBackground(REPORT_COLORS.sectionBg)
    .setFontColor(REPORT_COLORS.sectionFg)
    .setFontWeight("bold");

  sheet.getRange(4, 2, rows.length - 3, 6).setHorizontalAlignment("center");
  sheet.getRange(4, 8, rows.length - 3, 1).setNumberFormat("0%").setHorizontalAlignment("center");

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
 * Renders All_Tasks raw table at the far right (if enabled).
 */
function renderRawTasksSheet(ss, sheetName, tasks) {
  const sheet = getOrCreateSheet(ss, sheetName, ss.getNumSheets());
  const tz = ss.getSpreadsheetTimeZone();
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
    "Completed Week",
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
      parseYmdDate(t.startDate, tz),
      parseYmdDate(t.deadline, tz),
      t.completedWeek || "",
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
    sheet
      .getRange(2, 12, rows.length - 1, 2)
      .setNumberFormat("yyyy/mm/dd")
      .setHorizontalAlignment("center");
  }

  return rows.length;
}
