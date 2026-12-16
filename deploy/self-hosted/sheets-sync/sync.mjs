#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_DIR =
  process.env.KANEO_SHEETS_SYNC_DIR ||
  path.join(os.homedir(), ".config", "kaneo-sheets-sync");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const ENV_PATH = path.join(CONFIG_DIR, "sheets.env");
const STATE_PATH =
  process.env.KANEO_SHEETS_STATE_PATH || path.join(CONFIG_DIR, "state.json");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const DAEMON = args.has("--daemon");
const FORCE = args.has("--force");
const INTERVAL_SEC = Math.max(
  60,
  Number(process.env.SYNC_INTERVAL_SECONDS || "900") || 900,
);

const TYPE_LABELS = new Set([
  "feat",
  "fix",
  "docs",
  "refactor",
  "chore",
  "perf",
  "research",
]);

const DEFAULT_STATUS_LABELS = {
  "to-do": "Todo",
  "in-progress": "Doing",
  "in-review": "In Review",
  done: "Completed",
  planned: "Planned",
  archived: "Archived",
};

const DEFAULT_STATUS_ORDER = {
  "in-progress": 0,
  "in-review": 1,
  "to-do": 2,
  done: 3,
  planned: 4,
  archived: 5,
};

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

function saveJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function getDatePartsInTz(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  return {
    year: Number(parts.find((p) => p.type === "year")?.value),
    month: Number(parts.find((p) => p.type === "month")?.value),
    day: Number(parts.find((p) => p.type === "day")?.value),
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDateYmd(isoStr, timeZone) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const { year, month, day } = getDatePartsInTz(d, timeZone);
  return `${year}/${pad2(month)}/${pad2(day)}`;
}

function formatTimestamp(date, timeZone) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

/**
 * Computes weekly tab metadata in the target timezone (Monday-based week).
 * Tab name format: e.g. "W52 (14-12 - 20-12)".
 */
function computeWeekInfo(date, timeZone, weeklyConfig) {
  const { year, month, day } = getDatePartsInTz(date, timeZone);
  const utcDay = new Date(Date.UTC(year, month - 1, day));
  const dow = utcDay.getUTCDay() || 7; // Mon=1 .. Sun=7

  // Monday of this week
  const monday = new Date(utcDay);
  monday.setUTCDate(utcDay.getUTCDate() - (dow - 1));

  // End day of week range shown in tab title (default 7 = Sunday; set 6 for Saturday)
  const endOffset = (Number(weeklyConfig?.weekEndDay) === 6 ? 6 : 7) - 1;
  const weekEnd = new Date(monday);
  weekEnd.setUTCDate(monday.getUTCDate() + endOffset);

  // Standard ISO-8601 week number (Thursday determines ISO week-year)
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const isoYear = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const isoWeek1Mon = new Date(jan4);
  isoWeek1Mon.setUTCDate(jan4.getUTCDate() - (jan4Dow - 1));
  const isoWeek =
    1 + Math.round((monday.getTime() - isoWeek1Mon.getTime()) / (7 * 86400000));

  const offsetMap = weeklyConfig?.weekNumberOffsetByYear || {};
  const offset = Number(offsetMap[String(isoYear)] ?? 0);
  const displayWeek = isoWeek + offset;

  const monD = pad2(monday.getUTCDate());
  const monM = pad2(monday.getUTCMonth() + 1);
  const endD = pad2(weekEnd.getUTCDate());
  const endM = pad2(weekEnd.getUTCMonth() + 1);

  const tabName = `W${displayWeek} (${monD}-${monM} - ${endD}-${endM})`;
  const weekKey = `${isoYear}-W${pad2(displayWeek)}`;
  const weekStartYmd = `${monday.getUTCFullYear()}/${monM}/${monD}`;
  const weekEndYmd = `${weekEnd.getUTCFullYear()}/${endM}/${endD}`;

  return { tabName, weekKey, isoYear, displayWeek, weekStartYmd, weekEndYmd };
}

function resolvePicName(assigneeName, picNames) {
  if (!assigneeName) return "";
  const trimmed = String(assigneeName).trim();
  if (!trimmed) return "";
  for (const [full, shortName] of Object.entries(picNames || {})) {
    if (full.toLowerCase() === trimmed.toLowerCase()) return shortName;
  }
  const words = trimmed.split(/\s+/);
  return words[words.length - 1] || trimmed;
}

function cleanDescriptionToNote(rawDescription, maxLen) {
  if (!rawDescription) return "";
  let text = String(rawDescription).replace(/\r\n/g, "\n").trim();
  if (text.startsWith("**GitHub PR:**")) {
    const sep = text.indexOf("\n---\n");
    text = sep !== -1 ? text.slice(sep + 5).trim() : "";
  }
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]")
    .replace(/<img\b[^>]*>/gi, "[image]")
    .replace(/<[^>]+>/g, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function summarizePrStatus(externalLinks) {
  const prs = (externalLinks || []).filter(
    (l) => l.resourceType === "pull_request",
  );
  if (prs.length === 0) return { prStatus: "", prLinks: "" };
  const phases = prs.map((l) => {
    const m = l.metadata || {};
    if (m.merged === true) return "merged";
    if (m.state === "open") return m.draft ? "draft" : "open";
    if (m.state === "closed") return "closed";
    return "linked";
  });
  let agg = "linked";
  if (phases.every((p) => p === "merged")) agg = "merged";
  else if (phases.includes("open")) agg = "open";
  else if (phases.includes("draft")) agg = "draft";
  else if (phases.includes("closed")) agg = "closed";
  return {
    prStatus: `${agg} (${prs.length})`,
    prLinks: prs.map((l) => l.url).join("\n"),
  };
}

function inferInitialCompletedWeek(task, timeZone, weeklyConfig) {
  // Best-effort timestamp for tasks already "done" before state tracking started:
  // use latest external link update or task createdAt.
  const candidates = [];
  if (task.createdAt) candidates.push(Date.parse(task.createdAt));
  for (const link of task.externalLinks || []) {
    if (link.updatedAt) candidates.push(Date.parse(link.updatedAt));
  }
  const valid = candidates.filter((n) => Number.isFinite(n));
  const bestDate = valid.length ? new Date(Math.max(...valid)) : new Date();
  return computeWeekInfo(bestDate, timeZone, weeklyConfig).weekKey;
}

function createKaneoClient(apiUrl, apiKey, signal) {
  const base = apiUrl.replace(/\/+$/, "");

  async function get(routePath) {
    const res = await fetch(`${base}${routePath}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      throw new Error(
        `Kaneo GET ${routePath} failed (${res.status}): ${typeof data === "string" ? data : JSON.stringify(data)}`,
      );
    }
    return data;
  }

  async function listProjectTasks(projectId) {
    const tasks = [];
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const res = await get(
        `/task/tasks/${encodeURIComponent(projectId)}?limit=100&page=${page}`,
      );
      const data = res?.data;
      if (data) {
        for (const col of data.columns || []) {
          for (const t of col.tasks || []) tasks.push(t);
        }
        for (const t of data.plannedTasks || []) tasks.push(t);
        for (const t of data.archivedTasks || []) tasks.push(t);
      }
      totalPages = res?.pagination?.totalPages || 1;
      page += 1;
    }
    return tasks;
  }

  return {
    listProjects: (workspaceId) =>
      get(`/project?workspaceId=${encodeURIComponent(workspaceId)}`),
    listWorkspaceMembers: (workspaceId) =>
      get(`/workspace/${encodeURIComponent(workspaceId)}/members`),
    listProjectTasks,
    listProjectRelations: (projectId) =>
      get(`/task-relation/project/${encodeURIComponent(projectId)}`),
    listCustomFieldValues: (projectId) =>
      get(`/custom-field/project/${encodeURIComponent(projectId)}/values`),
  };
}

function emptyBucket(name) {
  return {
    name,
    total: 0,
    todo: 0,
    doing: 0,
    inReview: 0,
    completed: 0,
    overdue: 0,
  };
}

function addTaskToBucket(bucket, reportStatus, isOverdue) {
  bucket.total += 1;
  if (reportStatus === "Todo") bucket.todo += 1;
  else if (reportStatus === "Doing") bucket.doing += 1;
  else if (reportStatus === "In Review") bucket.inReview += 1;
  else if (reportStatus === "Completed") bucket.completed += 1;
  if (isOverdue) bucket.overdue += 1;
}

async function runSyncOnce(signal) {
  loadEnvFile(ENV_PATH);
  const config = loadJson(CONFIG_PATH, null);
  if (!config) {
    throw new Error(`Missing config file: ${CONFIG_PATH}`);
  }

  const apiKey = process.env.KANEO_API_KEY?.trim();
  const webAppUrl = process.env.SHEETS_WEBAPP_URL?.trim();
  const syncSecret = process.env.SHEETS_SYNC_SECRET?.trim();
  if (!apiKey) throw new Error(`Missing KANEO_API_KEY in env or ${ENV_PATH}`);
  if (!DRY_RUN && (!webAppUrl || !syncSecret)) {
    throw new Error(
      `Missing SHEETS_WEBAPP_URL or SHEETS_SYNC_SECRET in env or ${ENV_PATH}`,
    );
  }

  const kaneoApiUrl = process.env.KANEO_API_URL?.trim() || config.kaneoApiUrl;
  const clientBaseUrl = (
    process.env.KANEO_CLIENT_URL ||
    config.kaneoClientUrl ||
    ""
  ).replace(/\/+$/, "");
  const timeZone = config.timeZone || "Asia/Ho_Chi_Minh";
  const weeklyCfg = config.weekly || { enabled: true };
  const weeklyEnabled = weeklyCfg.enabled !== false;
  const now = new Date();
  const currentWeek = computeWeekInfo(now, timeZone, weeklyCfg);
  const todayYmd = formatDateYmd(now.toISOString(), timeZone);

  const statusLabels = {
    ...DEFAULT_STATUS_LABELS,
    ...(config.statusLabels || {}),
  };
  const includePlannedInReport = Boolean(config.includePlannedInReport);
  const includeArchivedInRaw = Boolean(config.includeArchivedInRaw);
  const includeNoteInReport = config.includeNoteInReport === true;
  const maxNoteLength = Number(config.maxNoteLength || 600);

  const prevState = loadJson(STATE_PATH, {});
  const completedWeeks = { ...(prevState.completedWeeks || {}) };
  const isFirstBootstrap = !prevState.lastPushedAt;

  const kaneo = createKaneoClient(kaneoApiUrl, apiKey, signal);
  const [workspaceProjects, members] = await Promise.all([
    kaneo.listProjects(config.workspaceId),
    kaneo.listWorkspaceMembers(config.workspaceId),
  ]);

  const memberNameById = new Map();
  for (const m of members || []) {
    if (m.id && m.name) memberNameById.set(m.id, m.name);
  }

  const projectList =
    Array.isArray(config.projects) && config.projects.length > 0
      ? config.projects
          .map((cfgProj) => {
            const match = (workspaceProjects || []).find(
              (wp) =>
                wp.id === cfgProj.projectId ||
                (cfgProj.slug &&
                  String(wp.slug).toLowerCase() ===
                    String(cfgProj.slug).toLowerCase()),
            );
            if (!match) return null;
            return {
              id: match.id,
              slug: match.slug,
              displayName: cfgProj.displayName || match.name,
              hideWhenEmpty: Boolean(cfgProj.hideWhenEmpty),
            };
          })
          .filter(Boolean)
      : (workspaceProjects || []).map((wp) => ({
          id: wp.id,
          slug: wp.slug,
          displayName: wp.name,
          hideWhenEmpty: false,
        }));

  const groups = [];
  const allTasks = [];
  const byProject = [];
  const byPicMap = new Map();
  const totals = emptyBucket("TOTAL");
  let olderCompletedSkipped = 0;

  for (const proj of projectList) {
    const [tasks, cfValues, relations] = await Promise.all([
      kaneo.listProjectTasks(proj.id),
      kaneo.listCustomFieldValues(proj.id),
      kaneo.listProjectRelations(proj.id).catch(() => []),
    ]);

    const branchByTask = new Map();
    for (const v of cfValues || []) {
      if (String(v.fieldName || "").toLowerCase() === "branch" && v.value) {
        branchByTask.set(v.taskId, String(v.value).trim());
      }
    }

    const taskById = new Map();
    for (const t of tasks) {
      if (t.id) taskById.set(t.id, t);
    }

    // Build child -> parent mapping from project subtask relations
    const parentByChild = new Map();
    for (const rel of Array.isArray(relations) ? relations : []) {
      if (rel.relationType !== "subtask") continue;
      if (!rel.sourceTaskId || !rel.targetTaskId) continue;
      if (rel.sourceTaskId === rel.targetTaskId) continue;
      if (!taskById.has(rel.sourceTaskId) || !taskById.has(rel.targetTaskId)) {
        continue;
      }
      if (!parentByChild.has(rel.targetTaskId)) {
        parentByChild.set(rel.targetTaskId, rel.sourceTaskId);
      }
    }

    const compareTask = (a, b) => {
      const oa = DEFAULT_STATUS_ORDER[a.status] ?? 99;
      const ob = DEFAULT_STATUS_ORDER[b.status] ?? 99;
      if (oa !== ob) return oa - ob;
      return (a.number ?? 0) - (b.number ?? 0);
    };

    const sorted = [...tasks].sort(compareTask);
    const infoById = new Map();
    const eligibleIds = new Set();

    for (const t of sorted) {
      const rawStatus = String(t.status || "").toLowerCase();
      if (rawStatus === "done") {
        if (!completedWeeks[t.id]) {
          completedWeeks[t.id] = isFirstBootstrap
            ? inferInitialCompletedWeek(t, timeZone, weeklyCfg)
            : currentWeek.weekKey;
        }
      } else if (completedWeeks[t.id]) {
        delete completedWeeks[t.id];
      }

      if (rawStatus === "archived" && !includeArchivedInRaw) continue;

      const reportStatus = statusLabels[rawStatus] || rawStatus;
      const assigneeFull =
        t.assigneeName || memberNameById.get(t.userId) || "";
      const pic = resolvePicName(assigneeFull, config.picNames);
      const startDate = formatDateYmd(t.startDate, timeZone);
      const deadline = formatDateYmd(t.dueDate, timeZone);
      const isOverdue =
        Boolean(deadline) &&
        deadline < todayYmd &&
        rawStatus !== "done" &&
        rawStatus !== "archived" &&
        rawStatus !== "planned";
      const note = cleanDescriptionToNote(t.description, maxNoteLength);
      const labels = (t.labels || []).map((l) => String(l.name || ""));
      const typeLabel =
        labels.find((n) => TYPE_LABELS.has(n.toLowerCase())) || "";
      const repoLabels = labels
        .filter((n) => n.toLowerCase().startsWith("repo:"))
        .map((n) => n.slice(5))
        .join(", ");
      const { prStatus, prLinks } = summarizePrStatus(t.externalLinks);
      const ticket = `${proj.slug}-${t.number}`;
      const parentId = parentByChild.get(t.id);
      const parentTask = parentId ? taskById.get(parentId) : null;
      const parentTicket = parentTask ? `${proj.slug}-${parentTask.number}` : "";
      const taskUrl = clientBaseUrl
        ? `${clientBaseUrl}/dashboard/workspace/${config.workspaceId}/project/${proj.id}/task/${t.id}`
        : "";
      const doneWeek = completedWeeks[t.id] || "";

      allTasks.push({
        ticket,
        parentTicket,
        project: proj.displayName,
        title: t.title || "",
        reportStatus,
        rawStatus,
        pic,
        assignee: assigneeFull,
        type: typeLabel,
        repo: repoLabels,
        branch: branchByTask.get(t.id) || "",
        priority: t.priority || "no-priority",
        startDate,
        deadline,
        completedWeek: doneWeek,
        overdue: isOverdue,
        prStatus,
        prLinks,
        note,
        taskUrl,
      });

      if (rawStatus === "archived") continue;

      infoById.set(t.id, {
        task: t,
        rawStatus,
        reportStatus,
        pic,
        startDate,
        deadline,
        isOverdue,
        note,
        ticket,
        parentTicket,
      });

      const includeInReport = includePlannedInReport || rawStatus !== "planned";
      if (!includeInReport) continue;

      // In weekly mode, only include Completed tasks finished in the current week
      // (all unfinished tasks Todo/Doing/In Review always carry forward).
      if (
        weeklyEnabled &&
        rawStatus === "done" &&
        doneWeek &&
        doneWeek !== currentWeek.weekKey
      ) {
        olderCompletedSkipped += 1;
        continue;
      }

      eligibleIds.add(t.id);
    }

    // Keep parent tasks in the report whenever any of their subtasks are visible
    // this week so subtasks are never left ungrouped.
    const visibleIds = new Set(eligibleIds);
    for (const id of eligibleIds) {
      let cur = parentByChild.get(id);
      const seen = new Set([id]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (infoById.has(cur)) visibleIds.add(cur);
        cur = parentByChild.get(cur);
      }
    }

    // Group visible subtasks under their parent within the same project
    const childrenByParent = new Map();
    const rootIds = [];
    for (const id of visibleIds) {
      const parentId = parentByChild.get(id);
      if (parentId && visibleIds.has(parentId)) {
        if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
        childrenByParent.get(parentId).push(id);
      } else {
        rootIds.push(id);
      }
    }

    const sortIds = (ids) =>
      ids.sort((a, b) => compareTask(infoById.get(a).task, infoById.get(b).task));
    sortIds(rootIds);
    for (const list of childrenByParent.values()) sortIds(list);

    const reportTasks = [];
    const projBucket = emptyBucket(proj.displayName);
    const placed = new Set();

    function emitTask(id, noStr, depth) {
      if (placed.has(id)) return;
      placed.add(id);

      const info = infoById.get(id);
      const children = (childrenByParent.get(id) || []).filter(
        (cid) => !placed.has(cid),
      );
      const isParent = children.length > 0;

      let displayTitle = String(info.task.title || "").trim();
      if (isParent) {
        const sc = info.task.subtaskCounts;
        const totalSubs =
          sc && Number(sc.total) > 0 ? Number(sc.total) : children.length;
        const doneSubs =
          sc && Number(sc.total) > 0
            ? Number(sc.completed || 0)
            : children.filter((cid) => infoById.get(cid)?.rawStatus === "done")
                .length;
        displayTitle = `${displayTitle} (${doneSubs}/${totalSubs})`;
      }

      reportTasks.push({
        no: noStr,
        ticket: info.ticket,
        parentTicket: info.parentTicket,
        depth,
        isParent,
        title: displayTitle,
        status: info.reportStatus,
        startDate: info.startDate,
        deadline: info.deadline,
        pic: info.pic,
        note: includeNoteInReport ? info.note : "",
      });

      addTaskToBucket(projBucket, info.reportStatus, info.isOverdue);
      addTaskToBucket(totals, info.reportStatus, info.isOverdue);
      const picKey = info.pic || "(Unassigned)";
      if (!byPicMap.has(picKey)) byPicMap.set(picKey, emptyBucket(picKey));
      addTaskToBucket(byPicMap.get(picKey), info.reportStatus, info.isOverdue);

      for (let idx = 0; idx < children.length; idx++) {
        emitTask(children[idx], `${noStr}.${idx + 1}`, depth + 1);
      }
    }

    let rootNo = 0;
    for (const id of rootIds) {
      if (placed.has(id)) continue;
      rootNo += 1;
      emitTask(id, String(rootNo), 0);
    }
    // Fallback for any disconnected cycle so no visible task is dropped
    for (const id of visibleIds) {
      if (placed.has(id)) continue;
      rootNo += 1;
      emitTask(id, String(rootNo), 0);
    }

    groups.push({
      name: proj.displayName,
      hideWhenEmpty: proj.hideWhenEmpty,
      tasks: reportTasks,
    });
    byProject.push(projBucket);
  }

  const byPic = [...byPicMap.values()].sort((a, b) => b.total - a.total);
  const weekTabName = weeklyEnabled
    ? currentWeek.tabName
    : config.tabs?.report || "Report";

  const stableBody = {
    weekTabName,
    insertWeekTabFirst: weeklyEnabled,
    tabs: config.tabs || {
      report: "Report",
      summary: "Summary",
      raw: "All_Tasks",
    },
    includeSummaryTab: config.includeSummaryTab === true,
    includeRawTab: config.includeRawTab === true,
    groups,
    summary: { byProject, byPic, totals },
    allTasks,
  };

  const digest = createHash("sha256")
    .update(JSON.stringify(stableBody))
    .digest("hex");

  if (!DRY_RUN && !FORCE && prevState.lastDigest === digest) {
    console.log(
      `${now.toISOString()} [kaneo-sheets-sync] tab="${weekTabName}" unchanged (week_tasks=${totals.total}, older_done_skipped=${olderCompletedSkipped}) — skipped push`,
    );
    return;
  }

  if (DRY_RUN) {
    console.log(
      `[kaneo-sheets-sync dry-run] tab="${weekTabName}" (${currentWeek.weekKey}) groups=${groups.length} week_tasks=${totals.total} older_done_skipped=${olderCompletedSkipped} raw_tasks=${allTasks.length}`,
    );
    for (const g of groups) {
      console.log(`  [${g.name}] ${g.tasks.length} tasks`);
      for (const t of g.tasks.slice(0, 15)) {
        const prefix = t.depth > 0 ? `${"  ".repeat(t.depth)}↳ ` : "";
        console.log(
          `    #${t.no} [${t.status}] ${t.startDate || "-"}..${t.deadline || "-"} (${t.pic || "-"}) ${prefix}${t.title}`,
        );
      }
    }
    return;
  }

  const payload = {
    secret: syncSecret,
    generatedAt: `${formatTimestamp(now, timeZone)} (${timeZone})`,
    ...stableBody,
  };

  const res = await fetch(webAppUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "follow",
    signal,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  if (!res.ok || !parsed?.ok) {
    throw new Error(
      `Apps Script push failed (HTTP ${res.status}): ${JSON.stringify(parsed)}`,
    );
  }

  saveJsonAtomic(STATE_PATH, {
    lastDigest: digest,
    lastWeekTab: weekTabName,
    lastPushedAt: now.toISOString(),
    completedWeeks,
  });

  console.log(
    `${now.toISOString()} [kaneo-sheets-sync] pushed OK: tab="${weekTabName}" week_tasks=${totals.total} older_done_skipped=${olderCompletedSkipped} raw_tasks=${allTasks.length}`,
  );
}

async function main() {
  const controller = new AbortController();
  const stop = () => {
    console.log("[kaneo-sheets-sync] shutting down...");
    controller.abort();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  if (!DAEMON) {
    await runSyncOnce(controller.signal);
    return;
  }

  console.log(
    `[kaneo-sheets-sync] daemon started (interval=${INTERVAL_SEC}s, state=${STATE_PATH})`,
  );
  while (!controller.signal.aborted) {
    try {
      await runSyncOnce(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error("[kaneo-sheets-sync] ERROR:", err?.message || err);
      }
    }
    if (!controller.signal.aborted) {
      await sleep(INTERVAL_SEC * 1000, controller.signal);
    }
  }
}

main().catch((err) => {
  console.error("[kaneo-sheets-sync] ERROR:", err?.message || err);
  process.exit(1);
});
