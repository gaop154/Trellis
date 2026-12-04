import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectAntigravityTemplates } from "../../src/configurators/antigravity.js";
import { configurePlatform, collectPlatformTemplates } from "../../src/configurators/index.js";

interface HookResult {
  decision?: string;
  terminationBehavior?: string;
  injectSteps?: { errorMessage?: { userMessage: string }; systemMessage?: { systemMessage: string } }[];
}
interface HookModule {
  handleHook(input: Record<string, unknown>, deps: Record<string, unknown>): Promise<HookResult>;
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
  const file = join(root, ".agent/hooks/trellis-herdr.cjs");
  mkdirSync(join(root, ".agent/hooks"), { recursive: true });
  writeFileSync(file, collectAntigravityTemplates().get(".agent/hooks/trellis-herdr.cjs") ?? "");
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

  it("ships the same native hook/config/skill through init and update", async () => {
    const { root } = fixture();
    const templates = collectPlatformTemplates("antigravity");
    expect(templates).not.toBeNull();
    await configurePlatform("antigravity", root);
    for (const name of [".agent/hooks/trellis-herdr.cjs", ".agent/hooks.json", ".agent/skills/trellis-ask/SKILL.md"]) {
      expect(readFileSync(join(root, name), "utf8")).toBe(templates?.get(name));
    }
    const hooks = JSON.parse(templates?.get(".agent/hooks.json") ?? "{}");
    expect(hooks["trellis-herdr"].PreInvocation[0].command).toBe("node hooks/trellis-herdr.cjs");
    expect(hooks["trellis-herdr"].PreToolUse[0].hooks[0].command).toBe("node hooks/trellis-herdr.cjs");
  });
});
