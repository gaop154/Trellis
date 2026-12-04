import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { collectAntigravityTemplates } from "../../src/configurators/antigravity.js";
import { configurePlatform, collectPlatformTemplates } from "../../src/configurators/index.js";
import { AI_TOOLS } from "../../src/types/ai-tools.js";

interface HookResult {
  decision?: string;
  reason?: string;
  terminationBehavior?: string;
  injectSteps?: { errorMessage?: { userMessage: string }; systemMessage?: { systemMessage: string } }[];
}
interface HookModule {
  handleHook(input: Record<string, unknown>, deps: Record<string, unknown>): Promise<HookResult>;
  runCli(argv: string[], deps: Record<string, unknown>): Promise<string>;
  evaluateAndDeliver(
    deps: Record<string, unknown>,
    taskId: string,
    round: number,
    opts?: Record<string, unknown>,
  ): { action: string; reason?: string; reportSig?: string; round?: number };
}
interface Request {
  id: number;
  method?: string;
  params?: { sessionId?: string; modelId?: string };
  result?: unknown;
}
const require = createRequire(import.meta.url);
const dirs: string[] = [];

function fixture(): { root: string; mod: HookModule } {
  const root = mkdtempSync(join(tmpdir(), "trellis-agy-"));
  dirs.push(root);
  const file = join(root, ".agents/hooks/trellis-herdr.cjs");
  mkdirSync(join(root, ".agents/hooks"), { recursive: true });
  writeFileSync(file, collectAntigravityTemplates().get(".agents/hooks/trellis-herdr.cjs") ?? "");
  return { root, mod: require(file) as HookModule };
}

function fakeNative(root: string, options: { focus?: string; switchDuringWait?: boolean; parentMissing?: boolean; splitError?: boolean; noFork?: boolean } = {}): {
  deps: Record<string, unknown>;
  requests: Request[];
  calls: { file: string; args: string[] }[];
  spawn: ReturnType<typeof vi.fn>;
} {
  const requests: Request[] = [];
  const calls: { file: string; args: string[] }[] = [];
  let focused = options.focus ?? "pane-a";
  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      stdin: {
        on(): void { /* 模拟原生 stdin 的错误监听接口。 */ },
        write(line: string): boolean {
          const request = JSON.parse(line) as Request;
          requests.push(request);
          if (!request.method) return true;
          const results: Record<string, unknown> = {
            initialize: { agentCapabilities: { sessionCapabilities: options.noFork ? {} : { fork: {} } } },
            "session/load": {},
            "session/fork": { sessionId: "child-1" },
            "session/set_model": {},
            "session/close": {},
          };
          if (!(request.method in results)) throw new Error(`Unexpected ACP method: ${request.method}`);
          queueMicrotask(() => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method ?? ""] }) + "\n"));
          return true;
        },
        end(): void { /* 仅结束本探针连接。 */ },
      },
      kill(): void { child.emit("exit", 0); },
    });
    return child;
  });
  const execFileSync = vi.fn((file: string, args: string[]): string => {
    calls.push({ file, args });
    if (file === "herdr-app" && args[0] === "ls") return JSON.stringify({
      spaces: [{ tabs: [{ terminals: options.parentMissing ? [] : [{ terminal: "terminal-a", pane: "pane-a" }] }] }],
    });
    if (file === "herdr-app" && args[1] === "pane.split") {
      if (options.splitError) return JSON.stringify({ error: "split failed" });
      if (focused === "pane-a") focused = "pane-b";
      return JSON.stringify({ pane: "pane-b", terminal: "terminal-b" });
    }
    if (file === "hc" && args[0] === "wait") {
      if (options.switchDuringWait) focused = "pane-c";
      return "{}";
    }
    if (file === "hc" && args[0] === "get") return JSON.stringify({ state: "live", status: { app: "antigravity", state: "idle" } });
    if (file === "herdr-app" && args[0] === "status") return JSON.stringify({ focused_pane: focused });
    if (file === "herdr-app" && args[1] === "pane.focus") return "{}";
    throw new Error(`Unexpected native command: ${file} ${args.join(" ")}`);
  });
  return { deps: { root, env: { HC_TERMINAL_ID: "terminal-a", HC_TERMINAL_SOCKET: "socket" }, spawn, execFileSync }, requests, calls, spawn };
}

const input = {
  hookEventName: "PreInvocation", conversationId: "source-a", rootConversationId: "source-a",
  modelName: "gemini-4-carbon-low", lastUserInput: "/trellis-ask",
};

afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("Antigravity native fork Q&A", () => {
  it("leaves ordinary questions alone and rejects arguments without launching an ACP process", async () => {
    const { root, mod } = fixture();
    const fake = fakeNative(root);
    expect(await mod.handleHook({ ...input, lastUserInput: "解释业务流程" }, fake.deps)).toEqual({});
    expect(await mod.handleHook({ ...input, hookEventName: "PreToolUse", toolCall: { name: "run_command" } }, fake.deps)).toEqual({ decision: "allow" });
    const result = await mod.handleHook({ ...input, lastUserInput: "/trellis-ask 不应投递的问题" }, fake.deps);
    expect(result.terminationBehavior).toBe("terminate");
    expect(result.injectSteps?.[0].errorMessage?.userMessage).toContain("仅支持无参");
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it.each([{ focus: "pane-c" }, { switchDuringWait: true }])("forks the exact native session, inherits its model, anchors B to A and preserves C: %j", async (options) => {
    const { root, mod } = fixture();
    const fake = fakeNative(root, options);
    const result = await mod.handleHook(input, fake.deps);
    expect(result.terminationBehavior).toBe("terminate");
    expect(result.injectSteps?.[0].errorMessage?.userMessage).toContain("已在 A 所在页面打开");
    expect(fake.requests.filter((r) => r.method === "session/load" || r.method === "session/fork").map((r) => r.params?.sessionId)).toEqual(["source-a", "source-a"]);
    expect(fake.requests.find((r) => r.method === "session/set_model")?.params).toEqual({ sessionId: "child-1", modelId: input.modelName });
    expect(fake.requests.some((r) => r.method === "session/prompt")).toBe(false);
    const split = fake.calls.find((call) => call.args[1] === "pane.split");
    expect(JSON.parse(split?.args[2] ?? "{}")).toEqual({
      pane: "pane-a", direction: "right", argv: ["agy", "--conversation", "child-1", "--model", input.modelName, "--mode", "plan"],
    });
    expect(fake.calls.some((call) => call.args[1] === "pane.focus")).toBe(false);
    const record = JSON.parse(readFileSync(join(root, ".trellis/.runtime/herdr/antigravity/child-1.json"), "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ parentSessionId: "source-a", parentPaneId: "pane-a", paneId: "pane-b", model: input.modelName });
  });

  it.each(["not-herdr", "parent-missing", "no-fork", "split-failed"])("stops on %s, without prompting A or closing existing panes", async (failure) => {
    const { root, mod } = fixture();
    const fake = fakeNative(root, { parentMissing: failure === "parent-missing", noFork: failure === "no-fork", splitError: failure === "split-failed" });
    if (failure === "not-herdr") fake.deps.env = {};
    const result = await mod.handleHook(input, fake.deps);
    expect(result.terminationBehavior).toBe("terminate");
    expect(result.injectSteps?.[0].errorMessage?.userMessage).toContain("未启动");
    expect(fake.requests.some((r) => r.method === "session/prompt")).toBe(false);
    expect(fake.calls.some((call) => call.args[1] === "pane.close")).toBe(false);
    if (failure === "not-herdr" || failure === "parent-missing") expect(fake.spawn).not.toHaveBeenCalled();
    if (failure === "split-failed") {
      expect(JSON.parse(readFileSync(join(root, ".trellis/.runtime/herdr/antigravity/child-1.json"), "utf8"))).toMatchObject({ error: "split failed" });
    }
  });

  it("enforces child read-only tools, model identity and recursion guard", async () => {
    const { root, mod } = fixture();
    const fake = fakeNative(root);
    await mod.handleHook(input, fake.deps);
    const child = { ...input, conversationId: "child-1", lastUserInput: "解释第二步" };
    for (const name of ["read_file", "view_file"]) {
      expect(await mod.handleHook({ ...child, hookEventName: "PreToolUse", toolCall: { name } }, fake.deps)).toEqual({ decision: "allow" });
    }
    for (const name of ["write_file", "write_to_file", "run_command", "invoke_subagent", "mcp__write", "unknown_tool"]) {
      expect((await mod.handleHook({ ...child, hookEventName: "PreToolUse", toolCall: { name } }, fake.deps)).decision).toBe("deny");
    }
    expect((await mod.handleHook({ ...child, modelName: "other-model" }, fake.deps)).terminationBehavior).toBe("terminate");
    expect((await mod.handleHook({ ...child, lastUserInput: "/trellis-ask" }, fake.deps)).terminationBehavior).toBe("terminate");
    expect((await mod.handleHook(child, fake.deps)).injectSteps?.[0].systemMessage?.systemMessage).toContain("read-only");
    expect(fake.spawn).toHaveBeenCalledTimes(1);
  });

  it("ships the same native hook/config/agent/skills through init and update and matches dogfood copies", async () => {
    const { root } = fixture();
    const templates = collectPlatformTemplates("antigravity");
    expect(templates).not.toBeNull();
    expect(AI_TOOLS.antigravity.extraManagedPaths).toContain(".agents/agents");
    await configurePlatform("antigravity", root);
    const expectedFiles = [
      ".agents/hooks/trellis-herdr.cjs",
      ".agents/hooks/trellis-antigravity.py",
      ".agents/hooks.json",
      ".agents/agents/trellis-plan-review.md",
      ".agents/skills/trellis-ask/SKILL.md",
      ".agents/skills/trellis-plan-review/SKILL.md",
      ".agents/skills/trellis-pane/SKILL.md",
    ];
    for (const name of expectedFiles) {
      expect(readFileSync(join(root, name), "utf8")).toBe(templates?.get(name));
    }
    const hooks = JSON.parse(templates?.get(".agents/hooks.json") ?? "{}");
    expect(hooks.trellis.SessionStart[0].command).toContain("trellis-antigravity.py");
    expect(hooks["trellis-herdr"].PreInvocation[0].command).toBe("node hooks/trellis-herdr.cjs");
    expect(hooks["trellis-herdr"].PreToolUse[0].hooks[0].command).toBe("node hooks/trellis-herdr.cjs");

    const repoRoot = resolve(import.meta.dirname, "../../../..");
    for (const name of expectedFiles) {
      expect(readFileSync(join(repoRoot, name), "utf8")).toBe(templates?.get(name));
    }
  });
});

interface ReviewFakeOptions {
  focus?: string;
  switchDuringWait?: boolean;
  bApp?: "pi" | "antigravity";
  bState?: string;
  aState?: string;
  aApp?: string;
  sendErrorOnA?: boolean;
  bAlive?: boolean;
}

function setupTask(root: string, taskName = "12-04-demo", status = "planning", bindCurrent = true): string {
  const rel = `.trellis/tasks/${taskName}`;
  const dir = join(root, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "task.json"), JSON.stringify({ id: taskName, status }) + "\n");
  writeFileSync(join(dir, "prd.md"), "# Demo PRD\n");
  if (bindCurrent) {
    mkdirSync(join(root, ".trellis"), { recursive: true });
    writeFileSync(join(root, ".trellis/.current-task"), `${rel}\n`);
  }
  return rel;
}

function fakeReviewNative(root: string, options: ReviewFakeOptions = {}) {
  const requests: Request[] = [];
  const calls: { file: string; args: string[] }[] = [];
  const sent: { terminal: string; message: string }[] = [];
  const closedPanes: string[] = [];
  const watcherSpawns: { taskId: string; round: number }[] = [];
  const state = {
    focused: options.focus ?? "pane-a",
    bApp: options.bApp ?? "pi",
    bState: options.bState ?? "idle",
    aState: options.aState ?? "idle",
    aApp: options.aApp ?? "antigravity",
    sendErrorOnA: options.sendErrorOnA ?? false,
    bAlive: options.bAlive ?? true,
  };
  let nextPaneSeq = 0;

  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: {
        on(): void { /* mock */ },
        write(line: string): boolean {
          const request = JSON.parse(line) as Request;
          requests.push(request);
          if (!request.method) return true;
          const results: Record<string, unknown> = {
            initialize: { agentCapabilities: { sessionCapabilities: { fork: {} } } },
            "session/new": { sessionId: "agy-review-1" },
            "session/set_model": {},
            "session/close": {},
          };
          if (!(request.method in results)) throw new Error(`Unexpected ACP method: ${request.method}`);
          queueMicrotask(() =>
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method ?? ""] }) + "\n"),
          );
          return true;
        },
        end(): void { /* mock */ },
      },
      kill(): void { child.emit("exit", 0); },
    });
    return child;
  });

  const execFileSync = vi.fn((file: string, args: string[]): string => {
    calls.push({ file, args });
    if (file === "herdr-app" && args[0] === "ls") {
      return JSON.stringify({
        spaces: [{ tabs: [{ terminals: [{ terminal: "terminal-a", pane: "pane-a" }] }] }],
      });
    }
    if (file === "herdr-app" && args[1] === "pane.split") {
      nextPaneSeq += 1;
      const pane = `pane-b-${nextPaneSeq}`;
      const terminal = `terminal-b-${nextPaneSeq}`;
      if (state.focused === "pane-a") state.focused = pane;
      return JSON.stringify({ pane, terminal });
    }
    if (file === "herdr-app" && args[0] === "status") {
      return JSON.stringify({ focused_pane: state.focused });
    }
    if (file === "herdr-app" && args[1] === "pane.focus") {
      state.focused = (JSON.parse(args[2]) as { pane: string }).pane;
      return "{}";
    }
    if (file === "herdr-app" && args[1] === "pane.close") {
      closedPanes.push((JSON.parse(args[2]) as { pane: string }).pane);
      return "{}";
    }
    if (file === "hc" && args[0] === "wait") {
      if (options.switchDuringWait) state.focused = "pane-c";
      return "{}";
    }
    if (file === "hc" && args[0] === "get") {
      const target = args[1];
      if (target === "terminal-a") {
        return JSON.stringify({ state: "live", status: { app: state.aApp, state: state.aState } });
      }
      if (!state.bAlive) return JSON.stringify({ state: "exited", status: { app: state.bApp, state: "done" } });
      return JSON.stringify({ state: "live", status: { app: state.bApp, state: state.bState } });
    }
    if (file === "hc" && args[0] === "send") {
      if (args[1] === "terminal-a" && state.sendErrorOnA) {
        throw new Error("hc send failed");
      }
      sent.push({ terminal: args[1], message: args[2] });
      return "{}";
    }
    throw new Error(`Unexpected native command: ${file} ${args.join(" ")}`);
  });

  const deps: Record<string, unknown> = {
    root,
    env: { HC_TERMINAL_ID: "terminal-a", HC_TERMINAL_SOCKET: "socket" },
    spawn,
    execFileSync,
    spawnWatcher: (w: { taskId: string; round: number }) => {
      watcherSpawns.push(w);
      return 4242;
    },
  };
  return { deps, state, requests, calls, sent, closedPanes, watcherSpawns };
}

describe("Antigravity cross-model plan review & pane management", () => {
  it("refuses backend=pi when project lacks .pi/extensions/trellis/herdr.ts write-lock", async () => {
    const { root, mod } = fixture();
    setupTask(root, "12-04-demo");
    const fake = fakeReviewNative(root, { bApp: "pi" });
    const result = await mod.handleHook(
      { ...input, lastUserInput: "/trellis-plan-review --backend pi --model business-gpt/gpt-6.1-sol" },
      fake.deps,
    );
    expect(result.terminationBehavior).toBe("terminate");
    expect(result.injectSteps?.[0].errorMessage?.userMessage).toContain("herdr.ts");
    expect(fake.calls.some((c) => c.args[1] === "pane.split")).toBe(false);
  });

  it("dispatches cross-CLI agy -> pi (business-gpt/gpt-6.1-sol) with anchor, shared state, reuse, and maxRounds gate", async () => {
    const { root, mod } = fixture();
    const taskRel = setupTask(root, "12-04-demo");
    mkdirSync(join(root, ".pi/extensions/trellis"), { recursive: true });
    writeFileSync(join(root, ".pi/extensions/trellis/herdr.ts"), "// write lock\n");
    mkdirSync(join(root, ".agents/agents"), { recursive: true });
    writeFileSync(
      join(root, ".agents/agents/trellis-plan-review.md"),
      "---\nname: trellis-plan-review\nbackend: pi\nmodel: business-gpt/gpt-6.1-sol\nlauncher: piagy\nthinking: high\nmaxRounds: 2\n---\nReview body\n",
    );

    const fake = fakeReviewNative(root, { bApp: "pi", focus: "pane-c" });
    // SessionStart binds terminal-a -> source-a so CLI review does not guess identity
    await mod.handleHook({ ...input, hookEventName: "SessionStart", lastUserInput: "hello" }, fake.deps);

    const out1 = await mod.runCli(["review", "--task", "12-04-demo"], fake.deps);
    expect(out1).toContain("第 1 轮方案评审");
    expect(out1).toContain("business-gpt/gpt-6.1-sol");
    const split = fake.calls.find((c) => c.args[1] === "pane.split");
    const splitPayload = JSON.parse(split?.args[2] ?? "{}") as { pane: string; argv: string[] };
    expect(splitPayload.pane).toBe("pane-a");
    expect(splitPayload.argv.slice(0, 5)).toEqual([
      "piagy", "--provider", "business-gpt", "--model", "gpt-6.1-sol",
    ]);
    expect(splitPayload.argv).toContain("--no-mcp");
    expect(splitPayload.argv).toContain("read,find,grep,ls,write");
    expect(splitPayload.argv).toContain("--thinking");
    // C remained focused throughout
    expect(fake.calls.some((c) => c.args[1] === "pane.focus")).toBe(false);
    expect(fake.sent[0].terminal).toBe("terminal-b-1");
    expect(fake.sent[0].message).toContain(`${taskRel}/plan-review/round-1.md`);
    expect(fake.watcherSpawns).toMatchObject([{ taskId: "12-04-demo", round: 1 }]);

    // Shared runtime state compatible with Pi herdr.ts
    const taskState = JSON.parse(readFileSync(join(root, ".trellis/.runtime/herdr/12-04-demo.json"), "utf8")) as Record<string, unknown>;
    expect(taskState).toMatchObject({
      version: 1,
      taskId: "12-04-demo",
      parentSessionId: "source-a",
      currentRound: 1,
      pendingRound: 1,
      maxRounds: 2,
    });

    // Write round-1 report and deliver to A
    mkdirSync(join(root, taskRel, "plan-review"), { recursive: true });
    writeFileSync(join(root, taskRel, "plan-review/round-1.md"), "# Round 1\nBlocking Issues: YES\n");
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-demo", 1)).toEqual({ action: "delivered", round: 1 });
    expect(fake.sent.at(-1)?.terminal).toBe("terminal-a");
    expect(fake.sent.at(-1)?.message).toContain(`<trellis-plan-review-ready task="12-04-demo" round="1">`);

    // Round 2 reuses existing Pi pane without another pane.split
    const splitCountBefore = fake.calls.filter((c) => c.args[1] === "pane.split").length;
    const out2 = await mod.runCli(["review", "--task", "12-04-demo"], fake.deps);
    expect(out2).toContain("复用 pi pane");
    expect(fake.calls.filter((c) => c.args[1] === "pane.split").length).toBe(splitCountBefore);

    // Finish round 2, then round 3 via CLI hits maxRounds=2 stop gate
    writeFileSync(join(root, taskRel, "plan-review/round-2.md"), "# Round 2\nBlocking Issues: YES\n");
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-demo", 2).action).toBe("delivered");
    const out3 = await mod.runCli(["review", "--task", "12-04-demo"], fake.deps);
    expect(out3).toContain("达到自动复核轮次上限（2 轮）");

    // Manual /trellis-plan-review still allows user-requested extra round
    const manual = await mod.handleHook(
      { ...input, lastUserInput: "/trellis-plan-review --task 12-04-demo" },
      fake.deps,
    );
    expect(manual.terminationBehavior).toBe("terminate");
    expect(manual.injectSteps?.[0].errorMessage?.userMessage).toContain("第 3 轮方案评审");
  });

  it("dispatches agy -> agy via blank session/new and enforces PreToolUse single-file write lock", async () => {
    const { root, mod } = fixture();
    const taskRel = setupTask(root, "12-04 方案");
    const fake = fakeReviewNative(root, { bApp: "antigravity" });

    const dispatched = await mod.handleHook(
      { ...input, lastUserInput: "/trellis-plan-review --backend agy --model gemini-4-carbon-low" },
      fake.deps,
    );
    expect(dispatched.terminationBehavior).toBe("terminate");
    expect(dispatched.injectSteps?.[0].errorMessage?.userMessage).toContain("新建 agy pane");
    // Must use session/new, never session/fork or session/prompt
    expect(fake.requests.some((r) => r.method === "session/new")).toBe(true);
    expect(fake.requests.some((r) => r.method === "session/fork")).toBe(false);
    expect(fake.requests.some((r) => r.method === "session/prompt")).toBe(false);
    expect(fake.requests.find((r) => r.method === "session/set_model")?.params).toEqual({
      sessionId: "agy-review-1",
      modelId: "gemini-4-carbon-low",
    });

    const childInput = {
      hookEventName: "PreInvocation",
      conversationId: "agy-review-1",
      rootConversationId: "agy-review-1",
      modelName: "gemini-4-carbon-low",
      cwd: root,
      lastUserInput: "review task",
    };

    // Model check & recursion guard on child
    expect((await mod.handleHook({ ...childInput, modelName: "wrong-model" }, fake.deps)).terminationBehavior).toBe("terminate");
    expect((await mod.handleHook({ ...childInput, lastUserInput: "/trellis-plan-review" }, fake.deps)).terminationBehavior).toBe("terminate");
    expect((await mod.handleHook(childInput, fake.deps)).injectSteps?.[0].systemMessage?.systemMessage).toContain("Plan Review Agent");

    // PreToolUse allows read tools and ONLY exact round-1.md path (relative or absolute, with spaces/Chinese)
    expect(await mod.handleHook({ ...childInput, hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "prd.md" } } }, fake.deps)).toEqual({ decision: "allow" });
    expect(await mod.handleHook({ ...childInput, hookEventName: "PreToolUse", toolCall: { name: "write_file", args: { Path: `${taskRel}/plan-review/round-1.md` } } }, fake.deps)).toEqual({ decision: "allow" });
    expect(await mod.handleHook({ ...childInput, hookEventName: "PreToolUse", toolCall: { name: "write_file", args: { Path: join(root, taskRel, "plan-review", "round-1.md") } } }, fake.deps)).toEqual({ decision: "allow" });

    // Denies other files, wrong round, traversal, edit_file, run_command, invoke_subagent
    for (const badPath of [`${taskRel}/prd.md`, `${taskRel}/plan-review/round-2.md`, "../../outside.md", ""]) {
      const res = await mod.handleHook({ ...childInput, hookEventName: "PreToolUse", toolCall: { name: "write_file", args: { Path: badPath } } }, fake.deps);
      expect(res.decision).toBe("deny");
    }
    for (const badTool of ["edit_file", "run_command", "invoke_subagent", "unknown_tool"]) {
      const res = await mod.handleHook({ ...childInput, hookEventName: "PreToolUse", toolCall: { name: badTool, args: {} } }, fake.deps);
      expect(res.decision).toBe("deny");
    }
  });

  it("enforces delivery gates (working/blocked/task-switch/session-switch/dedup/send-error) and recovers via resume", async () => {
    const { root, mod } = fixture();
    const taskRel = setupTask(root, "12-04-gates");
    const fake = fakeReviewNative(root, { bApp: "antigravity" });
    await mod.handleHook({ ...input, hookEventName: "SessionStart", lastUserInput: "init" }, fake.deps);
    await mod.handleHook(
      { ...input, lastUserInput: "/trellis-plan-review --backend agy --model gemini-4-carbon-low" },
      fake.deps,
    );

    // 1. Report missing -> wait
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1).reason).toBe("report_missing");

    // 2. Report written -> stability check requires 2 consistent polls
    const reportPath = join(root, taskRel, "plan-review/round-1.md");
    mkdirSync(join(root, taskRel, "plan-review"), { recursive: true });
    writeFileSync(reportPath, "# Findings\nBlocking Issues: NO\n");
    const firstPoll = mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1, { requireStable: true });
    expect(firstPoll.reason).toBe("report_stabilizing");

    // 3. Reviewer still working -> wait
    fake.state.bState = "working";
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1, { requireStable: true, lastReportSig: firstPoll.reportSig }).reason).toBe("reviewer_working");
    fake.state.bState = "done";

    // 4. Parent working / blocked / unknown -> wait
    for (const parentSt of ["working", "blocked", "unknown"]) {
      fake.state.aState = parentSt;
      expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1).action).toBe("wait");
    }
    fake.state.aState = "idle";

    // 5. Switched task -> wait + diagnostic
    writeFileSync(join(root, ".trellis/.current-task"), ".trellis/tasks/other-task\n");
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1).reason).toBe("task_switched");
    writeFileSync(join(root, ".trellis/.current-task"), `${taskRel}\n`);

    // 6. Send failure records diagnostic and preserves report; resume recovers once send works
    fake.state.sendErrorOnA = true;
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1).action).toBe("error");
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 1).reason).toBe("already_delivered");
    fake.state.sendErrorOnA = false;
    const resumed = await mod.handleHook({ ...input, lastUserInput: "/trellis-pane resume 12-04-gates" }, fake.deps);
    expect(resumed.terminationBehavior).toBe("terminate");
    expect(resumed.injectSteps?.[0].errorMessage?.userMessage).toContain("已恢复并唤醒");
    expect(fake.sent.at(-1)?.terminal).toBe("terminal-a");

    // 7. Switching session on terminal-a blocks delivery of future rounds
    await mod.handleHook({ ...input, lastUserInput: "/trellis-plan-review --backend agy --model gemini-4-carbon-low" }, fake.deps);
    writeFileSync(join(root, taskRel, "plan-review/round-2.md"), "# Round 2\n");
    await mod.handleHook({ ...input, hookEventName: "SessionStart", conversationId: "new-session-a", rootConversationId: "new-session-a", lastUserInput: "hi" }, fake.deps);
    expect(mod.evaluateAndDeliver(fake.deps, "12-04-gates", 2).reason).toBe("session_switched");
  });

  it("manages status, close, and cleanup safely without touching A, unregistered, or busy panes", async () => {
    const { root, mod } = fixture();
    const taskRel = setupTask(root, "12-04-ops");
    const fake = fakeReviewNative(root, { bApp: "antigravity" });
    await mod.handleHook(
      { ...input, lastUserInput: "/trellis-plan-review --backend agy --model gemini-4-carbon-low" },
      fake.deps,
    );

    const statusRes = await mod.handleHook({ ...input, lastUserInput: "/trellis-pane status" }, fake.deps);
    expect(statusRes.injectSteps?.[0].errorMessage?.userMessage).toContain("12-04-ops");
    expect(statusRes.injectSteps?.[0].errorMessage?.userMessage).toContain("pane-b-1");

    // Refuse closing A or unknown pane
    expect((await mod.handleHook({ ...input, lastUserInput: "/trellis-pane close pane-a" }, fake.deps)).injectSteps?.[0].errorMessage?.userMessage).toContain("拒绝关闭主会话");
    expect((await mod.handleHook({ ...input, lastUserInput: "/trellis-pane close unknown-pane" }, fake.deps)).injectSteps?.[0].errorMessage?.userMessage).toContain("拒绝关闭未登记");

    // Cleanup skips planning task by default
    const skipRes = await mod.handleHook({ ...input, lastUserInput: "/trellis-pane cleanup" }, fake.deps);
    expect(skipRes.injectSteps?.[0].errorMessage?.userMessage).toContain("跳过自动清理");
    expect(fake.closedPanes).toEqual([]);

    // Mark task completed, keep B working -> cleanup preserves busy B
    writeFileSync(join(root, taskRel, "task.json"), JSON.stringify({ id: "12-04-ops", status: "completed" }) + "\n");
    fake.state.bState = "working";
    const busyRes = await mod.handleHook({ ...input, lastUserInput: "/trellis-pane cleanup" }, fake.deps);
    expect(busyRes.injectSteps?.[0].errorMessage?.userMessage).toContain("保留");
    expect(fake.closedPanes).toEqual([]);

    // Once B is idle, cleanup closes owned B pane and removes runtime state while preserving task files
    fake.state.bState = "done";
    const doneRes = await mod.handleHook({ ...input, lastUserInput: "/trellis-pane cleanup" }, fake.deps);
    expect(doneRes.injectSteps?.[0].errorMessage?.userMessage).toContain("已清理");
    expect(fake.closedPanes).toEqual(["pane-b-1"]);
    expect(existsSync(join(root, ".trellis/.runtime/herdr/12-04-ops.json"))).toBe(false);
    expect(existsSync(join(root, taskRel, "prd.md"))).toBe(true);
  });
});
