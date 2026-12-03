import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";

// ── Types ──────────────────────────────────────────────────────────────

export type HerdrRole = "plan-review" | "ask";

export interface HerdrPaneRecord {
  paneId: string;
  terminalId: string;
  sessionId: string;
  role: HerdrRole;
  model: string;
  thinking?: string;
  createdAt: string;
  forkedFrom?: string;
  question?: string;
}

export interface HerdrTaskState {
  version: 1;
  projectRoot: string;
  taskId: string;
  taskRelPath: string;
  parentSessionId: string;
  parentTerminalId: string;
  parentPaneId: string;
  reviewPane?: HerdrPaneRecord;
  askPanes: HerdrPaneRecord[];
  currentRound: number;
  pendingRound?: number;
  lastDeliveredRound?: number;
  maxRounds: number;
  updatedAt: string;
}

export interface HerdrAppStatus {
  space?: string;
  tab?: string;
  focused_pane?: string;
  agent?: string;
}

export interface HcTerminalInfo {
  address: string;
  state?: string;
  status?: {
    app?: string;
    state?: string;
    msg?: string;
  } | null;
  turn?: number;
  cwd?: string;
  foreground?: {
    argv?: string[];
    cwd?: string;
    name?: string;
    pid?: number;
  } | null;
}

export interface HerdrOpenResult {
  pane: string;
  terminal: string;
}

export interface HerdrDeps {
  execFileSync: (
    file: string,
    args: string[],
    options?: { encoding?: "utf8"; timeout?: number; windowsHide?: boolean },
  ) => string;
  env: NodeJS.ProcessEnv;
  now: () => number;
  randomId: (prefix: string) => string;
  pollIntervalMs: number;
}

export interface PiHostHelpers {
  resolveRoot: (ctx?: HerdrPiContext) => string;
  getKey: (input?: unknown, ctx?: HerdrPiContext) => string;
  currentSessionId: (ctx?: HerdrPiContext) => string | null;
  parseAgentFM: (content: string) => {
    model?: string;
    thinking?: string;
    tools?: string[];
    fallbackModels: string[];
  };
  readActiveTaskRel: (root: string, key: string | null) => string | null;
}

export interface HerdrPiContext {
  cwd?: string;
  hasUI?: boolean;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  model?: {
    provider?: string;
    id?: string;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
    getEntries?: () => unknown[];
  };
  ui?: {
    notify?: (msg: string, type?: "info" | "warning" | "error") => void;
    select?: (title: string, items: string[]) => Promise<string | undefined>;
    editor?: (title: string, prefill?: string) => Promise<string | undefined>;
    getEditorText?: () => string;
  };
}

export interface HerdrPiApi {
  registerTool?: (tool: unknown) => void;
  registerCommand?: (
    name: string,
    opts: {
      description?: string;
      handler: (args: string, ctx: HerdrPiContext) => unknown;
    },
  ) => void;
  on?: (
    event: string,
    handler: (event: unknown, ctx?: HerdrPiContext) => unknown,
  ) => void;
  appendEntry?: (customType: string, data?: unknown) => void;
  sendMessage?: (
    message: {
      customType: string;
      content: string;
      display?: boolean;
      details?: unknown;
    },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" },
  ) => void;
  getThinkingLevel?: () => string;
}

export interface ManagedChildMatch {
  role: HerdrRole;
  state: HerdrTaskState;
  pane: HerdrPaneRecord;
}

export interface ReviewIssueInput {
  id: string;
  blocking: boolean;
  evidence: string;
  summary: string;
  recommendation: string;
}

export interface TrellisPaneInput {
  action:
    | "review"
    | "complete_review"
    | "status"
    | "resume"
    | "close"
    | "cleanup";
  task?: string;
  model?: string;
  thinking?: string;
  focusNote?: string;
  target?: string;
  summary?: string;
  hasBlocking?: boolean;
  issues?: ReviewIssueInput[];
  content?: string;
}

// ── Constants ──────────────────────────────────────────────────────────

const RUNTIME_DIR_REL = join(".trellis", ".runtime", "herdr");
const DELIVERY_ENTRY_TYPE = "trellis-herdr-delivery";
const REVIEW_READY_MSG_TYPE = "trellis-plan-review-ready";
const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_POLL_MS = 1500;
const READY_WAIT_TIMEOUT_SEC = 45;
const CLI_TIMEOUT_MS = 30_000;
const VALID_THINKING = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const ASK_ALLOWED_TOOLS = new Set(["read", "find", "grep", "ls"]);
const REVIEW_ALLOWED_TOOLS = new Set([
  "read",
  "find",
  "grep",
  "ls",
  "trellis_pane",
]);
const ASK_TOOL_LIST = "read,find,grep,ls";
const REVIEW_TOOL_LIST = "read,find,grep,ls,trellis_pane";

export function defaultHerdrDeps(): HerdrDeps {
  return {
    execFileSync: (file, args, options) =>
      execFileSync(file, args, {
        encoding: "utf8",
        timeout: options?.timeout ?? CLI_TIMEOUT_MS,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    env: process.env,
    now: () => Date.now(),
    randomId: (prefix) =>
      `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
    pollIntervalMs: DEFAULT_POLL_MS,
  };
}

// ── Path & Atomic File Helpers ─────────────────────────────────────────

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function canonicalExisting(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(canonicalExisting(parent), abs.slice(parent.length + 1));
}

export function ensureInsideRoot(root: string, candidate: string): string {
  const rootReal = canonicalExisting(root);
  const targetReal = canonicalExisting(
    isAbsolute(candidate) ? candidate : join(rootReal, candidate),
  );
  const rel = relative(rootReal, targetReal);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path escapes project root: ${candidate}`);
  }
  return targetReal;
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function sanitizeTaskId(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function runtimeDir(root: string): string {
  return ensureInsideRoot(root, RUNTIME_DIR_REL);
}

export function taskStatePath(root: string, taskId: string): string {
  return ensureInsideRoot(
    root,
    join(RUNTIME_DIR_REL, `${sanitizeTaskId(taskId)}.json`),
  );
}

export function loadTaskState(
  root: string,
  taskId: string,
): HerdrTaskState | null {
  const data = safeReadJson<HerdrTaskState>(taskStatePath(root, taskId));
  if (!data || data.version !== 1 || typeof data.taskId !== "string") {
    return null;
  }
  if (!Array.isArray(data.askPanes)) data.askPanes = [];
  return data;
}

export function listAllTaskStates(root: string): HerdrTaskState[] {
  const dir = runtimeDir(root);
  if (!existsSync(dir)) return [];
  const states: HerdrTaskState[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const data = safeReadJson<HerdrTaskState>(join(dir, name));
    if (data && data.version === 1 && typeof data.taskId === "string") {
      if (!Array.isArray(data.askPanes)) data.askPanes = [];
      states.push(data);
    }
  }
  return states;
}

export function saveTaskState(root: string, state: HerdrTaskState): void {
  state.updatedAt = new Date().toISOString();
  writeFileAtomic(
    taskStatePath(root, state.taskId),
    JSON.stringify(state, null, 2) + "\n",
  );
}

export function removeTaskState(root: string, taskId: string): void {
  const p = taskStatePath(root, taskId);
  try {
    if (existsSync(p)) unlinkSync(p);
  } catch {
    // ignore
  }
}

export function findManagedChild(
  root: string,
  sessionId: string | null,
): ManagedChildMatch | null {
  if (!sessionId) return null;
  for (const state of listAllTaskStates(root)) {
    if (state.reviewPane && state.reviewPane.sessionId === sessionId) {
      return { role: "plan-review", state, pane: state.reviewPane };
    }
    const ask = state.askPanes.find((p) => p.sessionId === sessionId);
    if (ask) {
      return { role: "ask", state, pane: ask };
    }
  }
  return null;
}

// ── Model & Launcher Resolution ────────────────────────────────────────

export function splitProviderModel(
  spec: string,
  fallbackThinking?: string,
): { provider: string; model: string; thinking?: string } | null {
  let raw = spec.trim();
  if (!raw) return null;

  let thinking = fallbackThinking?.trim() || undefined;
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

export function formatContextModel(ctx?: HerdrPiContext): string | null {
  const provider = ctx?.model?.provider?.trim();
  const id = ctx?.model?.id?.trim();
  if (!provider || !id) return null;
  return `${provider}/${id}`;
}

export function isHerdrEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HC_TERMINAL_ID?.trim() && env.HC_TERMINAL_SOCKET?.trim(),
  );
}

export function parseJsonOutput<T>(raw: string, label: string): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`Invalid JSON from ${label}: ${trimmed.slice(0, 200)}`);
  }
}

export function getHerdrAppStatus(deps: HerdrDeps): HerdrAppStatus {
  const raw = deps.execFileSync("herdr-app", ["status"]);
  return parseJsonOutput<HerdrAppStatus>(raw, "herdr-app status");
}

export function getHcTerminalInfo(
  terminalId: string,
  deps: HerdrDeps,
): HcTerminalInfo | null {
  try {
    const raw = deps.execFileSync("hc", ["get", terminalId]);
    return parseJsonOutput<HcTerminalInfo>(raw, `hc get ${terminalId}`);
  } catch {
    return null;
  }
}

export function resolvePiLauncher(
  parentTerminalId: string | undefined,
  deps: HerdrDeps,
): string {
  const override = deps.env.TRELLIS_PI_BIN?.trim();
  if (override) return override;

  if (parentTerminalId) {
    const info = getHcTerminalInfo(parentTerminalId, deps);
    const argv = info?.foreground?.argv ?? [];
    for (const arg of argv) {
      if (/(?:^|[\\/])piagy(?:\.cmd|\.exe)?$/i.test(arg.trim())) {
        return "piagy";
      }
    }
  }
  return "pi";
}

export function openHerdrPane(
  opts: {
    folder: string;
    name: string;
    argv: string[];
    place?: "right" | "down" | "tab";
  },
  deps: HerdrDeps,
): HerdrOpenResult {
  const payload = JSON.stringify({
    place: opts.place ?? "right",
    folder: opts.folder,
    name: opts.name,
    argv: opts.argv,
  });
  const raw = deps.execFileSync("herdr-app", ["do", "terminal.open", payload]);
  const res = parseJsonOutput<Partial<HerdrOpenResult> & { error?: string }>(
    raw,
    "herdr-app do terminal.open",
  );
  if (res.error || !res.pane || !res.terminal) {
    throw new Error(
      res.error ??
        `herdr-app do terminal.open did not return pane/terminal IDs: ${raw.trim()}`,
    );
  }
  return { pane: res.pane, terminal: res.terminal };
}

export function focusHerdrPane(paneId: string, deps: HerdrDeps): void {
  deps.execFileSync("herdr-app", [
    "do",
    "pane.focus",
    JSON.stringify({ pane: paneId }),
  ]);
}

export function closeHerdrPane(paneId: string, deps: HerdrDeps): void {
  deps.execFileSync("herdr-app", [
    "do",
    "pane.close",
    JSON.stringify({ pane: paneId }),
  ]);
}

export function waitHcTerminalReady(
  terminalId: string,
  deps: HerdrDeps,
  timeoutSec = READY_WAIT_TIMEOUT_SEC,
): void {
  deps.execFileSync("hc", ["wait", terminalId, "--timeout", String(timeoutSec)], {
    timeout: (timeoutSec + 10) * 1000,
  });
}

export function sendHcTerminal(
  terminalId: string,
  text: string,
  deps: HerdrDeps,
): void {
  deps.execFileSync("hc", ["send", terminalId, text]);
}

// ── Task & Agent Helpers ───────────────────────────────────────────────

function readAgentDef(
  root: string,
  agentName: "trellis-plan-review" | "trellis-ask",
  parseAgentFM: PiHostHelpers["parseAgentFM"],
): {
  model?: string;
  thinking?: string;
  body: string;
} {
  const p = join(root, ".pi", "agents", `${agentName}.md`);
  if (!existsSync(p)) return { body: "" };
  const raw = readFileSync(p, "utf8");
  const fm = parseAgentFM(raw);
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  return { model: fm.model, thinking: fm.thinking, body };
}

export function resolveTaskRef(
  root: string,
  explicitTask: string | undefined,
  activeTaskRel: string | null,
): { taskId: string; taskRelPath: string; taskAbsDir: string } | null {
  const raw = explicitTask?.trim() || activeTaskRel?.trim();
  if (!raw) return null;

  let rel = toPosix(raw).replace(/\/+$/, "");
  if (!rel.startsWith(".trellis/tasks/")) {
    rel = `.trellis/tasks/${rel.replace(/^\/+/, "")}`;
  }
  const abs = ensureInsideRoot(root, rel);
  if (!existsSync(join(abs, "task.json"))) return null;
  const taskId = rel.slice(".trellis/tasks/".length).split("/").pop() ?? rel;
  return { taskId, taskRelPath: rel, taskAbsDir: abs };
}

function listOpenTasks(root: string): string[] {
  const tasksDir = join(root, ".trellis", "tasks");
  if (!existsSync(tasksDir)) return [];
  const results: string[] = [];
  for (const name of readdirSync(tasksDir)) {
    if (name === "archive") continue;
    const p = join(tasksDir, name, "task.json");
    if (existsSync(p)) results.push(name);
  }
  return results.sort().reverse();
}

function readTaskStatus(taskAbsDir: string): string | null {
  const data = safeReadJson<{ status?: unknown }>(join(taskAbsDir, "task.json"));
  return typeof data?.status === "string" ? data.status : null;
}

export function roundReportRelPath(taskRelPath: string, round: number): string {
  return toPosix(join(taskRelPath, "plan-review", `round-${round}.md`));
}

export function resolutionRelPath(taskRelPath: string, round: number): string {
  return toPosix(join(taskRelPath, "plan-review", `resolution-${round}.md`));
}

export function roundReportAbsPath(
  root: string,
  taskRelPath: string,
  round: number,
): string {
  return ensureInsideRoot(root, roundReportRelPath(taskRelPath, round));
}

function buildPiChildArgs(opts: {
  piBin: string;
  provider: string;
  model: string;
  thinking?: string;
  sessionId: string;
  forkFrom?: string;
  role: HerdrRole;
}): string[] {
  const args = [
    opts.piBin,
    "--provider",
    opts.provider,
    "--model",
    opts.model,
    "--session-id",
    opts.sessionId,
  ];
  if (opts.forkFrom) {
    args.push("--fork", opts.forkFrom);
  }
  args.push(
    "--no-mcp",
    "--tools",
    opts.role === "plan-review" ? REVIEW_TOOL_LIST : ASK_TOOL_LIST,
  );
  if (opts.thinking && VALID_THINKING.has(opts.thinking)) {
    args.push("--thinking", opts.thinking);
  }
  return args;
}

function buildReviewPrompt(opts: {
  taskRelPath: string;
  round: number;
  focusNote?: string;
}): string {
  const reportRel = roundReportRelPath(opts.taskRelPath, opts.round);
  const lines = [
    `请对任务 \`${opts.taskRelPath}\` 执行第 ${opts.round} 轮独立方案评审（只读模式）。`,
    "",
    "请依次阅读：",
    `1. \`${opts.taskRelPath}/prd.md\``,
    `2. \`${opts.taskRelPath}/design.md\`（若存在）`,
    `3. \`${opts.taskRelPath}/implement.md\`（若存在）`,
  ];
  if (opts.round > 1) {
    lines.push(
      `4. 上一轮评审与处理记录：\`${roundReportRelPath(opts.taskRelPath, opts.round - 1)}\` 与 \`${resolutionRelPath(opts.taskRelPath, opts.round - 1)}\`（本轮重点复核上轮阻断项与修订影响）`,
    );
  }
  if (opts.focusNote?.trim()) {
    lines.push("", `补充关注点：${opts.focusNote.trim()}`);
  }
  lines.push(
    "",
    "完成后请调用 `trellis_pane` 工具（`action: \"complete_review\"`）提交结构化评审意见，宿主会将其原子写入 `" +
      reportRel +
      "` 并自动通知主会话 A。",
    "不要修改任何业务代码或规划文档，不要启动任务；提交后本 pane 会保持打开供用户查看或后续复核。",
  );
  return lines.join("\n");
}

function resolveForkSource(
  ctx: HerdrPiContext,
  fallbackSessionId: string,
): { source: string } | { error: string } {
  const sm = ctx.sessionManager;
  if (typeof sm?.getSessionFile === "function") {
    const file = sm.getSessionFile()?.trim();
    if (!file) {
      return {
        error:
          "当前会话未持久化到磁盘（--no-session），无法 fork 上下文到独立问答 pane；请先在持久化会话中使用 /trellis-ask。",
      };
    }
    if (!existsSync(file)) {
      return {
        error:
          "当前会话尚未产生持久化对话记录，无法 fork 上下文；请先完成至少一轮对话后再使用 /trellis-ask。",
      };
    }
    return { source: file };
  }
  return { source: fallbackSessionId };
}

export function formatReviewReportMarkdown(opts: {
  taskId: string;
  round: number;
  model: string;
  summary: string;
  hasBlocking: boolean;
  issues?: ReviewIssueInput[];
  content?: string;
}): string {
  const header = [
    `# Plan Review — Round ${opts.round}`,
    "",
    `- **Task**: \`${opts.taskId}\``,
    `- **Reviewer Model**: \`${opts.model}\``,
    `- **Blocking Issues**: ${opts.hasBlocking ? "YES" : "NO"}`,
    `- **Submitted At**: ${new Date().toISOString()}`,
    "",
    "## Summary",
    "",
    opts.summary.trim() || "(no summary provided)",
    "",
  ];

  if (opts.issues && opts.issues.length > 0) {
    header.push("## Findings", "");
    for (const issue of opts.issues) {
      header.push(
        `### ${issue.id} [${issue.blocking ? "BLOCKING" : "NON-BLOCKING"}] ${issue.summary}`,
        "",
        `- **Evidence**: ${issue.evidence}`,
        `- **Recommendation**: ${issue.recommendation}`,
        "",
      );
    }
  } else if (opts.content?.trim()) {
    header.push("## Findings", "", opts.content.trim(), "");
  } else {
    header.push("## Findings", "", "No issues reported.", "");
  }

  return header.join("\n");
}

// ── Delivery Deduplication & Gates ─────────────────────────────────────

export function hasDeliveredRoundInSession(
  ctx: HerdrPiContext | undefined,
  taskId: string,
  round: number,
): boolean {
  const entries = ctx?.sessionManager?.getEntries?.();
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    if (
      obj.type === "custom" &&
      obj.customType === DELIVERY_ENTRY_TYPE &&
      obj.data &&
      typeof obj.data === "object"
    ) {
      const data = obj.data as Record<string, unknown>;
      if (data.taskId === taskId && data.round === round) return true;
    }
    if (
      obj.type === "custom_message" &&
      obj.customType === REVIEW_READY_MSG_TYPE &&
      obj.details &&
      typeof obj.details === "object"
    ) {
      const details = obj.details as Record<string, unknown>;
      if (details.taskId === taskId && details.round === round) return true;
    }
  }
  return false;
}

export function checkWakeupGates(opts: {
  root: string;
  state: HerdrTaskState;
  sessionId: string | null;
  activeTaskRel: string | null;
  ctx?: HerdrPiContext;
  deps: HerdrDeps;
  skipIdleChecks?: boolean;
}):
  | { ok: true; round: number; reportRel: string; reportAbs: string }
  | { ok: false; reason: string; defer: boolean; clearPending?: boolean } {
  const { root, state, sessionId, activeTaskRel, ctx, deps, skipIdleChecks } =
    opts;

  if (!sessionId || state.parentSessionId !== sessionId) {
    return { ok: false, reason: "session_mismatch", defer: false };
  }
  const round = state.pendingRound;
  if (typeof round !== "number" || round < 1) {
    return { ok: false, reason: "no_pending_round", defer: false };
  }

  const reportRel = roundReportRelPath(state.taskRelPath, round);
  const reportAbs = roundReportAbsPath(root, state.taskRelPath, round);
  if (!existsSync(reportAbs)) {
    return { ok: false, reason: "report_not_ready", defer: true };
  }
  const reportText = readFileSync(reportAbs, "utf8").trim();
  if (!reportText) {
    return { ok: false, reason: "report_empty", defer: true };
  }

  if (
    hasDeliveredRoundInSession(ctx, state.taskId, round) ||
    state.lastDeliveredRound === round
  ) {
    return {
      ok: false,
      reason: "already_delivered",
      defer: false,
      clearPending: true,
    };
  }

  if (activeTaskRel && toPosix(activeTaskRel) !== toPosix(state.taskRelPath)) {
    return { ok: false, reason: "active_task_switched", defer: true };
  }

  const taskAbsDir = ensureInsideRoot(root, state.taskRelPath);
  const taskStatus = readTaskStatus(taskAbsDir);
  if (taskStatus !== "planning") {
    return {
      ok: false,
      reason: `task_status_${taskStatus ?? "unknown"}`,
      defer: false,
    };
  }

  if (!skipIdleChecks) {
    if (ctx?.isIdle && ctx.isIdle() !== true) {
      return { ok: false, reason: "pi_not_idle", defer: true };
    }
    if (ctx?.hasPendingMessages && ctx.hasPendingMessages() === true) {
      return { ok: false, reason: "pi_pending_messages", defer: true };
    }
    const draft = ctx?.ui?.getEditorText?.() ?? "";
    if (draft.trim().length > 0) {
      return { ok: false, reason: "editor_has_draft", defer: true };
    }
    if (state.parentTerminalId) {
      const term = getHcTerminalInfo(state.parentTerminalId, deps);
      const hcState = term?.status?.state;
      if (!term || (hcState !== "idle" && hcState !== "done")) {
        return {
          ok: false,
          reason: `herdr_state_${hcState ?? "unknown"}`,
          defer: true,
        };
      }
    }
  }

  return { ok: true, round, reportRel, reportAbs };
}

function buildWakeupMessage(state: HerdrTaskState, round: number): string {
  const reportRel = roundReportRelPath(state.taskRelPath, round);
  const resRel = resolutionRelPath(state.taskRelPath, round);
  const paneInfo = state.reviewPane
    ? `${state.reviewPane.terminalId} / ${state.reviewPane.paneId} (${state.reviewPane.model})`
    : "unknown";
  return [
    `<trellis-plan-review-ready task="${state.taskId}" round="${round}">`,
    `独立方案评审第 ${round} 轮已完成，报告已原子落盘至：\`${reportRel}\``,
    `评审 pane 保持打开供查看或复核：${paneInfo}`,
    "",
    "请立即执行以下动作：",
    `1. 读取 \`${reportRel}\`，逐条核实每条评审意见（对照实际代码、spec 与业务约束，不盲从也不忽略）。`,
    `2. 在 \`${resRel}\` 记录每条问题 ID 的处理结论（采纳 / 部分采纳 / 不采纳）与依据，并修订对应规划文档。`,
    `3. 若存在已核实的阻断项且尚未达复核上限（当前第 ${round}/${state.maxRounds} 轮），修订后再次调用 \`trellis_pane\`（\`action: "review"\`）发给同一评审 pane 复核；若无阻断项或仅剩需人工裁定的业务争议，停在 \`planning\` 阶段向用户汇报并请用户做最终人工 review（勿自动执行 \`task.py start\`，勿关闭 B pane）。`,
    "</trellis-plan-review-ready>",
  ].join("\n");
}

// ── Main Registration ──────────────────────────────────────────────────

export function registerHerdrPane(
  pi: HerdrPiApi,
  host: PiHostHelpers,
  deps: HerdrDeps = defaultHerdrDeps(),
): {
  getManagedRole: (root: string, sessionId: string | null) => ManagedChildMatch | null;
  checkPendingDeliveries: (ctx?: HerdrPiContext) => void;
  stopWatcher: () => void;
} {
  let latestCtx: HerdrPiContext | undefined;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const warnedTasks = new Set<string>();

  const stopWatcher = (): void => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const deliverPendingForState = (
    root: string,
    state: HerdrTaskState,
    ctx: HerdrPiContext | undefined,
    skipIdleChecks = false,
  ): { delivered: boolean; reason?: string } => {
    const sid = host.currentSessionId(ctx);
    const key = host.getKey(undefined, ctx);
    const activeTaskRel = host.readActiveTaskRel(root, key);
    const gate = checkWakeupGates({
      root,
      state,
      sessionId: sid,
      activeTaskRel,
      ctx,
      deps,
      skipIdleChecks,
    });
    if (!gate.ok) {
      if (gate.clearPending) {
        state.pendingRound = undefined;
        saveTaskState(root, state);
      }
      if (
        gate.reason === "active_task_switched" &&
        !warnedTasks.has(`${state.taskId}:${state.pendingRound}`)
      ) {
        warnedTasks.add(`${state.taskId}:${state.pendingRound}`);
        ctx?.ui?.notify?.(
          `任务 ${state.taskId} 第 ${state.pendingRound} 轮方案评审已完成，但当前已切换任务；切回后可执行 /trellis-pane resume 接收。`,
          "info",
        );
      }
      return { delivered: false, reason: gate.reason };
    }

    pi.appendEntry?.(DELIVERY_ENTRY_TYPE, {
      taskId: state.taskId,
      round: gate.round,
      reportRelPath: gate.reportRel,
      deliveredAt: new Date(deps.now()).toISOString(),
    });
    state.pendingRound = undefined;
    state.lastDeliveredRound = gate.round;
    saveTaskState(root, state);

    pi.sendMessage?.(
      {
        customType: REVIEW_READY_MSG_TYPE,
        content: buildWakeupMessage(state, gate.round),
        display: true,
        details: {
          taskId: state.taskId,
          round: gate.round,
          reportRelPath: gate.reportRel,
          reviewPaneId: state.reviewPane?.paneId,
          reviewTerminalId: state.reviewPane?.terminalId,
        },
      },
      { triggerTurn: true },
    );
    return { delivered: true };
  };

  const checkPendingDeliveries = (ctx?: HerdrPiContext): void => {
    const activeCtx = ctx ?? latestCtx;
    if (!activeCtx) return;
    const root = host.resolveRoot(activeCtx);
    const sid = host.currentSessionId(activeCtx);
    if (!sid) return;
    if (findManagedChild(root, sid)) {
      stopWatcher();
      return;
    }

    const states = listAllTaskStates(root).filter(
      (s) => s.parentSessionId === sid && typeof s.pendingRound === "number",
    );
    if (states.length === 0) {
      stopWatcher();
      return;
    }

    for (const state of states) {
      const res = deliverPendingForState(root, state, activeCtx, false);
      if (res.delivered) break;
    }

    const remaining = listAllTaskStates(root).filter(
      (s) => s.parentSessionId === sid && typeof s.pendingRound === "number",
    );
    if (remaining.length === 0) stopWatcher();
  };

  const ensureWatcherRunning = (): void => {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      try {
        checkPendingDeliveries(latestCtx);
      } catch {
        // keep timer resilient
      }
    }, deps.pollIntervalMs);
    pollTimer.unref?.();
  };

  // ── Core Actions ───────────────────────────────────────────────────

  const launchPlanReview = async (
    input: {
      task?: string;
      model?: string;
      thinking?: string;
      focusNote?: string;
      fromUserCommand?: boolean;
    },
    ctx: HerdrPiContext,
  ): Promise<string> => {
    if (!isHerdrEnv(deps.env)) {
      throw new Error(
        "当前会话不在 Herdr Desktop 环境（缺少 HC_TERMINAL_ID / HC_TERMINAL_SOCKET），无法创建独立评审 pane。",
      );
    }

    const root = host.resolveRoot(ctx);
    const mySessionId = host.currentSessionId(ctx);
    if (!mySessionId) {
      throw new Error("无法识别当前 Pi 会话 ID，已取消派发。");
    }
    if (findManagedChild(root, mySessionId)) {
      throw new Error("受管理子会话不允许再次发起方案评审。");
    }

    const key = host.getKey(undefined, ctx);
    let taskRef = resolveTaskRef(
      root,
      input.task,
      host.readActiveTaskRel(root, key),
    );
    if (!taskRef && input.fromUserCommand && ctx.ui?.select) {
      const candidates = listOpenTasks(root);
      if (candidates.length > 0) {
        const picked = await ctx.ui.select("选择要评审的 Trellis 任务", candidates);
        if (!picked) return "已取消发起方案评审。";
        taskRef = resolveTaskRef(root, picked, null);
      }
    }
    if (!taskRef) {
      throw new Error(
        "未找到目标 Trellis 任务。请先创建/绑定任务或在参数中显式指定 task。",
      );
    }

    const taskStatus = readTaskStatus(taskRef.taskAbsDir);
    if (taskStatus && taskStatus !== "planning") {
      throw new Error(
        `任务 ${taskRef.taskId} 当前状态为 "${taskStatus}"，仅允许对 planning 阶段任务发起方案评审。`,
      );
    }

    const agentDef = readAgentDef(
      root,
      "trellis-plan-review",
      host.parseAgentFM,
    );
    const modelSpecRaw = input.model?.trim() || agentDef.model?.trim();
    if (!modelSpecRaw) {
      throw new Error(
        "未指定评审模型 B。请在命令中传入 <provider/model>（例如 /trellis-plan-review magpie/zhipu/glm-5.4），或在 .pi/agents/trellis-plan-review.md 中配置 model。",
      );
    }
    const parsedModel = splitProviderModel(
      modelSpecRaw,
      input.thinking ?? agentDef.thinking,
    );
    if (!parsedModel) {
      throw new Error(
        `模型格式无效："${modelSpecRaw}"。必须包含完整的 provider/model（例如 magpie/zhipu/glm-5.4）。`,
      );
    }
    const canonicalModel = `${parsedModel.provider}/${parsedModel.model}`;

    const parentTerminalId = deps.env.HC_TERMINAL_ID!.trim();
    const appStatus = getHerdrAppStatus(deps);
    const parentPaneId = appStatus.focused_pane ?? "";

    const existing = loadTaskState(root, taskRef.taskId);
    if (
      existing &&
      typeof existing.pendingRound === "number" &&
      !existsSync(
        roundReportAbsPath(root, taskRef.taskRelPath, existing.pendingRound),
      )
    ) {
      const liveInfo = existing.reviewPane
        ? getHcTerminalInfo(existing.reviewPane.terminalId, deps)
        : null;
      if (liveInfo && liveInfo.state === "live") {
        ensureWatcherRunning();
        return `任务 ${taskRef.taskId} 第 ${existing.pendingRound} 轮评审仍在进行中（pane: ${existing.reviewPane?.paneId}, terminal: ${existing.reviewPane?.terminalId}），未重复创建。`;
      }
    }

    const nextRound = (existing?.currentRound ?? 0) + 1;
    const maxRounds = existing?.maxRounds ?? DEFAULT_MAX_ROUNDS;
    if (!input.fromUserCommand && nextRound > maxRounds) {
      return `任务 ${taskRef.taskId} 已达到自动复核轮次上限（${maxRounds} 轮）。请停在 planning 阶段，将剩余争议交由用户做最终人工 review（用户仍可手动执行 /trellis-plan-review 补审）。`;
    }

    let reviewPane = existing?.reviewPane;
    let reused = false;
    if (reviewPane && reviewPane.model === canonicalModel) {
      const info = getHcTerminalInfo(reviewPane.terminalId, deps);
      if (info && info.state === "live") {
        reused = true;
      } else {
        reviewPane = undefined;
      }
    } else {
      reviewPane = undefined;
    }

    const state: HerdrTaskState = existing ?? {
      version: 1,
      projectRoot: canonicalExisting(root),
      taskId: taskRef.taskId,
      taskRelPath: taskRef.taskRelPath,
      parentSessionId: mySessionId,
      parentTerminalId,
      parentPaneId,
      askPanes: [],
      currentRound: 0,
      maxRounds,
      updatedAt: new Date(deps.now()).toISOString(),
    };
    state.parentSessionId = mySessionId;
    state.parentTerminalId = parentTerminalId;
    if (parentPaneId) state.parentPaneId = parentPaneId;

    if (!reviewPane) {
      const piBin = resolvePiLauncher(parentTerminalId, deps);
      const childSessionId = deps.randomId("trellis-review");
      const argv = buildPiChildArgs({
        piBin,
        provider: parsedModel.provider,
        model: parsedModel.model,
        thinking: parsedModel.thinking,
        sessionId: childSessionId,
        role: "plan-review",
      });

      const opened = openHerdrPane(
        {
          folder: canonicalExisting(root),
          name: `review-${sanitizeTaskId(taskRef.taskId).slice(0, 20)}`,
          argv,
          place: "right",
        },
        deps,
      );

      reviewPane = {
        paneId: opened.pane,
        terminalId: opened.terminal,
        sessionId: childSessionId,
        role: "plan-review",
        model: canonicalModel,
        thinking: parsedModel.thinking,
        createdAt: new Date(deps.now()).toISOString(),
      };
      state.reviewPane = reviewPane;
      // Persist immediately so child session_start can recognize its role.
      saveTaskState(root, state);

      waitHcTerminalReady(opened.terminal, deps);
      if (parentPaneId) {
        try {
          focusHerdrPane(parentPaneId, deps);
        } catch {
          // best-effort focus restore
        }
      }
    }

    state.currentRound = nextRound;
    state.pendingRound = nextRound;
    saveTaskState(root, state);

    const prompt = buildReviewPrompt({
      taskRelPath: taskRef.taskRelPath,
      round: nextRound,
      focusNote: input.focusNote,
    });
    sendHcTerminal(reviewPane.terminalId, prompt, deps);
    ensureWatcherRunning();

    return [
      `已派发任务 \`${taskRef.taskId}\` 第 ${nextRound} 轮方案评审（${reused ? "复用" : "新建"} pane）。`,
      `- 评审模型：\`${canonicalModel}\``,
      `- Pane / Terminal：\`${reviewPane.paneId}\` / \`${reviewPane.terminalId}\``,
      `- 预期报告路径：\`${roundReportRelPath(taskRef.taskRelPath, nextRound)}\``,
      "当前轮次请直接结束等待，不要阻塞轮询；B 提交报告后将自动唤醒本会话（且 B pane 保持打开不会自动关闭）。",
    ].join("\n");
  };

  const launchIsolatedAsk = async (
    rawArgs: string,
    ctx: HerdrPiContext,
  ): Promise<void> => {
    if (!isHerdrEnv(deps.env)) {
      ctx.ui?.notify?.(
        "当前不在 Herdr Desktop 环境中（缺少 HC_TERMINAL_ID / HC_TERMINAL_SOCKET），无法打开独立问答 pane；不会降级到当前主会话回答。",
        "error",
      );
      return;
    }

    const root = host.resolveRoot(ctx);
    const mySessionId = host.currentSessionId(ctx);
    if (!mySessionId) {
      ctx.ui?.notify?.("无法识别当前 Pi 会话 ID，已取消打开问答 pane。", "error");
      return;
    }
    if (findManagedChild(root, mySessionId)) {
      ctx.ui?.notify?.("受管理子会话不支持再套娃打开问答 pane。", "warning");
      return;
    }

    const question = rawArgs.trim();

    const forkResolved = resolveForkSource(ctx, mySessionId);
    if ("error" in forkResolved) {
      ctx.ui?.notify?.(forkResolved.error, "error");
      return;
    }

    const agentDef = readAgentDef(root, "trellis-ask", host.parseAgentFM);
    const modelSpecRaw =
      agentDef.model?.trim() || formatContextModel(ctx) || "";
    const parsedModel = splitProviderModel(modelSpecRaw, agentDef.thinking);
    if (!parsedModel) {
      ctx.ui?.notify?.(
        "无法确定问答模型（请在 .pi/agents/trellis-ask.md 配置 model 或确保当前会话已选定模型）。",
        "error",
      );
      return;
    }
    const canonicalModel = `${parsedModel.provider}/${parsedModel.model}`;

    const key = host.getKey(undefined, ctx);
    const activeTaskRel = host.readActiveTaskRel(root, key);
    const taskRef = resolveTaskRef(root, undefined, activeTaskRel);
    const stateTaskId = taskRef?.taskId ?? "_standalone_ask";
    const stateTaskRel = taskRef?.taskRelPath ?? ".trellis/tasks/_standalone_ask";

    const parentTerminalId = deps.env.HC_TERMINAL_ID!.trim();
    const appStatus = getHerdrAppStatus(deps);
    const parentPaneId = appStatus.focused_pane ?? "";
    const piBin = resolvePiLauncher(parentTerminalId, deps);
    const childSessionId = deps.randomId("trellis-ask");

    const argv = buildPiChildArgs({
      piBin,
      provider: parsedModel.provider,
      model: parsedModel.model,
      thinking: parsedModel.thinking,
      sessionId: childSessionId,
      forkFrom: forkResolved.source,
      role: "ask",
    });

    let opened: HerdrOpenResult;
    try {
      opened = openHerdrPane(
        {
          folder: canonicalExisting(root),
          name: `ask-${childSessionId.slice(-6)}`,
          argv,
          place: "right",
        },
        deps,
      );
    } catch (err) {
      ctx.ui?.notify?.(
        `打开独立问答 pane 失败：${err instanceof Error ? err.message : String(err)}（已保持主会话隔离，未转交主模型）。`,
        "error",
      );
      return;
    }

    const existing = loadTaskState(root, stateTaskId);
    const state: HerdrTaskState = existing ?? {
      version: 1,
      projectRoot: canonicalExisting(root),
      taskId: stateTaskId,
      taskRelPath: stateTaskRel,
      parentSessionId: mySessionId,
      parentTerminalId,
      parentPaneId,
      askPanes: [],
      currentRound: 0,
      maxRounds: DEFAULT_MAX_ROUNDS,
      updatedAt: new Date(deps.now()).toISOString(),
    };
    state.askPanes.push({
      paneId: opened.pane,
      terminalId: opened.terminal,
      sessionId: childSessionId,
      role: "ask",
      model: canonicalModel,
      thinking: parsedModel.thinking,
      createdAt: new Date(deps.now()).toISOString(),
      forkedFrom: forkResolved.source,
      question: question ? question.slice(0, 120) : undefined,
    });
    saveTaskState(root, state);

    try {
      waitHcTerminalReady(opened.terminal, deps);
      if (question) {
        sendHcTerminal(opened.terminal, question, deps);
      }
      focusHerdrPane(opened.pane, deps);
    } catch (err) {
      ctx.ui?.notify?.(
        `问答 pane (${opened.terminal}) 已创建，但投递首问失败：${err instanceof Error ? err.message : String(err)}。请直接切到该 pane 查看。`,
        "warning",
      );
      return;
    }

    ctx.ui?.notify?.(
      question
        ? `已在右侧 fork 问答 pane (${opened.terminal} / ${canonicalModel}) 发出问题（继承当前上下文，不污染主会话）。`
        : `已在右侧打开 fork 问答 pane (${opened.terminal} / ${canonicalModel})，已继承当前上下文，可直接提问且不污染主会话。`,
      "info",
    );
  };

  const completeReview = (
    input: TrellisPaneInput,
    ctx: HerdrPiContext,
  ): string => {
    const root = host.resolveRoot(ctx);
    const sid = host.currentSessionId(ctx);
    const matched = findManagedChild(root, sid);
    if (!matched || matched.role !== "plan-review") {
      throw new Error(
        "权限拒绝：仅受管理的方案评审会话（B）可调用 complete_review。",
      );
    }

    const { state, pane } = matched;
    const round = state.pendingRound ?? state.currentRound;
    if (!round || round < 1) {
      throw new Error("未找到当前待提交的评审轮次。");
    }

    const hasBlocking = Boolean(
      input.hasBlocking ?? input.issues?.some((item) => item.blocking) ?? false,
    );
    const summary =
      input.summary?.trim() ||
      (hasBlocking
        ? "存在阻断实施的问题，请主会话逐条核实并修订规划。"
        : "未发现阻断问题，规划可提交用户做最终人工 review。");

    const markdown = formatReviewReportMarkdown({
      taskId: state.taskId,
      round,
      model: formatContextModel(ctx) ?? pane.model,
      summary,
      hasBlocking,
      issues: input.issues,
      content: input.content,
    });

    const reportRel = roundReportRelPath(state.taskRelPath, round);
    const reportAbs = roundReportAbsPath(root, state.taskRelPath, round);
    writeFileAtomic(reportAbs, markdown);

    return [
      `已原子写入第 ${round} 轮方案评审报告：\`${reportRel}\``,
      `主会话 A 检测到报告后将自动唤醒核实；本评审 pane 会保持打开（不会自动关闭），便于用户查看推理过程或后续复核。`,
    ].join("\n");
  };

  const formatStatus = (root: string, taskFilter?: string): string => {
    const states = listAllTaskStates(root).filter((s) =>
      taskFilter ? s.taskId === taskFilter : true,
    );
    if (states.length === 0) {
      return "当前没有受管理的工作 pane 记录。";
    }
    const lines: string[] = [];
    for (const s of states) {
      lines.push(
        `### 任务 \`${s.taskId}\` (round=${s.currentRound}, pending=${s.pendingRound ?? "none"}, lastDelivered=${s.lastDeliveredRound ?? "none"})`,
      );
      if (s.reviewPane) {
        const info = getHcTerminalInfo(s.reviewPane.terminalId, deps);
        const liveStatus = info
          ? `${info.state}/${info.status?.state ?? "none"}`
          : "unreachable/closed";
        lines.push(
          `- [review] pane=\`${s.reviewPane.paneId}\` terminal=\`${s.reviewPane.terminalId}\` model=\`${s.reviewPane.model}\` status=${liveStatus}`,
        );
      }
      for (const a of s.askPanes) {
        const info = getHcTerminalInfo(a.terminalId, deps);
        const liveStatus = info
          ? `${info.state}/${info.status?.state ?? "none"}`
          : "unreachable/closed";
        lines.push(
          `- [ask] pane=\`${a.paneId}\` terminal=\`${a.terminalId}\` model=\`${a.model}\` status=${liveStatus}`,
        );
      }
    }
    return lines.join("\n");
  };

  const closeOwnedPane = (
    root: string,
    target: string | undefined,
    ctx: HerdrPiContext,
  ): string => {
    const mySid = host.currentSessionId(ctx);
    if (findManagedChild(root, mySid)) {
      throw new Error("受管理子会话不允许关闭 pane。");
    }
    const myTerminalId = deps.env.HC_TERMINAL_ID?.trim();
    const trimmed = target?.trim();
    if (!trimmed) {
      throw new Error(
        "请指定要关闭的 pane ID 或 terminal ID（先用 /trellis-pane status 查看）。",
      );
    }
    if (myTerminalId && trimmed === myTerminalId) {
      throw new Error("禁止关闭当前主会话 A 所在的 pane。");
    }

    for (const state of listAllTaskStates(root)) {
      if (state.parentPaneId && trimmed === state.parentPaneId) {
        throw new Error("禁止关闭主会话 A 所在的 pane。");
      }
      if (
        state.reviewPane &&
        (state.reviewPane.paneId === trimmed ||
          state.reviewPane.terminalId === trimmed)
      ) {
        const p = state.reviewPane;
        const info = getHcTerminalInfo(p.terminalId, deps);
        if (info && info.state === "live") {
          closeHerdrPane(p.paneId, deps);
        }
        state.reviewPane = undefined;
        saveTaskState(root, state);
        return `已关闭评审 pane \`${p.paneId}\` (\`${p.terminalId}\`)。`;
      }
      const idx = state.askPanes.findIndex(
        (p) => p.paneId === trimmed || p.terminalId === trimmed,
      );
      if (idx >= 0) {
        const p = state.askPanes[idx];
        const info = getHcTerminalInfo(p.terminalId, deps);
        if (info && info.state === "live") {
          closeHerdrPane(p.paneId, deps);
        }
        state.askPanes.splice(idx, 1);
        saveTaskState(root, state);
        return `已关闭问答 pane \`${p.paneId}\` (\`${p.terminalId}\`)。`;
      }
    }
    throw new Error(`未在受管理归属记录中找到 "${trimmed}"，已拒绝关闭非本流程 pane。`);
  };

  const cleanupTaskPanes = (
    root: string,
    taskIdArg: string | undefined,
    ctx: HerdrPiContext,
  ): string => {
    const mySid = host.currentSessionId(ctx);
    if (findManagedChild(root, mySid)) {
      throw new Error("受管理子会话不允许执行 cleanup。");
    }
    const key = host.getKey(undefined, ctx);
    const activeRef = resolveTaskRef(
      root,
      taskIdArg,
      host.readActiveTaskRel(root, key),
    );
    const targetTaskId = taskIdArg?.trim() || activeRef?.taskId;
    const states = listAllTaskStates(root).filter((s) =>
      targetTaskId ? s.taskId === targetTaskId : true,
    );
    if (states.length === 0) {
      return "没有需要清理的工作 pane。";
    }

    const closed: string[] = [];
    const kept: string[] = [];

    const tryClose = (
      pane: HerdrPaneRecord,
      parentPaneId: string,
      parentTerminalId: string,
    ): boolean => {
      if (
        pane.paneId === parentPaneId ||
        pane.terminalId === parentTerminalId
      ) {
        kept.push(`${pane.paneId} (protected_parent)`);
        return false;
      }
      const info = getHcTerminalInfo(pane.terminalId, deps);
      if (!info || info.state !== "live") {
        closed.push(`${pane.paneId} (already_closed)`);
        return true;
      }
      const st = info.status?.state;
      if (st === "working" || st === "blocked") {
        kept.push(`${pane.paneId}/${pane.terminalId} (${st})`);
        return false;
      }
      if (st !== "idle" && st !== "done") {
        kept.push(`${pane.paneId}/${pane.terminalId} (unknown_status)`);
        return false;
      }
      closeHerdrPane(pane.paneId, deps);
      closed.push(`${pane.paneId}/${pane.terminalId}`);
      return true;
    };

    for (const state of states) {
      if (
        state.reviewPane &&
        tryClose(state.reviewPane, state.parentPaneId, state.parentTerminalId)
      ) {
        state.reviewPane = undefined;
      }
      state.askPanes = state.askPanes.filter(
        (p) => !tryClose(p, state.parentPaneId, state.parentTerminalId),
      );

      if (!state.reviewPane && state.askPanes.length === 0) {
        removeTaskState(root, state.taskId);
      } else {
        saveTaskState(root, state);
      }
    }

    const lines = [
      `清理完成：已关闭 ${closed.length} 个，保留 ${kept.length} 个。`,
    ];
    if (closed.length > 0) lines.push(`- 已关闭：${closed.join(", ")}`);
    if (kept.length > 0)
      lines.push(`- 保留（忙碌/等待输入/状态不明）：${kept.join(", ")}`);
    return lines.join("\n");
  };

  const resumeDelivery = (
    root: string,
    taskIdArg: string | undefined,
    ctx: HerdrPiContext,
  ): string => {
    const sid = host.currentSessionId(ctx);
    const states = listAllTaskStates(root).filter((s) =>
      taskIdArg?.trim()
        ? s.taskId === taskIdArg.trim()
        : s.parentSessionId === sid,
    );
    if (states.length === 0) {
      return "没有可恢复的待处理方案评审记录。";
    }
    for (const state of states) {
      if (typeof state.pendingRound !== "number") continue;
      const res = deliverPendingForState(root, state, ctx, true);
      if (res.delivered) {
        return `已恢复并唤醒处理任务 \`${state.taskId}\` 第 ${state.lastDeliveredRound} 轮评审报告。`;
      }
      return `任务 \`${state.taskId}\` 第 ${state.pendingRound} 轮暂无法恢复（原因：${res.reason}）。`;
    }
    return "当前没有处于待唤醒状态的评审轮次。";
  };

  // ── Register Tool: trellis_pane ────────────────────────────────────

  pi.registerTool?.({
    name: "trellis_pane",
    label: "Trellis Herdr Pane",
    description:
      "Manage dedicated panes for cross-model plan review (A dispatches review; B submits complete_review; B pane stays open after review). Actions: review, complete_review, status, resume, close, cleanup.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "review",
            "complete_review",
            "status",
            "resume",
            "close",
            "cleanup",
          ],
          description:
            "Operation to perform. Main session A uses review/status/resume/close/cleanup; review pane B uses complete_review only.",
        },
        task: {
          type: "string",
          description: "Optional target task id or .trellis/tasks/<name> path.",
        },
        model: {
          type: "string",
          description:
            "Reviewer provider/model spec (e.g. magpie/zhipu/glm-5.4). Defaults to .pi/agents/trellis-plan-review.md frontmatter.",
        },
        thinking: {
          type: "string",
          enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        },
        focusNote: {
          type: "string",
          description: "Optional extra focus points for this review round.",
        },
        target: {
          type: "string",
          description: "Pane ID or terminal ID to close (for action=close).",
        },
        summary: {
          type: "string",
          description: "Short overall verdict (for action=complete_review).",
        },
        hasBlocking: {
          type: "boolean",
          description:
            "True if blocking defects must be resolved before implementation (for action=complete_review).",
        },
        issues: {
          type: "array",
          description: "Structured review findings (for action=complete_review).",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              blocking: { type: "boolean" },
              summary: { type: "string" },
              evidence: { type: "string" },
              recommendation: { type: "string" },
            },
            required: ["id", "blocking", "summary", "evidence", "recommendation"],
          },
        },
        content: {
          type: "string",
          description:
            "Optional free-form Markdown findings body (for action=complete_review when issues array is omitted).",
        },
      },
      required: ["action"],
    },
    async execute(
      _id: string,
      input: TrellisPaneInput,
      _signal?: AbortSignal,
      _onUpdate?: (result: unknown) => void,
      ctx?: HerdrPiContext,
    ) {
      const activeCtx = ctx ?? latestCtx ?? {};
      const root = host.resolveRoot(activeCtx);
      try {
        let text: string;
        switch (input.action) {
          case "review":
            text = await launchPlanReview(
              {
                task: input.task,
                model: input.model,
                thinking: input.thinking,
                focusNote: input.focusNote,
              },
              activeCtx,
            );
            break;
          case "complete_review":
            text = completeReview(input, activeCtx);
            break;
          case "status":
            text = formatStatus(root, input.task);
            break;
          case "resume":
            text = resumeDelivery(root, input.task, activeCtx);
            break;
          case "close":
            text = closeOwnedPane(root, input.target, activeCtx);
            break;
          case "cleanup":
            text = cleanupTaskPanes(root, input.task, activeCtx);
            break;
          default:
            throw new Error(`Unknown action: ${String(input.action)}`);
        }
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `trellis_pane(${input.action}) 失败：${
                err instanceof Error ? err.message : String(err)
              }`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  // ── Register Commands (Intercepted Before Model Loop) ──────────────

  pi.registerCommand?.("trellis-plan-review", {
    description:
      "在独立 pane 发起跨模型方案评审：/trellis-plan-review [provider/model] [focus note]",
    async handler(args, ctx) {
      latestCtx = ctx;
      const trimmed = args.trim();
      const [first, ...rest] = trimmed ? trimmed.split(/\s+/) : [];
      const hasModel = first && first.includes("/");
      try {
        const msg = await launchPlanReview(
          {
            model: hasModel ? first : undefined,
            focusNote: hasModel ? rest.join(" ") : trimmed || undefined,
            fromUserCommand: true,
          },
          ctx,
        );
        ctx.ui?.notify?.(msg, "info");
      } catch (err) {
        ctx.ui?.notify?.(
          err instanceof Error ? err.message : String(err),
          "error",
        );
      }
    },
  });

  pi.registerCommand?.("trellis-ask", {
    description:
      "在右侧新开 fork 只读问答 pane（继承当前会话上下文，不污染主会话）：/trellis-ask [问题]",
    async handler(args, ctx) {
      latestCtx = ctx;
      await launchIsolatedAsk(args, ctx);
    },
  });

  pi.registerCommand?.("trellis-pane", {
    description:
      "管理本流程创建的 Herdr pane：/trellis-pane status | resume [task] | close <pane|terminal> | cleanup [task]",
    handler(args, ctx) {
      latestCtx = ctx;
      const root = host.resolveRoot(ctx);
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? "status";
      const arg = parts[1];
      try {
        let out: string;
        if (sub === "status") {
          out = formatStatus(root, arg);
        } else if (sub === "resume") {
          out = resumeDelivery(root, arg, ctx);
        } else if (sub === "close") {
          out = closeOwnedPane(root, arg, ctx);
        } else if (sub === "cleanup") {
          out = cleanupTaskPanes(root, arg, ctx);
        } else {
          out =
            "用法：/trellis-pane status | resume [task] | close <pane|terminal> | cleanup [task]";
        }
        ctx.ui?.notify?.(out, "info");
      } catch (err) {
        ctx.ui?.notify?.(
          err instanceof Error ? err.message : String(err),
          "error",
        );
      }
    },
  });

  // ── Lifecycle Hooks ────────────────────────────────────────────────

  pi.on?.("session_start", (_event, ctx) => {
    latestCtx = ctx;
    if (!ctx) return;
    const root = host.resolveRoot(ctx);
    const sid = host.currentSessionId(ctx);
    const child = findManagedChild(root, sid);
    if (child) {
      const actualModel = formatContextModel(ctx);
      if (actualModel && actualModel !== child.pane.model) {
        ctx.ui?.notify?.(
          `模型不符警告：预期 ${child.pane.model}，实际 ${actualModel}。请检查配置，不要静默使用错误模型。`,
          "warning",
        );
      }
      return;
    }
    const hasPending = listAllTaskStates(root).some(
      (s) => s.parentSessionId === sid && typeof s.pendingRound === "number",
    );
    if (hasPending) {
      ensureWatcherRunning();
      checkPendingDeliveries(ctx);
    }
  });

  pi.on?.("agent_settled", (_event, ctx) => {
    latestCtx = ctx ?? latestCtx;
    checkPendingDeliveries(latestCtx);
  });

  pi.on?.("session_shutdown", () => {
    stopWatcher();
  });

  pi.on?.("tool_call", (event, ctx) => {
    const activeCtx = ctx ?? latestCtx;
    if (!activeCtx) return undefined;
    const root = host.resolveRoot(activeCtx);
    const sid = host.currentSessionId(activeCtx);
    const child = findManagedChild(root, sid);
    if (!child) return undefined;

    const ev = event as {
      toolName?: string;
      input?: Record<string, unknown>;
    };
    const toolName = ev.toolName ?? "";
    const allowed =
      child.role === "plan-review" ? REVIEW_ALLOWED_TOOLS : ASK_ALLOWED_TOOLS;
    if (!allowed.has(toolName)) {
      return {
        block: true,
        reason: `只读隔离限制：受管理 ${child.role} 会话禁止调用工具 "${toolName}"。`,
      };
    }
    if (toolName === "trellis_pane") {
      const action = ev.input?.action;
      if (child.role !== "plan-review" || action !== "complete_review") {
        return {
          block: true,
          reason: `权限限制：${child.role} 会话仅允许调用 trellis_pane(action="complete_review")。`,
        };
      }
    }
    return undefined;
  });

  pi.on?.("before_agent_start", (event, ctx) => {
    const activeCtx = ctx ?? latestCtx;
    if (!activeCtx) return undefined;
    const root = host.resolveRoot(activeCtx);
    const sid = host.currentSessionId(activeCtx);
    const child = findManagedChild(root, sid);
    if (!child) return undefined;

    const cur = (event as { systemPrompt?: string }).systemPrompt ?? "";
    const agentName =
      child.role === "plan-review" ? "trellis-plan-review" : "trellis-ask";
    const def = readAgentDef(root, agentName, host.parseAgentFM);
    const actualModel = formatContextModel(activeCtx);
    const mismatchNote =
      actualModel && actualModel !== child.pane.model
        ? `\n\n[MODEL MISMATCH WARNING] Expected model "${child.pane.model}" but running "${actualModel}". Report this mismatch explicitly.`
        : "";
    const boundary = [
      `<trellis-herdr-child role="${child.role}" task="${child.state.taskRelPath}">`,
      def.body ||
        (child.role === "plan-review"
          ? "You are the read-only Plan Review Agent (B). Submit findings via trellis_pane complete_review."
          : "You are a forked read-only Q&A branch inheriting the main session's context. Answer the user's questions without editing files or notifying the main session."),
      mismatchNote,
      "</trellis-herdr-child>",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      systemPrompt: [cur, boundary].filter(Boolean).join("\n\n"),
    };
  });

  return {
    getManagedRole: (root, sessionId) => findManagedChild(root, sessionId),
    checkPendingDeliveries,
    stopWatcher,
  };
}
