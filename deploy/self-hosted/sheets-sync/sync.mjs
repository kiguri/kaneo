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

function formatDateYmd(isoStr, timeZone) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  return year && month && day ? `${year}/${month}/${day}` : "";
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
  // Drop auto-generated gh-sync PR header block if present so Note stays human-readable.
  if (text.startsWith("**GitHub PR:**")) {
    const sep = text.indexOf("\n---\n");
    text = sep !== -1 ? text.slice(sep + 5).trim() : "";
  }
  // Strip common markdown markers while preserving bullet lines & line breaks.
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]")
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
  const statusLabels = { ...DEFAULT_STATUS_LABELS, ...(config.statusLabels || {}) };
  const includePlannedInReport = Boolean(config.includePlannedInReport);
  const includeArchivedInRaw = Boolean(config.includeArchivedInRaw);
  const maxNoteLength = Number(config.maxNoteLength || 600);
  const todayYmd = formatDateYmd(new Date().toISOString(), timeZone);

  const kaneo = createKaneoClient(kaneoApiUrl, apiKey, signal);
  const [workspaceProjects, members] = await Promise.all([
    kaneo.listProjects(config.workspaceId),
    kaneo.listWorkspaceMembers(config.workspaceId),
  ]);

  const memberNameById = new Map();
  for (const m of members || []) {
    if (m.id && m.name) memberNameById.set(m.id, m.name);
  }

  // Respect explicit config.projects order if provided; otherwise export all workspace projects.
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

  for (const proj of projectList) {
    const [tasks, cfValues] = await Promise.all([
      kaneo.listProjectTasks(proj.id),
      kaneo.listCustomFieldValues(proj.id),
    ]);

    const branchByTask = new Map();
    for (const v of cfValues || []) {
      if (String(v.fieldName || "").toLowerCase() === "branch" && v.value) {
        branchByTask.set(v.taskId, String(v.value).trim());
      }
    }

    const reportTasks = [];
    const projBucket = emptyBucket(proj.displayName);

    // Sort: active statuses first (Doing -> In Review -> Todo -> Completed), then ticket number
    const sorted = [...tasks].sort((a, b) => {
      const oa = DEFAULT_STATUS_ORDER[a.status] ?? 99;
      const ob = DEFAULT_STATUS_ORDER[b.status] ?? 99;
      if (oa !== ob) return oa - ob;
      return (a.number ?? 0) - (b.number ?? 0);
    });

    for (const t of sorted) {
      const rawStatus = String(t.status || "").toLowerCase();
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
      const taskUrl = clientBaseUrl
        ? `${clientBaseUrl}/dashboard/workspace/${config.workspaceId}/project/${proj.id}/task/${t.id}`
        : "";

      allTasks.push({
        ticket,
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
        overdue: isOverdue,
        prStatus,
        prLinks,
        note,
        taskUrl,
      });

      const includeInReport =
        rawStatus !== "archived" &&
        (includePlannedInReport || rawStatus !== "planned");
      if (!includeInReport) continue;

      reportTasks.push({
        no: reportTasks.length + 1,
        ticket,
        title: t.title || "",
        status: reportStatus,
        startDate,
        deadline,
        pic,
        note,
      });

      addTaskToBucket(projBucket, reportStatus, isOverdue);
      addTaskToBucket(totals, reportStatus, isOverdue);
      const picKey = pic || "(Unassigned)";
      if (!byPicMap.has(picKey)) byPicMap.set(picKey, emptyBucket(picKey));
      addTaskToBucket(byPicMap.get(picKey), reportStatus, isOverdue);
    }

    groups.push({
      name: proj.displayName,
      hideWhenEmpty: proj.hideWhenEmpty,
      tasks: reportTasks,
    });
    byProject.push(projBucket);
  }

  const byPic = [...byPicMap.values()].sort((a, b) => b.total - a.total);
  const stableBody = {
    tabs: config.tabs || {
      report: "Report",
      summary: "Summary",
      raw: "All_Tasks",
    },
    includeRawTab: config.includeRawTab !== false,
    groups,
    summary: { byProject, byPic, totals },
    allTasks,
  };

  const digest = createHash("sha256")
    .update(JSON.stringify(stableBody))
    .digest("hex");
  const prevState = loadJson(STATE_PATH, {});

  if (!DRY_RUN && !FORCE && prevState.lastDigest === digest) {
    console.log(
      `${new Date().toISOString()} [kaneo-sheets-sync] unchanged (report_tasks=${totals.total}, raw_tasks=${allTasks.length}) — skipped push`,
    );
    return;
  }

  if (DRY_RUN) {
    console.log(
      `[kaneo-sheets-sync dry-run] groups=${groups.length} report_tasks=${totals.total} raw_tasks=${allTasks.length}`,
    );
    for (const g of groups) {
      console.log(`  [${g.name}] ${g.tasks.length} tasks`);
      for (const t of g.tasks.slice(0, 5)) {
        console.log(
          `    #${t.no} [${t.status}] ${t.startDate || "-"}..${t.deadline || "-"} (${t.pic || "-"}) ${t.title}`,
        );
      }
    }
    return;
  }

  const payload = {
    secret: syncSecret,
    generatedAt: `${formatTimestamp(new Date(), timeZone)} (${timeZone})`,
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
    lastPushedAt: new Date().toISOString(),
    reportTasks: totals.total,
    rawTasks: allTasks.length,
  });

  console.log(
    `${new Date().toISOString()} [kaneo-sheets-sync] pushed OK: groups=${groups.length} report_tasks=${totals.total} raw_tasks=${allTasks.length}`,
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
