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
const ROLE = "Independent read-only Q&A fork. Use the inherited conversation to answer the user's questions. Do not execute the parent's task, modify files, run commands, create tasks or panes, or send results to the parent conversation. Only read and search when needed.";

function stop(message) {
  return {
    terminationBehavior: "terminate",
    injectSteps: [{ errorMessage: { userMessage: message } }],
  };
}

function run(deps, command, args, timeout = 15000) {
  return deps.execFileSync(command, args, {
    encoding: "utf8", windowsHide: true, timeout,
  }).toString();
}

function json(deps, command, args, timeout) {
  const result = JSON.parse(run(deps, command, args, timeout));
  if (result.error) throw new Error(String(result.error));
  return result;
}

function recordPath(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[\w-]{1,128}$/.test(sessionId)) {
    throw new Error("Antigravity 未提供有效的原生会话 ID。");
  }
  return path.join(root, ".trellis", ".runtime", "herdr", "antigravity", `${sessionId}.json`);
}

function saveRecord(root, record) {
  const file = recordPath(root, record.sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function managedRecord(root, sessionId) {
  const file = recordPath(root, sessionId);
  if (!fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  if (record.version !== 1 || record.role !== "ask" || record.projectRoot !== root ||
      record.sessionId !== sessionId || typeof record.model !== "string") {
    throw new Error("独立问答身份记录无效，请停止并检查 pane 归属。");
  }
  return record;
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

function acpClient(deps) {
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
  const client = acpClient(deps);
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

async function handleHook(input, overrides = {}) {
  const deps = { root: path.resolve(__dirname, "../.."), env: process.env, execFileSync, spawn, ...overrides };
  deps.root = fs.realpathSync(deps.root);
  const event = input.hookEventName;
  const text = typeof input.lastUserInput === "string" ? input.lastUserInput.trim() : "";
  const asking = /^\/trellis-ask(?:\s|$)/.test(text);
  try {
    const child = input.conversationId ? managedRecord(deps.root, input.conversationId) : null;
    if (child) {
      if (event === "PreToolUse") {
        return READ_TOOLS.has(input.toolCall?.name)
          ? { decision: "allow" }
          : { decision: "deny", reason: "独立问答 pane 仅允许读取和搜索，不能写入、运行命令或派发任务。" };
      }
      if (event === "SessionStart" || event === "PreInvocation") {
        if (input.modelName !== child.model) return stop(`问答模型不符：预期 ${child.model}，实际 ${input.modelName ?? "unknown"}。`);
        if (asking) return stop("独立问答 pane 不能再次派发问答，请在此直接提问。");
        return { injectSteps: [{ systemMessage: { systemMessage: ROLE } }] };
      }
      return {};
    }
    if (event === "PreToolUse") return { decision: "allow" };
    if (event !== "PreInvocation" || !asking) return {};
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
    return stop(`Trellis 问答未启动：${error.message}`);
  }
}

module.exports = { handleHook, forkNative };

if (require.main === module) {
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
