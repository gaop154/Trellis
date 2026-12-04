"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

const READ_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item",
  "list_dir", "find_by_name", "grep_search",
]);
const WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_WATCH_INTERVAL_MS = 2000;
const DEFAULT_WATCH_TIMEOUT_MS = 30 * 60 * 1000;

const ASK_ROLE = "Independent read-only Q&A fork. Use the inherited conversation to answer the user's questions. Do not execute the parent's task, modify files, run commands, create tasks or panes, or send results to the parent conversation. Only read and search when needed.";
const DEFAULT_REVIEW_ROLE = "You are the independent Plan Review Agent (B). Read the target task's planning files, relevant specs and source code. Only write your complete Markdown report to the single designated plan-review/round-<n>.md file. All other files are strictly read-only. Do not run commands, spawn sub-agents, or modify planning/source files.";

function stop(message) {
  return {
    terminationBehavior: "terminate",
    injectSteps: [{ errorMessage: { userMessage: message } }],
  };
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(root, candidate) {
  const r = normalizeForCompare(root);
  const c = normalizeForCompare(candidate);
  return c === r || c.startsWith(r + path.sep);
}

function ensureInsideRoot(root, relOrAbs) {
  const target = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (!isInsideRoot(root, target)) {
    throw new Error(`路径越出项目根目录：${relOrAbs}`);
  }
  return target;
}

function assertSafeId(value, label) {
  if (typeof value !== "string" || !/^[\w.-]{1,128}$/.test(value) || value === "." || value === "..") {
    throw new Error(`无效的${label}。`);
  }
  return value;
}

function sanitizeTaskId(taskId) {
  return String(taskId).replace(/[^A-Za-z0-9._-]/g, "_");
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function safeReadJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function recordPath(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[\w-]{1,128}$/.test(sessionId)) {
    throw new Error("Antigravity 未提供有效的原生会话 ID。");
  }
  return path.join(root, ".trellis", ".runtime", "herdr", "antigravity", `${sessionId}.json`);
}

function terminalBindingPath(root, terminalId) {
  assertSafeId(terminalId, "终端 ID");
  return path.join(root, ".trellis", ".runtime", "herdr", "antigravity", "terminals", `${terminalId}.json`);
}

function taskStatePath(root, taskId) {
  const safe = sanitizeTaskId(taskId);
  if (!safe || safe === "." || safe === "..") throw new Error("无效的任务 ID。");
  return ensureInsideRoot(root, path.join(".trellis", ".runtime", "herdr", `${safe}.json`));
}

function saveRecord(root, record) {
  writeJsonAtomic(recordPath(root, record.sessionId), record);
}

function saveTerminalBinding(root, binding) {
  writeJsonAtomic(terminalBindingPath(root, binding.terminalId), binding);
}

function loadTerminalBinding(root, terminalId) {
  if (!terminalId) return null;
  try {
    const data = safeReadJson(terminalBindingPath(root, terminalId));
    if (!data || data.version !== 1 || data.projectRoot !== root || typeof data.conversationId !== "string") {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function loadTaskState(root, taskId) {
  const data = safeReadJson(taskStatePath(root, taskId));
  if (!data || data.version !== 1 || typeof data.taskId !== "string") return null;
  if (!Array.isArray(data.askPanes)) data.askPanes = [];
  return data;
}

function listAllTaskStates(root) {
  const dir = path.join(root, ".trellis", ".runtime", "herdr");
  if (!fs.existsSync(dir)) return [];
  const states = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const data = safeReadJson(path.join(dir, name));
    if (data && data.version === 1 && typeof data.taskId === "string") {
      if (!Array.isArray(data.askPanes)) data.askPanes = [];
      states.push(data);
    }
  }
  return states;
}

function listAllAntigravityRecords(root) {
  const dir = path.join(root, ".trellis", ".runtime", "herdr", "antigravity");
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const data = safeReadJson(path.join(dir, name));
    if (data && data.version === 1 && typeof data.sessionId === "string") {
      items.push(data);
    }
  }
  return items;
}

function saveTaskState(root, state) {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(taskStatePath(root, state.taskId), state);
}

function removeFileIfExists(file) {
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // ignore cleanup unlink failure
  }
}

function managedRecord(root, sessionId) {
  const file = recordPath(root, sessionId);
  if (!fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const validRole = record.role === "ask" || record.role === "plan-review";
  if (record.version !== 1 || !validRole || record.projectRoot !== root ||
      record.sessionId !== sessionId || typeof record.model !== "string") {
    throw new Error("受管理子会话身份记录无效，请停止并检查 pane 归属。");
  }
  if (record.role === "plan-review" && (typeof record.taskId !== "string" || typeof record.taskRelPath !== "string")) {
    throw new Error("方案评审身份记录缺少任务归属，请停止并检查。");
  }
  return record;
}

function run(deps, command, args, timeout = 15000) {
  return deps.execFileSync(command, args, {
    encoding: "utf8", windowsHide: true, timeout,
  }).toString();
}

function json(deps, command, args, timeout) {
  const result = JSON.parse(run(deps, command, args, timeout));
  if (result && result.error) throw new Error(String(result.error));
  return result;
}

function hcGet(deps, terminalId) {
  try {
    return json(deps, "hc", ["get", terminalId], 10000);
  } catch {
    return null;
  }
}

function hcSend(deps, terminalId, message) {
  return run(deps, "hc", ["send", terminalId, message], 15000);
}

function parentPane(deps, terminalId) {
  const layout = json(deps, "herdr-app", ["ls"]);
  const matches = (layout.spaces ?? [])
    .flatMap((space) => space.tabs ?? [])
    .flatMap((tab) => tab.terminals ?? [])
    .filter((terminal) => terminal.terminal === terminalId && typeof terminal.pane === "string");
  if (matches.length !== 1) throw new Error("无法唯一定位 A 所属的 pane，已取消创建。");
  return matches[0].pane;
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

function readReviewAgentConfig(root) {
  const file = path.join(root, ".agents", "agents", "trellis-plan-review.md");
  if (!fs.existsSync(file)) return { meta: {}, body: "" };
  try {
    return parseFrontmatter(fs.readFileSync(file, "utf8"));
  } catch {
    return { meta: {}, body: "" };
  }
}

function splitProviderModel(spec, fallbackThinking) {
  let raw = String(spec || "").trim();
  if (!raw) return null;
  let thinking = fallbackThinking ? String(fallbackThinking).trim() : undefined;
  const lastColon = raw.lastIndexOf(":");
  if (lastColon > 0) {
    const candidate = raw.slice(lastColon + 1).trim();
    if (VALID_THINKING.has(candidate)) {
      thinking = candidate;
      raw = raw.slice(0, lastColon).trim();
    }
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash >= raw.length - 1) return null;
  const provider = raw.slice(0, slash).trim();
  const model = raw.slice(slash + 1).trim();
  if (!provider || !model) return null;
  return { provider, model, thinking };
}

function readCurrentTaskRel(root) {
  const file = path.join(root, ".trellis", ".current-task");
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw ? toPosix(raw) : null;
  } catch {
    return null;
  }
}

function resolveTaskRef(root, explicitTask) {
  const raw = (explicitTask && String(explicitTask).trim()) || readCurrentTaskRel(root);
  if (!raw) return null;
  const normalized = toPosix(raw).replace(/\/+$/, "");
  const rel = normalized.startsWith(".trellis/tasks/")
    ? normalized
    : `.trellis/tasks/${normalized.replace(/^\/+/, "")}`;
  const absDir = ensureInsideRoot(root, rel);
  const tasksRoot = ensureInsideRoot(root, ".trellis/tasks");
  if (!isInsideRoot(tasksRoot, absDir) || normalizeForCompare(absDir) === normalizeForCompare(tasksRoot)) {
    throw new Error(`任务路径必须位于 .trellis/tasks/ 下：${raw}`);
  }
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`未找到任务目录：${rel}`);
  }
  const taskId = path.basename(absDir);
  return { taskId, taskRelPath: rel, taskAbsDir: absDir };
}

function readTaskStatus(taskAbsDir) {
  const data = safeReadJson(path.join(taskAbsDir, "task.json"));
  return typeof data?.status === "string" ? data.status : null;
}

function roundReportRelPath(taskRelPath, round) {
  return toPosix(path.join(taskRelPath, "plan-review", `round-${round}.md`));
}

function roundReportAbsPath(root, taskRelPath, round) {
  return ensureInsideRoot(root, roundReportRelPath(taskRelPath, round));
}

function resolutionRelPath(taskRelPath, round) {
  return toPosix(path.join(taskRelPath, "plan-review", `resolution-${round}.md`));
}

function acpClient(deps, clientName = "trellis-herdr") {
  const child = deps.spawn("agy", ["acp", "--stdio"], {
    cwd: deps.root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let sequence = 0;
  let failure;
  const rejectAll = (error) => {
    failure = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("error", rejectAll);
  child.stdin.on("error", rejectAll);
  child.on("exit", () => rejectAll(new Error("Antigravity ACP 连接已结束。")));
  child.stderr.on("data", () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === "session/request_permission") {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id,
        result: { outcome: { outcome: "cancelled" } } }) + "\n");
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  });
  return {
    request(method, params) {
      if (failure) return Promise.reject(failure);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`原生 ACP ${method} 超时。`));
        }, 20000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    close() {
      lines.close();
      child.stdin.end();
      child.kill();
    },
  };
}

async function forkNative(deps, sourceId, model) {
  const client = acpClient(deps, "trellis-ask");
  const opened = [];
  try {
    const init = await client.request("initialize", {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "trellis-ask", version: "1" },
    });
    const capabilities = init.agentCapabilities?.sessionCapabilities;
    if (!capabilities || capabilities.fork === undefined || capabilities.fork === false) {
      throw new Error("当前 Antigravity ACP 未声明原生 fork 能力。");
    }
    await client.request("session/load", { sessionId: sourceId, cwd: deps.root, mcpServers: [] });
    opened.push(sourceId);
    const fork = await client.request("session/fork", { sessionId: sourceId, cwd: deps.root, mcpServers: [] });
    if (!fork.sessionId || fork.sessionId === sourceId) throw new Error("原生 fork 未返回独立会话 ID。");
    recordPath(deps.root, fork.sessionId);
    opened.push(fork.sessionId);
    await client.request("session/set_model", { sessionId: fork.sessionId, modelId: model });
    return fork.sessionId;
  } finally {
    try {
      for (const sessionId of opened.reverse()) {
        await client.request("session/close", { sessionId });
      }
    } finally { client.close(); }
  }
}

async function createBlankNative(deps, model) {
  const client = acpClient(deps, "trellis-plan-review");
  let sessionId = null;
  try {
    await client.request("initialize", {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "trellis-plan-review", version: "1" },
    });
    const created = await client.request("session/new", { cwd: deps.root, mcpServers: [] });
    if (!created?.sessionId) throw new Error("原生 ACP session/new 未返回独立会话 ID。");
    sessionId = created.sessionId;
    recordPath(deps.root, sessionId);
    await client.request("session/set_model", { sessionId, modelId: model });
    return sessionId;
  } finally {
    try {
      if (sessionId) await client.request("session/close", { sessionId });
    } finally { client.close(); }
  }
}

function buildReviewPrompt({ taskRelPath, round, focusNote, backend }) {
  const reportRel = roundReportRelPath(taskRelPath, round);
  const writeHint = backend === "agy"
    ? `请直接使用 write_file 工具将完整 Markdown 评审报告写入 \`${reportRel}\`（Overwrite=true）。`
    : `请直接使用 write 工具将完整 Markdown 评审报告写入 \`${reportRel}\`。`;
  const lines = [
    `请作为独立方案评审专家（B）对任务 \`${taskRelPath}\` 执行第 ${round} 轮方案评审。`,
    `1. 读取该任务的规划文档（\`${taskRelPath}/prd.md\`、\`design.md\`、\`implement.md\` 及已有的 \`plan-review/\` 记录）、相关 \`.trellis/spec/\` 规范及必要源码。`,
    round > 1
      ? "2. 本轮为复核轮次：重点核实上一轮阻断项是否已完整修复及修订是否引入副作用，避免制造无关吹毛求疵。"
      : "2. 重点核实业务正确性、契约完整性、边界异常、回退安全与是否存在过度设计。",
    `3. ${writeHint}其他任何文件均严格只读，禁止修改规划/业务代码、禁止执行命令或派发子代理。`,
    "4. 报告需包含 Overall Verdict、Blocking Issues (YES/NO)，以及每条意见的 Issue ID、Severity (BLOCKING/NON-BLOCKING)、Evidence 和 Recommendation。",
    "5. 写入报告后请直接结束本轮，系统会自动唤醒主会话 A；你的 pane 会保持打开供查看或复核。",
  ];
  if (focusNote && focusNote.trim()) {
    lines.push(`补充关注重点：${focusNote.trim()}`);
  }
  return lines.join("\n");
}

function buildWakeupMessage(state, round) {
  const reportRel = roundReportRelPath(state.taskRelPath, round);
  const resRel = resolutionRelPath(state.taskRelPath, round);
  return [
    `<trellis-plan-review-ready task="${state.taskId}" round="${round}">`,
    `任务 \`${state.taskId}\` 第 ${round} 轮独立方案评审已完成，报告已写入 \`${reportRel}\`。`,
    `1. 请读取 \`${reportRel}\`，逐条核实每项意见（不要盲从，对照代码与规范判断）。`,
    `2. 在 \`${resRel}\` 记录每条意见的处置结论（采纳 / 部分采纳 / 不采纳及依据），并修订对应规划文档。`,
    `3. 若存在已核实的阻断项且尚未达到自动复核上限（当前第 ${round}/${state.maxRounds} 轮），修订后可执行 \`node .agents/hooks/trellis-herdr.cjs review --task ${state.taskId}\` 发起复核并结束本轮；若无阻断项或仅剩需人工裁定的业务争议，请停在 planning 阶段向用户汇报并请求最终人工 review（切勿自动执行 task.py start）。`,
    "</trellis-plan-review-ready>",
  ].join("\n");
}

function tokenizeArgs(raw) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseReviewArgs(tokens) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--task" && tokens[i + 1]) { opts.task = tokens[++i]; continue; }
    if (t === "--backend" && tokens[i + 1]) { opts.backend = tokens[++i]; continue; }
    if (t === "--model" && tokens[i + 1]) { opts.model = tokens[++i]; continue; }
    if (t === "--launcher" && tokens[i + 1]) { opts.launcher = tokens[++i]; continue; }
    if (t === "--thinking" && tokens[i + 1]) { opts.thinking = tokens[++i]; continue; }
    if (t === "--note" && tokens[i + 1]) { opts.focusNote = tokens[++i]; continue; }
    if (t === "--max-rounds" && tokens[i + 1]) { opts.maxRounds = Number(tokens[++i]); continue; }
    positional.push(t);
  }
  if (!opts.model && positional.length > 0) {
    if (positional[0] === "pi" || positional[0] === "agy") {
      if (!opts.backend) opts.backend = positional.shift();
    }
    if (positional.length > 0 && !opts.model) {
      opts.model = positional.shift();
    }
  }
  if (!opts.focusNote && positional.length > 0) {
    opts.focusNote = positional.join(" ");
  }
  return opts;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnDetachedWatcher(deps, taskId, round) {
  if (deps.spawnWatcher) {
    return deps.spawnWatcher({ root: deps.root, taskId, round });
  }
  if (deps.disableWatcherSpawn) return undefined;
  const child = deps.spawn(
    process.execPath,
    [__filename, "watch", "--root", deps.root, "--task", taskId, "--round", String(round)],
    {
      cwd: deps.root,
      env: deps.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  if (typeof child.unref === "function") child.unref();
  return child.pid;
}

function resolveReviewConfig(deps, opts) {
  const agent = readReviewAgentConfig(deps.root);
  const backend = (opts.backend || agent.meta.backend || "").trim().toLowerCase();
  if (backend !== "pi" && backend !== "agy") {
    throw new Error("未指定有效的评审后端（backend 须为 pi 或 agy）。请在 .agents/agents/trellis-plan-review.md 配置或通过 --backend 传入。");
  }
  const model = (opts.model || agent.meta.model || "").trim();
  if (!model) {
    throw new Error("未指定评审模型 B。请在 .agents/agents/trellis-plan-review.md 配置 model 或通过参数传入（不静默猜测模型）。");
  }
  const launcher = (opts.launcher || deps.env.TRELLIS_PI_BIN || agent.meta.launcher || "pi").trim();
  const thinking = (opts.thinking || agent.meta.thinking || "").trim() || undefined;
  const rawMax = opts.maxRounds ?? (agent.meta.maxRounds ? Number(agent.meta.maxRounds) : DEFAULT_MAX_ROUNDS);
  const maxRounds = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : DEFAULT_MAX_ROUNDS;
  return { backend, model, launcher, thinking, maxRounds };
}

async function dispatchReview(deps, opts = {}) {
  const terminalId = deps.env.HC_TERMINAL_ID?.trim();
  if (!terminalId || !deps.env.HC_TERMINAL_SOCKET?.trim()) {
    throw new Error("当前不在 Herdr Desktop 托管终端中（缺少 HC_TERMINAL_ID / HC_TERMINAL_SOCKET）。");
  }
  const parentSessionId = opts.parentSessionId || loadTerminalBinding(deps.root, terminalId)?.conversationId;
  if (!parentSessionId) {
    throw new Error("无法确定当前 Antigravity 原生会话身份（终端绑定记录缺失）。请先在主会话中触发一次正常交互后再发起评审。");
  }
  const existingChild = managedRecord(deps.root, parentSessionId);
  if (existingChild) {
    throw new Error("受管理子会话不允许再次发起方案评审。");
  }
  const taskRef = resolveTaskRef(deps.root, opts.task);
  if (!taskRef) {
    throw new Error("未找到目标 Trellis 任务。请先绑定当前任务或通过 --task <任务目录名> 显式指定。");
  }
  const status = readTaskStatus(taskRef.taskAbsDir);
  if (status && status !== "planning") {
    throw new Error(`任务 ${taskRef.taskId} 当前状态为 "${status}"，仅允许对 planning 阶段任务发起方案评审。`);
  }

  const cfg = resolveReviewConfig(deps, opts);
  let canonicalModel = cfg.model;
  let parsedPi = null;
  if (cfg.backend === "pi") {
    const piHerdrExt = path.join(deps.root, ".pi", "extensions", "trellis", "herdr.ts");
    if (!fs.existsSync(piHerdrExt)) {
      throw new Error("当前项目缺少 .pi/extensions/trellis/herdr.ts（无 Pi 单文件写入锁），拒绝裸起 Pi 评审进程。");
    }
    parsedPi = splitProviderModel(cfg.model, cfg.thinking);
    if (!parsedPi) {
      throw new Error(`Pi 评审模型格式无效："${cfg.model}"。必须包含完整的 provider/model（例如 business-gpt/gpt-6.1-sol）。`);
    }
    canonicalModel = `${parsedPi.provider}/${parsedPi.model}`;
  }

  const paneId = parentPane(deps, terminalId);
  const existing = loadTaskState(deps.root, taskRef.taskId);
  if (existing && typeof existing.pendingRound === "number" &&
      !fs.existsSync(roundReportAbsPath(deps.root, taskRef.taskRelPath, existing.pendingRound))) {
    const liveInfo = existing.reviewPane ? hcGet(deps, existing.reviewPane.terminalId) : null;
    if (liveInfo && liveInfo.state === "live") {
      if (!isPidAlive(existing.watcherPid)) {
        const pid = spawnDetachedWatcher(deps, taskRef.taskId, existing.pendingRound);
        if (pid) { existing.watcherPid = pid; saveTaskState(deps.root, existing); }
      }
      return `任务 ${taskRef.taskId} 第 ${existing.pendingRound} 轮方案评审仍在进行中（backend: ${existing.reviewPane?.backend ?? "pi"}, terminal: ${existing.reviewPane?.terminalId}），未重复创建。`;
    }
  }

  const nextRound = (existing?.currentRound ?? 0) + 1;
  const maxRounds = existing?.maxRounds ?? cfg.maxRounds;
  if (!opts.fromUserCommand && nextRound > maxRounds) {
    return `任务 ${taskRef.taskId} 已达到自动复核轮次上限（${maxRounds} 轮）。请停在 planning 阶段，将剩余争议交由用户做最终人工 review（用户仍可手动执行 /trellis-plan-review 补审）。`;
  }

  let reviewPane = existing?.reviewPane;
  let reused = false;
  if (reviewPane && (reviewPane.backend ?? "pi") === cfg.backend && reviewPane.model === canonicalModel) {
    const info = hcGet(deps, reviewPane.terminalId);
    if (info && info.state === "live") reused = true;
    else reviewPane = undefined;
  } else {
    reviewPane = undefined;
  }

  const state = existing ?? {
    version: 1,
    projectRoot: deps.root,
    taskId: taskRef.taskId,
    taskRelPath: taskRef.taskRelPath,
    parentPlatform: "antigravity",
    parentSessionId,
    parentTerminalId: terminalId,
    parentPaneId: paneId,
    askPanes: [],
    currentRound: 0,
    maxRounds,
    updatedAt: new Date().toISOString(),
  };
  state.parentPlatform = "antigravity";
  state.parentSessionId = parentSessionId;
  state.parentTerminalId = terminalId;
  state.parentPaneId = paneId;
  state.maxRounds = maxRounds;
  delete state.deliveryError;

  const focusBefore = (() => {
    try { return json(deps, "herdr-app", ["status"]).focused_pane; } catch { return null; }
  })();

  if (!reviewPane) {
    let childSessionId;
    let argv;
    let agyRecord = null;
    if (cfg.backend === "pi") {
      childSessionId = `trellis-review-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      argv = [
        cfg.launcher,
        "--provider", parsedPi.provider,
        "--model", parsedPi.model,
        "--session-id", childSessionId,
        "--no-mcp",
        "--tools", "read,find,grep,ls,write",
      ];
      if (parsedPi.thinking) argv.push("--thinking", parsedPi.thinking);
    } else {
      childSessionId = await createBlankNative(deps, canonicalModel);
      argv = ["agy", "--conversation", childSessionId, "--model", canonicalModel];
      agyRecord = {
        version: 1,
        role: "plan-review",
        projectRoot: deps.root,
        taskId: taskRef.taskId,
        taskRelPath: taskRef.taskRelPath,
        sessionId: childSessionId,
        parentSessionId,
        parentTerminalId: terminalId,
        parentPaneId: paneId,
        model: canonicalModel,
        createdAt: new Date().toISOString(),
      };
      saveRecord(deps.root, agyRecord);
    }

    // Pre-persist round & child session ID so child SessionStart/tool_call recognizes its role immediately.
    state.currentRound = nextRound;
    state.pendingRound = nextRound;
    state.reviewPane = {
      paneId: "",
      terminalId: "",
      sessionId: childSessionId,
      role: "plan-review",
      backend: cfg.backend,
      model: canonicalModel,
      ...(parsedPi?.thinking ? { thinking: parsedPi.thinking } : {}),
      createdAt: new Date().toISOString(),
    };
    saveTaskState(deps.root, state);

    try {
      const splitRes = json(deps, "herdr-app", ["do", "pane.split", JSON.stringify({
        pane: paneId, direction: "right", argv,
      })]);
      if (typeof splitRes.pane !== "string" || typeof splitRes.terminal !== "string") {
        throw new Error("Herdr 未返回有效的 pane/terminal ID。");
      }
      reviewPane = {
        ...state.reviewPane,
        paneId: splitRes.pane,
        terminalId: splitRes.terminal,
      };
      state.reviewPane = reviewPane;
      saveTaskState(deps.root, state);
      if (agyRecord) {
        agyRecord.paneId = splitRes.pane;
        agyRecord.terminalId = splitRes.terminal;
        saveRecord(deps.root, agyRecord);
      }

      run(deps, "hc", ["wait", splitRes.terminal, "--timeout", "30"], 35000);
      const info = hcGet(deps, splitRes.terminal);
      const expectedApp = cfg.backend === "pi" ? "pi" : "antigravity";
      if (!info || info.state !== "live" || info.status?.app !== expectedApp ||
          !["idle", "done"].includes(info.status?.state)) {
        throw new Error(`评审 pane B（${expectedApp}）尚未以可接收输入状态就绪，请检查已创建的 pane（${splitRes.terminal}）。`);
      }

      if (focusBefore === paneId) {
        try {
          if (json(deps, "herdr-app", ["status"]).focused_pane === splitRes.pane) {
            run(deps, "herdr-app", ["do", "pane.focus", JSON.stringify({ pane: paneId })]);
          }
        } catch {
          // 焦点恢复失败不影响评审派发，也不抢用户已切走的其他页面。
        }
      }
    } catch (error) {
      state.deliveryError = error.message;
      delete state.pendingRound;
      state.currentRound = existing?.currentRound ?? 0;
      saveTaskState(deps.root, state);
      if (agyRecord) {
        agyRecord.error = error.message;
        saveRecord(deps.root, agyRecord);
      }
      throw error;
    }
  } else {
    state.currentRound = nextRound;
    state.pendingRound = nextRound;
    saveTaskState(deps.root, state);
  }

  const prompt = buildReviewPrompt({
    taskRelPath: taskRef.taskRelPath,
    round: nextRound,
    focusNote: opts.focusNote,
    backend: cfg.backend,
  });
  hcSend(deps, reviewPane.terminalId, prompt);

  const watcherPid = spawnDetachedWatcher(deps, taskRef.taskId, nextRound);
  if (watcherPid) {
    state.watcherPid = watcherPid;
    saveTaskState(deps.root, state);
  }

  return [
    `已派发任务 \`${taskRef.taskId}\` 第 ${nextRound} 轮方案评审（${reused ? "复用" : "新建"} ${cfg.backend} pane）。`,
    `- 评审后端 / 模型：\`${cfg.backend}\` / \`${canonicalModel}\``,
    `- Pane / Terminal：\`${reviewPane.paneId}\` / \`${reviewPane.terminalId}\``,
    `- 预期报告路径：\`${roundReportRelPath(taskRef.taskRelPath, nextRound)}\``,
    "请结束当前轮次，无需阻塞等待；B 写完报告并结束后将自动唤醒本会话（B pane 会保持打开不自动关闭）。",
  ].join("\n");
}

function evaluateAndDeliver(deps, taskId, round, opts = {}) {
  const state = loadTaskState(deps.root, taskId);
  if (!state) return { action: "stop", reason: "state_missing" };
  const allowErrorRetry = Boolean(opts.allowErrorRetry && state.deliveryError && state.lastDeliveredRound === round);
  if (!allowErrorRetry) {
    if (state.lastDeliveredRound === round) return { action: "stop", reason: "already_delivered" };
    if (state.pendingRound !== round) return { action: "stop", reason: "round_changed" };
  }

  const reportAbs = roundReportAbsPath(deps.root, state.taskRelPath, round);
  if (!fs.existsSync(reportAbs)) return { action: "wait", reason: "report_missing" };
  const stat = fs.statSync(reportAbs);
  const content = fs.readFileSync(reportAbs, "utf8");
  if (!content.trim()) return { action: "wait", reason: "report_empty" };
  if (opts.requireStable) {
    const sig = `${stat.size}:${stat.mtimeMs}`;
    if (opts.lastReportSig !== sig) {
      return { action: "wait", reason: "report_stabilizing", reportSig: sig };
    }
  }

  if (state.reviewPane?.terminalId) {
    const bInfo = hcGet(deps, state.reviewPane.terminalId);
    if (bInfo && bInfo.state === "live" && bInfo.status?.state === "working") {
      return { action: "wait", reason: "reviewer_working" };
    }
  }

  const taskAbsDir = ensureInsideRoot(deps.root, state.taskRelPath);
  const taskStatus = readTaskStatus(taskAbsDir);
  if (taskStatus && taskStatus !== "planning") {
    return { action: "stop", reason: `task_status_${taskStatus}` };
  }
  const activeTaskRel = readCurrentTaskRel(deps.root);
  if (activeTaskRel && activeTaskRel !== state.taskRelPath) {
    state.deliveryError = `当前已切换到任务 ${activeTaskRel}，未自动投递 ${state.taskId} 第 ${round} 轮评审；切回后请执行 /trellis-pane resume ${state.taskId}。`;
    saveTaskState(deps.root, state);
    return { action: "wait", reason: "task_switched" };
  }

  const binding = loadTerminalBinding(deps.root, state.parentTerminalId);
  if (binding && binding.conversationId !== state.parentSessionId) {
    state.deliveryError = `主终端 ${state.parentTerminalId} 已切换至新会话（${binding.conversationId}），已停止自动投递旧会话的评审结果。`;
    delete state.watcherPid;
    saveTaskState(deps.root, state);
    return { action: "stop", reason: "session_switched" };
  }

  const aInfo = hcGet(deps, state.parentTerminalId);
  if (!aInfo || aInfo.state !== "live") {
    state.deliveryError = `主终端 ${state.parentTerminalId} 不在线，评审报告已保留在 ${roundReportRelPath(state.taskRelPath, round)}。`;
    delete state.watcherPid;
    saveTaskState(deps.root, state);
    return { action: "stop", reason: "parent_not_live" };
  }
  if (aInfo.status?.app !== "antigravity" || !["idle", "done"].includes(aInfo.status?.state)) {
    return { action: "wait", reason: `parent_state_${aInfo.status?.state ?? "unknown"}` };
  }

  // Mark delivered atomically before sending to prevent duplicate replay on crash.
  state.lastDeliveredRound = round;
  delete state.pendingRound;
  delete state.deliveryError;
  delete state.watcherPid;
  state.deliveredAt = new Date().toISOString();
  saveTaskState(deps.root, state);

  try {
    hcSend(deps, state.parentTerminalId, buildWakeupMessage(state, round));
    return { action: "delivered", round };
  } catch (error) {
    state.deliveryError = `唤醒主会话失败：${error.message}。报告已保留，确认空闲后请执行 /trellis-pane resume ${state.taskId}。`;
    saveTaskState(deps.root, state);
    return { action: "error", reason: error.message };
  }
}

async function runWatchLoop(deps, { taskId, round, intervalMs = DEFAULT_WATCH_INTERVAL_MS, timeoutMs = DEFAULT_WATCH_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs;
  let lastReportSig = null;
  while (Date.now() < deadline) {
    const res = evaluateAndDeliver(deps, taskId, round, { requireStable: true, lastReportSig });
    if (res.reportSig) lastReportSig = res.reportSig;
    if (res.action === "delivered" || res.action === "stop" || res.action === "error") {
      return res;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const state = loadTaskState(deps.root, taskId);
  if (state && state.pendingRound === round) {
    state.deliveryError = `等待第 ${round} 轮评审超时，请用 /trellis-pane status 查看 B pane 状态，必要时执行 /trellis-pane resume ${taskId}。`;
    delete state.watcherPid;
    saveTaskState(deps.root, state);
  }
  return { action: "timeout", reason: "watch_timeout" };
}

function paneStatus(deps, taskArg) {
  const states = taskArg
    ? [loadTaskState(deps.root, resolveTaskRef(deps.root, taskArg).taskId)].filter(Boolean)
    : listAllTaskStates(deps.root);
  const agyRecords = listAllAntigravityRecords(deps.root).filter((r) => r.role === "ask");
  const lines = [];
  if (states.length === 0 && agyRecords.length === 0) {
    return "当前没有由 Trellis Herdr 管理的方案评审或独立问答 pane。";
  }
  for (const s of states) {
    const bInfo = s.reviewPane?.terminalId ? hcGet(deps, s.reviewPane.terminalId) : null;
    const bState = bInfo ? `${bInfo.state}/${bInfo.status?.state ?? "unknown"}` : "offline";
    const reportRound = s.pendingRound ?? s.currentRound;
    const reportExists = reportRound > 0 && fs.existsSync(roundReportAbsPath(deps.root, s.taskRelPath, reportRound));
    lines.push(`- 任务 \`${s.taskId}\`：round=${s.currentRound}/${s.maxRounds}, pending=${s.pendingRound ?? "none"}, delivered=${s.lastDeliveredRound ?? "none"}, report=${reportExists ? "ready" : "absent"}`);
    if (s.reviewPane) {
      lines.push(`  - 评审 pane：\`${s.reviewPane.paneId}\` / \`${s.reviewPane.terminalId}\`（backend=${s.reviewPane.backend ?? "pi"}, model=${s.reviewPane.model}, status=${bState}）`);
    }
    if (s.deliveryError) {
      lines.push(`  - 诊断：${s.deliveryError}`);
    }
  }
  for (const ask of agyRecords) {
    const info = ask.terminalId ? hcGet(deps, ask.terminalId) : null;
    const st = info ? `${info.state}/${info.status?.state ?? "unknown"}` : "offline";
    lines.push(`- 独立问答 pane：\`${ask.paneId ?? "?"}\` / \`${ask.terminalId ?? "?"}\`（session=${ask.sessionId}, model=${ask.model}, status=${st}）`);
  }
  return lines.join("\n");
}

function paneResume(deps, taskArg) {
  const taskRef = resolveTaskRef(deps.root, taskArg);
  if (!taskRef) throw new Error("未找到要恢复的任务，请通过 /trellis-pane resume <task> 指定。");
  const state = loadTaskState(deps.root, taskRef.taskId);
  if (!state) throw new Error(`任务 ${taskRef.taskId} 没有评审运行记录。`);
  const round = typeof state.pendingRound === "number"
    ? state.pendingRound
    : (state.deliveryError && typeof state.lastDeliveredRound === "number" ? state.lastDeliveredRound : null);
  if (!round) return `任务 ${taskRef.taskId} 当前没有待恢复的评审轮次。`;
  const res = evaluateAndDeliver(deps, taskRef.taskId, round, { requireStable: false, allowErrorRetry: true });
  if (res.action === "delivered") {
    return `已恢复并唤醒任务 ${taskRef.taskId} 第 ${round} 轮方案评审。`;
  }
  return `任务 ${taskRef.taskId} 第 ${round} 轮暂无法恢复（原因：${res.reason}）。请确认报告已写入且 A/B 均处于空闲状态后重试。`;
}

function paneClose(deps, targetId) {
  const target = String(targetId || "").trim();
  if (!target) throw new Error("请指定要关闭的受管理 pane ID 或 terminal ID（先用 /trellis-pane status 查看）。");
  const states = listAllTaskStates(deps.root);
  const agyRecords = listAllAntigravityRecords(deps.root);
  for (const s of states) {
    if (s.parentPaneId === target || s.parentTerminalId === target) {
      throw new Error(`拒绝关闭主会话 A 的 pane/terminal（${target}）。`);
    }
  }
  let matchedPaneId = null;
  let matchedTaskState = null;
  let matchedAgyRecord = null;
  for (const s of states) {
    if (s.reviewPane && (s.reviewPane.paneId === target || s.reviewPane.terminalId === target)) {
      matchedPaneId = s.reviewPane.paneId;
      matchedTaskState = s;
      break;
    }
  }
  for (const rec of agyRecords) {
    if (rec.paneId === target || rec.terminalId === target) {
      matchedPaneId = matchedPaneId || rec.paneId;
      matchedAgyRecord = rec;
      break;
    }
  }
  if (!matchedPaneId) {
    throw new Error(`未在受管理记录中找到 pane/terminal "${target}"，拒绝关闭未登记的 pane。`);
  }
  try {
    json(deps, "herdr-app", ["do", "pane.close", JSON.stringify({ pane: matchedPaneId })]);
  } catch (error) {
    // 若 pane 已被用户关闭则视为已关闭，仅清理记录
    if (!/not found|unknown|closed/i.test(error.message)) throw error;
  }
  if (matchedTaskState) {
    const recId = matchedTaskState.reviewPane?.sessionId;
    delete matchedTaskState.reviewPane;
    saveTaskState(deps.root, matchedTaskState);
    if (recId) removeFileIfExists(recordPath(deps.root, recId));
  }
  if (matchedAgyRecord) {
    removeFileIfExists(recordPath(deps.root, matchedAgyRecord.sessionId));
  }
  return `已关闭受管理 pane \`${matchedPaneId}\`（评审报告与对话历史已保留）。`;
}

function paneCleanup(deps, taskArg) {
  const states = taskArg
    ? [loadTaskState(deps.root, sanitizeTaskId(taskArg.replace(/^.*[/\\]/, "")))].filter(Boolean)
    : listAllTaskStates(deps.root);
  const agyAsks = listAllAntigravityRecords(deps.root).filter((r) => r.role === "ask");
  const closed = [];
  const kept = [];

  const tryCloseOwned = (label, paneId, terminalId, onClosed) => {
    const info = terminalId ? hcGet(deps, terminalId) : null;
    if (!info || info.state !== "live") {
      onClosed();
      closed.push(`${label}（已离线，已清记录）`);
      return;
    }
    const st = info.status?.state;
    if (st === "idle" || st === "done") {
      json(deps, "herdr-app", ["do", "pane.close", JSON.stringify({ pane: paneId })]);
      onClosed();
      closed.push(`${label}（${paneId}/${terminalId}）`);
      return;
    }
    kept.push(`${label}（${paneId}/${terminalId}，当前状态 ${st ?? "unknown"}，保留）`);
  };

  for (const s of states) {
    const activeDir = path.join(deps.root, s.taskRelPath);
    const taskStatus = fs.existsSync(activeDir) ? readTaskStatus(activeDir) : "archived";
    if (!taskArg && taskStatus === "planning") {
      kept.push(`任务 ${s.taskId} 仍处于 planning，跳过自动清理`);
      continue;
    }
    let reviewRemoved = !s.reviewPane;
    if (s.reviewPane) {
      const rp = s.reviewPane;
      tryCloseOwned(`评审 ${s.taskId}`, rp.paneId, rp.terminalId, () => {
        reviewRemoved = true;
        removeFileIfExists(recordPath(deps.root, rp.sessionId));
      });
    }
    if (reviewRemoved) {
      removeFileIfExists(taskStatePath(deps.root, s.taskId));
    }
  }

  if (!taskArg) {
    for (const ask of agyAsks) {
      if (!ask.paneId) continue;
      tryCloseOwned(`问答 ${ask.sessionId.slice(0, 8)}`, ask.paneId, ask.terminalId, () => {
        removeFileIfExists(recordPath(deps.root, ask.sessionId));
      });
    }
  }

  const lines = [];
  if (closed.length > 0) lines.push(`已清理：${closed.join("；")}`);
  if (kept.length > 0) lines.push(`已保留：${kept.join("；")}`);
  return lines.length > 0 ? lines.join("\n") : "没有需要清理的空闲受管理 pane。";
}

function handleChildPreToolUse(deps, child, input) {
  const toolName = input.toolCall?.name;
  if (child.role === "ask") {
    return READ_TOOLS.has(toolName)
      ? { decision: "allow" }
      : { decision: "deny", reason: "独立问答 pane 仅允许读取和搜索，不能写入、运行命令或派发任务。" };
  }
  // child.role === "plan-review"
  if (READ_TOOLS.has(toolName)) return { decision: "allow" };
  if (WRITE_TOOLS.has(toolName)) {
    const state = loadTaskState(deps.root, child.taskId);
    const round = state?.pendingRound;
    if (!Number.isInteger(round) || round < 1) {
      return { decision: "deny", reason: "权限限制：当前没有待提交的方案评审轮次，禁止写入文件。" };
    }
    const expectedRel = roundReportRelPath(child.taskRelPath, round);
    const expectedAbs = roundReportAbsPath(deps.root, child.taskRelPath, round);
    const args = input.toolCall?.args || {};
    const rawPath = typeof args.Path === "string" ? args.Path : (typeof args.path === "string" ? args.path : "");
    if (!rawPath.trim()) {
      return { decision: "deny", reason: `写路径限制：方案评审 pane 仅允许写入 ${expectedRel}。` };
    }
    const baseCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : deps.root;
    const resolvedTarget = path.isAbsolute(rawPath.trim())
      ? path.resolve(rawPath.trim())
      : path.resolve(baseCwd, rawPath.trim());
    if (!isInsideRoot(deps.root, resolvedTarget) ||
        normalizeForCompare(resolvedTarget) !== normalizeForCompare(expectedAbs)) {
      return { decision: "deny", reason: `写路径限制：方案评审 pane 仅允许写入当前轮次报告 ${expectedRel}，禁止写入 ${rawPath.trim()}。` };
    }
    return { decision: "allow" };
  }
  return { decision: "deny", reason: `只读隔离限制：方案评审 pane 禁止调用工具 "${toolName ?? "unknown"}"。` };
}

async function handleHook(input, overrides = {}) {
  const deps = { root: path.resolve(__dirname, "../.."), env: process.env, execFileSync, spawn, ...overrides };
  deps.root = fs.realpathSync(deps.root);
  const event = input.hookEventName;
  const text = typeof input.lastUserInput === "string" ? input.lastUserInput.trim() : "";
  const asking = /^\/trellis-ask(?:\s|$)/.test(text);
  const reviewing = /^\/trellis-plan-review(?:\s|$)/.test(text);
  const managingPane = /^\/trellis-pane(?:\s|$)/.test(text);
  try {
    const child = input.conversationId ? managedRecord(deps.root, input.conversationId) : null;
    if (child) {
      if (event === "PreToolUse") {
        return handleChildPreToolUse(deps, child, input);
      }
      if (event === "SessionStart" || event === "PreInvocation") {
        if (input.modelName !== child.model) {
          const label = child.role === "plan-review" ? "评审" : "问答";
          return stop(`${label}模型不符：预期 ${child.model}，实际 ${input.modelName ?? "unknown"}。`);
        }
        if (asking || reviewing || managingPane) {
          return stop(child.role === "plan-review"
            ? "方案评审 pane 不能再次派发评审、问答或管理 pane。"
            : "独立问答 pane 不能再次派发问答，请在此直接提问。");
        }
        if (child.role === "plan-review") {
          const agent = readReviewAgentConfig(deps.root);
          return { injectSteps: [{ systemMessage: { systemMessage: agent.body || DEFAULT_REVIEW_ROLE } }] };
        }
        return { injectSteps: [{ systemMessage: { systemMessage: ASK_ROLE } }] };
      }
      return {};
    }

    // Record parent terminal -> native conversationId binding on main session events.
    if ((event === "SessionStart" || event === "PreInvocation") &&
        input.conversationId &&
        (!input.rootConversationId || input.rootConversationId === input.conversationId) &&
        deps.env.HC_TERMINAL_ID?.trim()) {
      saveTerminalBinding(deps.root, {
        version: 1,
        projectRoot: deps.root,
        terminalId: deps.env.HC_TERMINAL_ID.trim(),
        conversationId: input.conversationId,
        modelName: input.modelName ?? null,
        updatedAt: new Date().toISOString(),
      });
    }

    if (event === "PreToolUse") return { decision: "allow" };
    if (event !== "PreInvocation") return {};

    if (reviewing) {
      if (!input.conversationId) throw new Error("缺少当前原生会话身份，已取消派发。");
      if (input.rootConversationId && input.rootConversationId !== input.conversationId) {
        throw new Error("子代理不能派发方案评审。");
      }
      const rest = text.slice("/trellis-plan-review".length).trim();
      const opts = parseReviewArgs(tokenizeArgs(rest));
      const msg = await dispatchReview(deps, { ...opts, parentSessionId: input.conversationId, fromUserCommand: true });
      return stop(msg);
    }

    if (managingPane) {
      const tokens = tokenizeArgs(text.slice("/trellis-pane".length).trim());
      const sub = (tokens[0] || "status").toLowerCase();
      if (sub === "status") return stop(paneStatus(deps, tokens[1]));
      if (sub === "resume") return stop(paneResume(deps, tokens[1]));
      if (sub === "close") return stop(paneClose(deps, tokens[1]));
      if (sub === "cleanup") return stop(paneCleanup(deps, tokens[1]));
      return stop("用法：/trellis-pane status [task] | resume [task] | close <pane|terminal> | cleanup [task]");
    }

    if (!asking) return {};
    if (text !== "/trellis-ask") {
      return stop("Antigravity 仅支持无参 /trellis-ask。请先打开分支，再在新 pane 中提问；当前已提交的输入仍由原生客户端保留在 A 的历史中。");
    }
    if (!input.conversationId || !input.modelName) throw new Error("缺少当前原生会话身份或模型，已取消创建。");
    if (input.rootConversationId && input.rootConversationId !== input.conversationId) {
      throw new Error("子代理不能派发独立问答。");
    }
    const terminalId = deps.env.HC_TERMINAL_ID?.trim();
    if (!terminalId || !deps.env.HC_TERMINAL_SOCKET?.trim()) throw new Error("当前不在 Herdr Desktop 托管终端中。");
    const paneId = parentPane(deps, terminalId);
    const sessionId = await forkNative(deps, input.conversationId, input.modelName);
    const record = {
      version: 1, role: "ask", projectRoot: deps.root, sessionId,
      parentSessionId: input.conversationId, parentTerminalId: terminalId, parentPaneId: paneId,
      model: input.modelName, createdAt: new Date().toISOString(),
    };
    saveRecord(deps.root, record);
    try {
      const result = json(deps, "herdr-app", ["do", "pane.split", JSON.stringify({
        pane: paneId, direction: "right",
        argv: ["agy", "--conversation", sessionId, "--model", input.modelName, "--mode", "plan"],
      })]);
      if (typeof result.pane !== "string" || typeof result.terminal !== "string") {
        throw new Error("Herdr 未返回有效的 pane/terminal ID。");
      }
      record.paneId = result.pane;
      record.terminalId = result.terminal;
      saveRecord(deps.root, record);
      run(deps, "hc", ["wait", result.terminal, "--timeout", "25"], 30000);
      const info = json(deps, "hc", ["get", result.terminal]);
      if (info.state !== "live" || info.status?.app !== "antigravity" ||
          !["idle", "done"].includes(info.status?.state)) {
        throw new Error("B 尚未以可接收输入的 Antigravity 状态就绪，请查看已创建的 pane。");
      }
      const focused = json(deps, "herdr-app", ["status"]).focused_pane;
      if (focused === paneId || focused === result.pane) {
        run(deps, "herdr-app", ["do", "pane.focus", JSON.stringify({ pane: result.pane })]);
      }
      return stop(`已在 A 所在页面打开独立问答 pane（${result.terminal}，模型 ${input.modelName}）。请在 B 中输入问题和追问；问答不会自动回传 A。`);
    } catch (error) {
      record.error = error.message;
      saveRecord(deps.root, record);
      throw new Error(`${error.message} 分支会话 ${sessionId} 已保留，未转交 A 的模型。`);
    }
  } catch (error) {
    if (event === "PreToolUse") return { decision: "deny", reason: error.message };
    if (reviewing) return stop(`Trellis 方案评审未启动：${error.message}`);
    if (managingPane) return stop(`Trellis pane 操作失败：${error.message}`);
    return stop(`Trellis 问答未启动：${error.message}`);
  }
}

async function runCli(argv, overrides = {}) {
  const sub = (argv[0] || "").toLowerCase();
  const rest = argv.slice(1);
  let explicitRoot = null;
  const filtered = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--root" && rest[i + 1]) { explicitRoot = rest[++i]; continue; }
    filtered.push(rest[i]);
  }
  const deps = {
    root: fs.realpathSync(explicitRoot || path.resolve(__dirname, "../..")),
    env: process.env,
    execFileSync,
    spawn,
    ...overrides,
  };
  if (sub === "review") {
    return dispatchReview(deps, { ...parseReviewArgs(filtered), fromUserCommand: false });
  }
  if (sub === "watch") {
    let taskId = "";
    let round = 0;
    let intervalMs = DEFAULT_WATCH_INTERVAL_MS;
    let timeoutMs = DEFAULT_WATCH_TIMEOUT_MS;
    for (let i = 0; i < filtered.length; i++) {
      if (filtered[i] === "--task" && filtered[i + 1]) taskId = filtered[++i];
      else if (filtered[i] === "--round" && filtered[i + 1]) round = Number(filtered[++i]);
      else if (filtered[i] === "--interval" && filtered[i + 1]) intervalMs = Number(filtered[++i]);
      else if (filtered[i] === "--timeout" && filtered[i + 1]) timeoutMs = Number(filtered[++i]);
    }
    if (!taskId || !Number.isInteger(round) || round < 1) {
      throw new Error("watch 需要有效的 --task <id> 与 --round <n>。");
    }
    const res = await runWatchLoop(deps, { taskId, round, intervalMs, timeoutMs });
    return JSON.stringify(res);
  }
  if (sub === "status") return paneStatus(deps, filtered[0]);
  if (sub === "resume") return paneResume(deps, filtered[0]);
  if (sub === "close") return paneClose(deps, filtered[0]);
  if (sub === "cleanup") return paneCleanup(deps, filtered[0]);
  throw new Error("用法：node .agents/hooks/trellis-herdr.cjs <review|watch|status|resume|close|cleanup> [...]");
}

module.exports = {
  handleHook,
  forkNative,
  createBlankNative,
  dispatchReview,
  evaluateAndDeliver,
  runWatchLoop,
  paneStatus,
  paneResume,
  paneClose,
  paneCleanup,
  runCli,
};

if (require.main === module) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length > 0) {
    runCli(cliArgs)
      .then((output) => { if (output) process.stdout.write(String(output) + "\n"); })
      .catch((error) => {
        process.stderr.write(`Error: ${error.message}\n`);
        process.exit(1);
      });
  } else {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (data) => { buffer += data; });
    process.stdin.on("end", async () => {
      try { process.stdout.write(JSON.stringify(await handleHook(JSON.parse(buffer)))); }
      catch (error) {
        process.stdout.write(JSON.stringify({ ...stop(`Trellis hook 失败：${error.message}`), decision: "deny", reason: error.message }));
      }
    });
  }
}
