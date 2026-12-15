#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_DIR =
  process.env.KANEO_GH_SYNC_DIR ||
  path.join(os.homedir(), ".config", "kaneo-gh-sync");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const ENV_PATH = path.join(CONFIG_DIR, "kaneo.env");
const STATE_PATH =
  process.env.KANEO_GH_SYNC_STATE_PATH || path.join(CONFIG_DIR, "state.json");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const DAEMON = args.has("--daemon");
const VERBOSE = args.has("--verbose") || DRY_RUN;
const INTERVAL_SEC = Math.max(
  30,
  Number(process.env.SYNC_INTERVAL_SECONDS || "300") || 300,
);

const LABEL_PALETTE = [
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#ea580c",
  "#059669",
  "#0891b2",
  "#4f46e5",
  "#ca8a04",
  "#dc2626",
  "#0d9488",
];

const TYPE_LABEL_COLORS = {
  feat: "#16a34a",
  fix: "#dc2626",
  docs: "#2563eb",
  refactor: "#7c3aed",
  chore: "#64748b",
  perf: "#ea580c",
};

const TYPE_LABEL_NAMES = new Set(Object.keys(TYPE_LABEL_COLORS));

const TITLE_TYPE_RE =
  /^\s*(feat|fix|docs|refactor|chore|perf)(?:\([^)]*\))?!?:/i;
const BRANCH_TYPE_RE =
  /^(feature|feat|bugfix|hotfix|fix|docs|refactor|chore|perf)[/_-]/i;

const GITHUB_PR_URL_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/gi;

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

function pickColor(key) {
  const hash = createHash("sha256").update(key).digest();
  return LABEL_PALETTE[hash[0] % LABEL_PALETTE.length];
}

function normalizeUrl(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
}

function normalizeBranch(branch) {
  return String(branch || "")
    .trim()
    .replace(/^refs\/heads\//i, "")
    .replace(/^origin\//i, "")
    .trim()
    .toLowerCase();
}

function parseBranchList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,;\r\n]+/)
    .map(normalizeBranch)
    .filter(Boolean);
}

function extractPrUrlsFromText(text) {
  if (!text) return [];
  const urls = [];
  for (const match of String(text).matchAll(GITHUB_PR_URL_RE)) {
    urls.push(
      normalizeUrl(`https://github.com/${match[1]}/pull/${match[2]}`),
    );
  }
  return urls;
}

function truncate(str, max) {
  const s = String(str || "").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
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

function isBotAuthor(author, config) {
  if (!author) return true;
  if (author.is_bot === true) return true;
  const login = String(author.login || "").trim();
  if (!login) return true;
  if (config.ignoreBotSuffix !== false) {
    if (login.endsWith("[bot]") || login.startsWith("app/")) return true;
  }
  const ignored = new Set(
    (config.ignoreAuthors || []).map((a) => a.toLowerCase()),
  );
  return ignored.has(login.toLowerCase());
}

function prPhase(pr) {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  return pr.isDraft ? "draft" : "open";
}

function prLinkMetadata(pr) {
  return {
    state: pr.state === "OPEN" ? "open" : "closed",
    merged: pr.state === "MERGED",
    draft: Boolean(pr.isDraft),
  };
}

function linkPhase(link) {
  const meta = link?.metadata;
  if (!meta || typeof meta !== "object") return null;
  if (meta.merged === true) return "merged";
  if (meta.state === "open") return meta.draft ? "draft" : "open";
  if (meta.state === "closed") return "closed";
  return null;
}

function aggregateTaskPrPhase(task) {
  const prLinks = (task.externalLinks || []).filter(
    (l) => l.resourceType === "pull_request",
  );
  if (prLinks.length === 0) return null;
  const phases = prLinks.map(linkPhase).filter(Boolean);
  if (phases.length === 0) return null;
  if (phases.every((p) => p === "merged")) return "merged";
  if (phases.includes("open")) return "open";
  if (phases.includes("draft")) return "draft";
  return "closed";
}

function samePrMetadata(a, b) {
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    Boolean(a.merged) === Boolean(b.merged) &&
    Boolean(a.draft) === Boolean(b.draft)
  );
}

function detectPrTypeLabel(pr) {
  const titleMatch = TITLE_TYPE_RE.exec(String(pr.title || ""));
  if (titleMatch) return titleMatch[1].toLowerCase();

  const branch = normalizeBranch(pr.headRefName);
  const branchMatch = BRANCH_TYPE_RE.exec(branch);
  if (!branchMatch) return null;
  const raw = branchMatch[1].toLowerCase();
  if (raw === "feature") return "feat";
  if (raw === "bugfix" || raw === "hotfix") return "fix";
  return raw;
}

function extractTicketNumber(pr, slug) {
  if (!slug) return null;
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}-(\\d+)\\b`, "i");
  for (const field of [pr.headRefName, pr.title, pr.body]) {
    if (!field) continue;
    const match = pattern.exec(field);
    if (match) return Number(match[1]);
  }
  return null;
}

async function fetchGithubRestPrs(repo, state, perPage, token) {
  const url = `https://api.github.com/repos/${repo}/pulls?state=${state}&sort=updated&direction=desc&per_page=${perPage}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "kaneo-gh-sync",
    },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(
      `GitHub API GET ${repo} (${state}) failed (${res.status}): ${errText.slice(0, 200)}`,
    );
  }
  const rows = await res.json();
  return rows.map((pr) => ({
    repo,
    number: pr.number,
    title: pr.title,
    state: pr.merged_at ? "MERGED" : pr.state === "open" ? "OPEN" : "CLOSED",
    isDraft: Boolean(pr.draft),
    url: pr.html_url,
    headRefName: pr.head?.ref || "",
    author: {
      login: pr.user?.login || "",
      is_bot: pr.user?.type === "Bot",
    },
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    body: pr.body || "",
  }));
}

async function fetchRepoPrs(repo, closedLookbackDays) {
  const cutoffMs = Date.now() - closedLookbackDays * 24 * 60 * 60 * 1000;
  const token = process.env.GITHUB_TOKEN?.trim();

  let openPrs;
  let closedPrs;
  if (token) {
    openPrs = await fetchGithubRestPrs(repo, "open", 100, token);
    closedPrs = (await fetchGithubRestPrs(repo, "closed", 40, token)).filter(
      (pr) => Date.parse(pr.updatedAt) >= cutoffMs,
    );
  } else {
    const fields =
      "number,title,state,isDraft,url,headRefName,author,createdAt,updatedAt,body";
    const openRaw = execFileSync(
      "gh",
      [
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        fields,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const closedRaw = execFileSync(
      "gh",
      [
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "closed",
        "--limit",
        "40",
        "--json",
        fields,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    openPrs = JSON.parse(openRaw).map((pr) => ({ ...pr, repo }));
    closedPrs = JSON.parse(closedRaw)
      .filter((pr) => Date.parse(pr.updatedAt) >= cutoffMs)
      .map((pr) => ({ ...pr, repo }));
  }

  const byUrl = new Map();
  for (const pr of [...openPrs, ...closedPrs]) {
    byUrl.set(normalizeUrl(pr.url), pr);
  }
  return [...byUrl.values()];
}

function createKaneoClient(apiUrl, apiKey, signal) {
  const base = apiUrl.replace(/\/+$/, "");

  async function request(method, routePath, body) {
    const url = `${base}${routePath}`;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });

      if (res.status === 429 && attempt < 4) {
        const retryAfter = Number(res.headers.get("retry-after") || "62");
        const waitMs = Math.max(retryAfter, 5) * 1000;
        console.log(
          `[rate-limit] 429 on ${method} ${routePath}, waiting ${Math.ceil(waitMs / 1000)}s...`,
        );
        await sleep(waitMs, signal);
        continue;
      }

      const remaining = res.headers.get("x-ratelimit-remaining");
      if (remaining !== null && Number(remaining) <= 2) {
        const resetSec = Number(res.headers.get("x-ratelimit-reset") || "0");
        const nowSec = Math.floor(Date.now() / 1000);
        const waitSec =
          resetSec > nowSec ? Math.min(resetSec - nowSec + 2, 65) : 62;
        console.log(
          `[rate-limit] remaining=${remaining}, pausing ${waitSec}s to reset window...`,
        );
        await sleep(waitSec * 1000, signal);
      }

      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      if (!res.ok) {
        throw new Error(
          `Kaneo ${method} ${routePath} failed (${res.status}): ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`,
        );
      }
      return parsed;
    }
    throw new Error(`Kaneo ${method} ${routePath} exhausted retries`);
  }

  async function listProjectTasks(projectId) {
    const tasks = [];
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const res = await request(
        "GET",
        `/task/tasks/${encodeURIComponent(projectId)}?limit=100&page=${page}`,
      );
      const data = res?.data;
      if (data) {
        for (const col of data.columns || []) {
          for (const t of col.tasks || []) tasks.push(t);
        }
        for (const t of data.archivedTasks || []) tasks.push(t);
        for (const t of data.plannedTasks || []) tasks.push(t);
      }
      totalPages = res?.pagination?.totalPages || 1;
      page += 1;
    }
    return tasks;
  }

  return {
    listWorkspaceMembers: (workspaceId) =>
      request("GET", `/workspace/${encodeURIComponent(workspaceId)}/members`),
    listProjectTasks,
    listCustomFields: (projectId) =>
      request("GET", `/custom-field/project/${encodeURIComponent(projectId)}`),
    listCustomFieldValues: (projectId) =>
      request(
        "GET",
        `/custom-field/project/${encodeURIComponent(projectId)}/values`,
      ),
    setCustomFieldValue: (taskId, fieldId, value) =>
      request("PUT", "/custom-field/value", { taskId, fieldId, value }),
    createTask: (projectId, payload) =>
      request("POST", `/task/${encodeURIComponent(projectId)}`, payload),
    updateTaskStatus: (taskId, status) =>
      request("PUT", `/task/status/${encodeURIComponent(taskId)}`, { status }),
    updateTaskAssignee: (taskId, userId) =>
      request("PUT", `/task/assignee/${encodeURIComponent(taskId)}`, {
        userId,
      }),
    ensureTaskLabel: (payload) => request("POST", "/label", payload),
    createExternalLink: (taskId, payload) =>
      request(
        "POST",
        `/external-link/task/${encodeURIComponent(taskId)}`,
        payload,
      ),
    updateExternalLink: (taskId, linkId, payload) =>
      request(
        "PATCH",
        `/external-link/task/${encodeURIComponent(taskId)}/${encodeURIComponent(linkId)}`,
        payload,
      ),
  };
}

function buildAuthorResolver(authorAssignees, members) {
  const memberById = new Map();
  const memberByEmail = new Map();
  for (const m of members || []) {
    if (m.id) memberById.set(m.id, m);
    if (m.email) memberByEmail.set(String(m.email).toLowerCase(), m);
  }

  const mapByGithub = new Map();
  for (const [ghLogin, target] of Object.entries(authorAssignees || {})) {
    if (!target) continue;
    const raw = String(target).trim();
    const resolved =
      memberById.get(raw) || memberByEmail.get(raw.toLowerCase()) || null;
    if (resolved) {
      mapByGithub.set(ghLogin.toLowerCase(), resolved.id);
    } else {
      console.warn(
        `[kaneo-gh-sync] WARN: authorAssignees["${ghLogin}"]="${raw}" not found in workspace members`,
      );
    }
  }

  return (ghLogin) =>
    ghLogin ? mapByGithub.get(String(ghLogin).toLowerCase()) || null : null;
}

function buildPrDescription(pr) {
  const shortRepo = pr.repo.split("/")[1] || pr.repo;
  const lines = [
    `**GitHub PR:** [${pr.repo}#${pr.number}](${pr.url})`,
    `**Author:** \`@${pr.author.login}\``,
    `**Branch:** \`${pr.headRefName}\``,
    `**Repo:** \`${shortRepo}\``,
  ];
  const body = String(pr.body || "").trim();
  if (body) {
    lines.push("", "---", "", truncate(body, 1500));
  }
  return lines.join("\n");
}

async function runSyncOnce(signal) {
  loadEnvFile(ENV_PATH);
  const config = loadJson(CONFIG_PATH, null);
  if (!config) {
    throw new Error(`Missing config file: ${CONFIG_PATH}`);
  }

  const apiKey = process.env.KANEO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(`Missing KANEO_API_KEY in environment or ${ENV_PATH}`);
  }

  const kaneoApiUrl = process.env.KANEO_API_URL?.trim() || config.kaneoApiUrl;
  const rawState = loadJson(STATE_PATH, {});
  const state = {
    createdPrs: rawState.createdPrs || {},
    tasks: rawState.tasks || {},
  };

  const kaneo = createKaneoClient(kaneoApiUrl, apiKey, signal);
  const members = await kaneo.listWorkspaceMembers(config.workspaceId);
  const resolveAssignee = buildAuthorResolver(config.authorAssignees, members);

  const createdAfterMs = config.createdAfter
    ? Date.parse(config.createdAfter)
    : null;
  const warnedUnmappedAuthors = new Set();

  const stats = {
    repos: 0,
    prsSeen: 0,
    botsSkipped: 0,
    oldSkipped: 0,
    dismissedSkipped: 0,
    tasksCreated: 0,
    assigneesSet: 0,
    branchesSet: 0,
    linksCreated: 0,
    linksUpdated: 0,
    labelsAdded: 0,
    statusesMoved: 0,
  };

  for (const project of config.projects || []) {
    const [tasks, customFields, customFieldValues] = await Promise.all([
      kaneo.listProjectTasks(project.projectId),
      kaneo.listCustomFields(project.projectId),
      kaneo.listCustomFieldValues(project.projectId),
    ]);

    const branchFieldName = (project.branchFieldName || "Branch").toLowerCase();
    const branchField =
      (customFields || []).find(
        (f) => String(f.name || "").toLowerCase() === branchFieldName,
      ) || null;

    const taskById = new Map();
    const taskByNumber = new Map();
    const taskByPrUrl = new Map();
    const taskByDescPrUrl = new Map();
    const taskByBranch = new Map();
    const taskBranchValue = new Map();

    for (const task of tasks) {
      task.labels = task.labels || [];
      task.externalLinks = task.externalLinks || [];
      taskById.set(task.id, task);
      if (typeof task.number === "number") {
        taskByNumber.set(task.number, task);
      }
      for (const link of task.externalLinks) {
        if (link?.url) {
          taskByPrUrl.set(normalizeUrl(link.url), { task, link });
        }
      }
      for (const urlInDesc of extractPrUrlsFromText(task.description)) {
        if (!taskByDescPrUrl.has(urlInDesc)) {
          taskByDescPrUrl.set(urlInDesc, task);
        }
      }
    }

    if (branchField) {
      for (const cfv of customFieldValues || []) {
        if (cfv.fieldId !== branchField.id) continue;
        const task = taskById.get(cfv.taskId);
        if (!task) continue;
        const rawVal = String(cfv.value || "").trim();
        if (!rawVal) continue;
        taskBranchValue.set(task.id, rawVal);
        for (const branch of parseBranchList(rawVal)) {
          const existing = taskByBranch.get(branch);
          // Prefer non-archived tasks if the same branch was ever reused.
          if (!existing || existing.status === "archived") {
            taskByBranch.set(branch, task);
          }
        }
      }
    }

    const touchedTasks = new Map();

    for (const repo of project.repos || []) {
      stats.repos += 1;
      const shortRepo = repo.split("/")[1] || repo;
      let prs;
      try {
        prs = await fetchRepoPrs(repo, config.closedLookbackDays ?? 7);
      } catch (err) {
        console.error(
          `[kaneo-gh-sync] WARN: skipping repo ${repo}: ${err?.message || err}`,
        );
        continue;
      }

      for (const pr of prs) {
        if (signal?.aborted) return;
        if (isBotAuthor(pr.author, config)) {
          stats.botsSkipped += 1;
          continue;
        }
        stats.prsSeen += 1;

        const normUrl = normalizeUrl(pr.url);
        const normBranch = normalizeBranch(pr.headRefName);
        const phase = prPhase(pr);
        const meta = prLinkMetadata(pr);
        const linkTitle = truncate(`${shortRepo}#${pr.number}: ${pr.title}`, 200);
        const assigneeId = resolveAssignee(pr.author.login);

        // 3-tier exact matching:
        // 1) Existing External Link PR URL OR PR URL pasted in task description
        // 2) Ticket ID (e.g. POD-12) in branch, title, or body
        // 3) Custom Field "Branch" matching PR headRefName
        let matched = taskByPrUrl.get(normUrl) || null;
        let task = matched?.task || null;
        let existingLink = matched?.link || null;

        if (!task && taskByDescPrUrl.has(normUrl)) {
          task = taskByDescPrUrl.get(normUrl);
        }

        if (!task) {
          const ticketNum = extractTicketNumber(pr, project.slug);
          if (ticketNum !== null && taskByNumber.has(ticketNum)) {
            task = taskByNumber.get(ticketNum);
          }
        }

        if (!task && normBranch && taskByBranch.has(normBranch)) {
          task = taskByBranch.get(normBranch);
        }

        if (!task) {
          if (pr.state !== "OPEN" && pr.state !== "MERGED") {
            continue;
          }
          if (state.createdPrs[normUrl]) {
            stats.dismissedSkipped += 1;
            continue;
          }
          if (
            createdAfterMs !== null &&
            Number.isFinite(createdAfterMs) &&
            Date.parse(pr.createdAt) < createdAfterMs
          ) {
            stats.oldSkipped += 1;
            continue;
          }

          if (!assigneeId && !warnedUnmappedAuthors.has(pr.author.login)) {
            warnedUnmappedAuthors.add(pr.author.login);
            console.warn(
              `[kaneo-gh-sync] WARN: unmapped GitHub author @${pr.author.login} (${shortRepo}#${pr.number}) — leaving unassigned`,
            );
          }

          const newTaskStatus = project.newTaskStatus || "planned";
          const payload = {
            title: truncate(pr.title, 200),
            description: buildPrDescription(pr),
            priority: "no-priority",
            status: newTaskStatus,
            ...(assigneeId ? { userId: assigneeId } : {}),
            ...(branchField && pr.headRefName
              ? {
                  customFields: [
                    { fieldId: branchField.id, value: pr.headRefName },
                  ],
                }
              : {}),
          };

          if (DRY_RUN) {
            console.log(
              `[dry-run] CREATE task in ${project.name} [${newTaskStatus}] (${shortRepo}#${pr.number} @${pr.author.login} assignee=${assigneeId || "none"}): ${payload.title}`,
            );
            stats.tasksCreated += 1;
            continue;
          }

          task = await kaneo.createTask(project.projectId, payload);
          task.labels = task.labels || [];
          task.externalLinks = task.externalLinks || [];
          taskById.set(task.id, task);
          if (typeof task.number === "number") {
            taskByNumber.set(task.number, task);
          }
          if (branchField && pr.headRefName) {
            taskBranchValue.set(task.id, pr.headRefName);
            if (normBranch && !taskByBranch.has(normBranch)) {
              taskByBranch.set(normBranch, task);
            }
          }
          state.createdPrs[normUrl] = {
            taskId: task.id,
            repo,
            number: pr.number,
            createdAt: new Date().toISOString(),
          };
          stats.tasksCreated += 1;
          if (VERBOSE) {
            console.log(
              `[create] ${project.slug}-${task.number} [${newTaskStatus}] (${shortRepo}#${pr.number} @${pr.author.login})`,
            );
          }
        } else {
          // For pre-existing matched tasks:
          // - Only set Assignee if currently unassigned (never overwrite manual choice).
          if (!task.userId && assigneeId) {
            if (DRY_RUN) {
              console.log(
                `[dry-run] ASSIGN ${project.slug}-${task.number} -> ${assigneeId} (@${pr.author.login})`,
              );
              stats.assigneesSet += 1;
            } else {
              await kaneo.updateTaskAssignee(task.id, assigneeId);
              task.userId = assigneeId;
              stats.assigneesSet += 1;
            }
          } else if (!assigneeId && !warnedUnmappedAuthors.has(pr.author.login)) {
            warnedUnmappedAuthors.add(pr.author.login);
            console.warn(
              `[kaneo-gh-sync] WARN: unmapped GitHub author @${pr.author.login} (${shortRepo}#${pr.number})`,
            );
          }

          // - Auto-fill Branch custom field when empty so cross-repo PRs with same branch join this task.
          if (branchField && pr.headRefName && !taskBranchValue.get(task.id)) {
            if (DRY_RUN) {
              console.log(
                `[dry-run] SET Branch="${pr.headRefName}" on ${project.slug}-${task.number}`,
              );
              stats.branchesSet += 1;
            } else {
              await kaneo.setCustomFieldValue(
                task.id,
                branchField.id,
                pr.headRefName,
              );
              taskBranchValue.set(task.id, pr.headRefName);
              if (normBranch && !taskByBranch.has(normBranch)) {
                taskByBranch.set(normBranch, task);
              }
              stats.branchesSet += 1;
            }
          }
        }

        // Ensure PR external link exists & matches current GitHub PR state.
        if (!existingLink) {
          existingLink =
            (task.externalLinks || []).find(
              (l) => l?.url && normalizeUrl(l.url) === normUrl,
            ) || null;
        }
        if (!existingLink) {
          if (DRY_RUN) {
            console.log(
              `[dry-run] LINK ${shortRepo}#${pr.number} (${phase}) -> ${project.slug}-${task.number}`,
            );
            stats.linksCreated += 1;
          } else {
            existingLink = await kaneo.createExternalLink(task.id, {
              url: pr.url,
              title: linkTitle,
              resourceType: "pull_request",
              metadata: meta,
            });
            task.externalLinks.push(existingLink);
            taskByPrUrl.set(normUrl, { task, link: existingLink });
            stats.linksCreated += 1;
          }
        } else if (
          existingLink.integrationId === null &&
          (existingLink.title !== linkTitle ||
            !samePrMetadata(existingLink.metadata, meta))
        ) {
          if (DRY_RUN) {
            console.log(
              `[dry-run] UPDATE LINK ${shortRepo}#${pr.number} (${phase}) on ${project.slug}-${task.number}`,
            );
            stats.linksUpdated += 1;
          } else {
            const updated = await kaneo.updateExternalLink(
              task.id,
              existingLink.id,
              { title: linkTitle, metadata: meta },
            );
            Object.assign(existingLink, updated);
            taskByPrUrl.set(normUrl, { task, link: existingLink });
            stats.linksUpdated += 1;
          }
        }

        // Attach repo:<shortRepo> label and auto-detected type label (if task has no type label yet).
        const repoLabelName = `repo:${shortRepo}`;
        const existingLabelNames = new Set(
          (task.labels || []).map((l) => String(l.name).toLowerCase()),
        );
        const labelsToEnsure = [];
        if (!existingLabelNames.has(repoLabelName.toLowerCase())) {
          labelsToEnsure.push({
            name: repoLabelName,
            color: pickColor(repoLabelName),
          });
        }
        const hasTypeLabel = [...existingLabelNames].some((n) =>
          TYPE_LABEL_NAMES.has(n),
        );
        if (!hasTypeLabel) {
          const detectedType = detectPrTypeLabel(pr);
          if (detectedType) {
            labelsToEnsure.push({
              name: detectedType,
              color: TYPE_LABEL_COLORS[detectedType],
            });
          }
        }
        for (const lbl of labelsToEnsure) {
          if (DRY_RUN) {
            console.log(
              `[dry-run] LABEL ${lbl.name} -> ${project.slug}-${task.number}`,
            );
            stats.labelsAdded += 1;
          } else {
            await kaneo.ensureTaskLabel({
              name: lbl.name,
              color: lbl.color,
              workspaceId: config.workspaceId,
              taskId: task.id,
            });
            task.labels.push({ name: lbl.name, color: lbl.color });
            existingLabelNames.add(lbl.name.toLowerCase());
            stats.labelsAdded += 1;
          }
        }

        touchedTasks.set(task.id, task);
      }
    }

    // Evaluate multi-PR aggregated status transitions per touched task.
    // Tasks in "planned" (triage) or "archived" are NEVER auto-moved onto/off the board.
    for (const task of touchedTasks.values()) {
      const aggPhase = aggregateTaskPrPhase(task);
      if (!aggPhase) continue;

      const prevTaskState = state.tasks[task.id];
      const onMainBoard =
        task.status !== "planned" && task.status !== "archived";

      if (onMainBoard) {
        const desiredStatus = project.statusMap?.[aggPhase] ?? null;
        const phaseChanged = !prevTaskState || prevTaskState.phase !== aggPhase;
        if (phaseChanged && desiredStatus && task.status !== desiredStatus) {
          if (DRY_RUN) {
            console.log(
              `[dry-run] MOVE ${project.slug}-${task.number}: ${task.status} -> ${desiredStatus} (aggPhase=${aggPhase})`,
            );
            stats.statusesMoved += 1;
          } else {
            await kaneo.updateTaskStatus(task.id, desiredStatus);
            task.status = desiredStatus;
            stats.statusesMoved += 1;
            if (VERBOSE) {
              console.log(
                `[move] ${project.slug}-${task.number} -> ${desiredStatus} (aggPhase=${aggPhase})`,
              );
            }
          }
        }
      }

      state.tasks[task.id] = {
        phase: aggPhase,
        status: task.status,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  if (!DRY_RUN) {
    saveJsonAtomic(STATE_PATH, state);
  }

  const ts = new Date().toISOString();
  console.log(
    `${ts} [kaneo-gh-sync${DRY_RUN ? " dry-run" : ""}] repos=${stats.repos} prs=${stats.prsSeen} bots_skipped=${stats.botsSkipped} old_skipped=${stats.oldSkipped} dismissed=${stats.dismissedSkipped} created=${stats.tasksCreated} assigned=${stats.assigneesSet} branch_set=${stats.branchesSet} links+=${stats.linksCreated} links~=${stats.linksUpdated} labels+=${stats.labelsAdded} moved=${stats.statusesMoved}`,
  );
}

async function main() {
  const controller = new AbortController();
  const stop = () => {
    console.log("[kaneo-gh-sync] shutting down...");
    controller.abort();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  if (!DAEMON) {
    await runSyncOnce(controller.signal);
    return;
  }

  console.log(
    `[kaneo-gh-sync] daemon started (interval=${INTERVAL_SEC}s, state=${STATE_PATH})`,
  );
  while (!controller.signal.aborted) {
    try {
      await runSyncOnce(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error("[kaneo-gh-sync] ERROR:", err?.message || err);
      }
    }
    if (!controller.signal.aborted) {
      await sleep(INTERVAL_SEC * 1000, controller.signal);
    }
  }
}

main().catch((err) => {
  console.error("[kaneo-gh-sync] ERROR:", err?.message || err);
  process.exit(1);
});
