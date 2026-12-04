import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { getHerdrExtensionTemplate } from "../../src/templates/pi/index.js";

interface HerdrPaneRecord {
  paneId: string;
  terminalId: string;
  sessionId: string;
  role: "plan-review" | "ask";
  model: string;
  thinking?: string;
  createdAt: string;
  question?: string;
}

interface HerdrTaskState {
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

interface HerdrDeps {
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

interface PiContextMock {
  cwd?: string;
  hasUI?: boolean;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  model?: { provider?: string; id?: string };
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

interface RegisteredTool {
  name: string;
  execute: (
    id: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (result: unknown) => void,
    ctx?: PiContextMock,
  ) => Promise<{
    content: { type: "text"; text: string }[];
    isError?: boolean;
  }>;
}

interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: PiContextMock) => unknown;
}

interface HerdrModuleExports {
  splitProviderModel: (
    spec: string,
    fallbackThinking?: string,
  ) => { provider: string; model: string; thinking?: string } | null;
  resolvePiLauncher: (
    parentTerminalId: string | undefined,
    deps: HerdrDeps,
  ) => string;
  isHerdrEnv: (env?: NodeJS.ProcessEnv) => boolean;
  loadTaskState: (root: string, taskId: string) => HerdrTaskState | null;
  findManagedChild: (
    root: string,
    sessionId: string | null,
  ) => { role: "plan-review" | "ask"; state: HerdrTaskState; pane: HerdrPaneRecord } | null;
  registerHerdrPane: (
    pi: {
      registerTool?: (tool: unknown) => void;
      registerCommand?: (name: string, opts: RegisteredCommand) => void;
      on?: (
        event: string,
        handler: (event: unknown, ctx?: PiContextMock) => unknown,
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
    },
    host: {
      resolveRoot: (ctx?: PiContextMock) => string;
      getKey: (input?: unknown, ctx?: PiContextMock) => string;
      currentSessionId: (ctx?: PiContextMock) => string | null;
      parseAgentFM: (content: string) => {
        model?: string;
        thinking?: string;
        tools?: string[];
        fallbackModels: string[];
      };
      readActiveTaskRel: (root: string, key: string | null) => string | null;
    },
    deps?: HerdrDeps,
  ) => {
    getManagedRole: (
      root: string,
      sessionId: string | null,
    ) => { role: "plan-review" | "ask" } | null;
    checkPendingDeliveries: (ctx?: PiContextMock) => void;
    stopWatcher: () => void;
  };
}

function loadHerdrModule(source: string): HerdrModuleExports {
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const require = createRequire(import.meta.url);
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const sandbox = vm.createContext({
    Buffer,
    console,
    exports: moduleObject.exports,
    module: moduleObject,
    process,
    require,
    setInterval,
    clearInterval,
  });
  vm.runInContext(compiled, sandbox);
  return moduleObject.exports as unknown as HerdrModuleExports;
}

const tempDirs: string[] = [];

function createTestRepo(taskId = "12-03-demo"): string {
  const root = mkdtempSync(join(tmpdir(), "trellis-herdr-test-"));
  tempDirs.push(root);
  mkdirSync(join(root, ".trellis", "tasks", taskId), { recursive: true });
  mkdirSync(join(root, ".pi", "agents"), { recursive: true });
  writeFileSync(
    join(root, ".trellis", "tasks", taskId, "task.json"),
    JSON.stringify({ id: taskId, status: "planning" }, null, 2),
  );
  writeFileSync(
    join(root, ".trellis", "tasks", taskId, "prd.md"),
    "# Demo PRD\n\nRequirements here.\n",
  );
  writeFileSync(
    join(root, ".pi", "agents", "trellis-plan-review.md"),
    "---\nname: trellis-plan-review\nmodel: magpie/zhipu/glm-5.4\nthinking: high\ntools: read, find, grep, ls\n---\n# Reviewer\n",
  );
  writeFileSync(
    join(root, ".pi", "agents", "trellis-ask.md"),
    "---\nname: trellis-ask\ntools: read, find, grep, ls\n---\n# Ask\n",
  );
  return root;
}

interface ExecCall {
  file: string;
  args: string[];
}

function createFakeHerdrEnv(opts?: {
  parentTerminalId?: string;
  parentPaneId?: string;
  parentState?: string;
  parentArgv?: string[];
  openError?: string;
  focusedPaneId?: string;
  focusAfterWait?: string;
  parentMissing?: boolean;
}): {
  deps: HerdrDeps;
  calls: ExecCall[];
  panes: Map<
    string,
    {
      paneId: string;
      terminalId: string;
      live: boolean;
      status: string;
      argv: string[];
    }
  >;
  setParentState: (st: string) => void;
} {
  const parentTerminalId = opts?.parentTerminalId ?? "t1v";
  const parentPaneId = opts?.parentPaneId ?? "pane-parent-a";
  let parentStatus = opts?.parentState ?? "idle";
  let focusedPaneId = opts?.focusedPaneId ?? parentPaneId;
  let seq = 1;
  const calls: ExecCall[] = [];
  const panes = new Map<
    string,
    {
      paneId: string;
      terminalId: string;
      live: boolean;
      status: string;
      argv: string[];
    }
  >();

  const deps: HerdrDeps = {
    env: {
      HC_TERMINAL_ID: parentTerminalId,
      HC_TERMINAL_SOCKET: "\\\\.\\pipe\\herdr-core-test.sock",
    },
    now: () => 1_796_306_000_000,
    randomId: (prefix) => `${prefix}-fixed-${seq}`,
    pollIntervalMs: 60_000,
    execFileSync: (file, args) => {
      calls.push({ file, args });
      if (file === "herdr-app" && args[0] === "status") {
        return JSON.stringify({
          space: "sp1",
          tab: "tb1",
          focused_pane: focusedPaneId,
          agent: parentTerminalId,
        });
      }
      if (file === "herdr-app" && args[0] === "ls") {
        return JSON.stringify({
          spaces: [
            {
              tabs: [
                {
                  terminals: opts?.parentMissing
                    ? []
                    : [{ terminal: parentTerminalId, pane: parentPaneId }],
                },
              ],
            },
          ],
        });
      }
      if (
        file === "herdr-app" &&
        args[0] === "do" &&
        args[1] === "pane.split"
      ) {
        if (opts?.openError) {
          return JSON.stringify({ error: opts.openError });
        }
        const payload = JSON.parse(args[2] ?? "{}") as {
          argv?: string[];
          pane?: string;
        };
        const id = seq++;
        const paneId = `pane-child-${id}`;
        const terminalId = `tchild${id}`;
        if (focusedPaneId === payload.pane) {
          focusedPaneId = paneId;
        }
        panes.set(terminalId, {
          paneId,
          terminalId,
          live: true,
          status: "idle",
          argv: payload.argv ?? [],
        });
        return JSON.stringify({ pane: paneId, terminal: terminalId });
      }
      if (
        file === "herdr-app" &&
        args[0] === "do" &&
        args[1] === "pane.focus"
      ) {
        focusedPaneId = (JSON.parse(args[2] ?? "{}") as { pane: string }).pane;
        return JSON.stringify({ ok: true });
      }
      if (
        file === "herdr-app" &&
        args[0] === "do" &&
        args[1] === "pane.close"
      ) {
        const payload = JSON.parse(args[2] ?? "{}") as { pane?: string };
        for (const rec of panes.values()) {
          if (rec.paneId === payload.pane) rec.live = false;
        }
        return JSON.stringify({ ok: true });
      }
      if (file === "hc" && args[0] === "get") {
        const tid = args[1] ?? "";
        if (tid === parentTerminalId) {
          return JSON.stringify({
            address: parentTerminalId,
            state: "live",
            status: { app: "pi", state: parentStatus },
            foreground: {
              argv: opts?.parentArgv ?? [
                "C:\\WINDOWS\\system32\\cmd.exe",
                "/c",
                "C:\\nodejs\\piagy.cmd",
              ],
            },
          });
        }
        const rec = panes.get(tid);
        if (!rec) throw new Error("not found");
        return JSON.stringify({
          address: rec.terminalId,
          state: rec.live ? "live" : "finished",
          status: { app: "pi", state: rec.status },
        });
      }
      if (file === "hc" && args[0] === "wait") {
        if (opts?.focusAfterWait) focusedPaneId = opts.focusAfterWait;
        return JSON.stringify({ ended: true, status: "idle" });
      }
      if (file === "hc" && args[0] === "send") {
        return JSON.stringify({ started: true });
      }
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    },
  };

  return {
    deps,
    calls,
    panes,
    setParentState: (st: string) => {
      parentStatus = st;
    },
  };
}

function simpleParseAgentFM(content: string): {
  model?: string;
  thinking?: string;
  tools?: string[];
  fallbackModels: string[];
} {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { fallbackModels: [] };
  const fm = m[1] ?? "";
  const model = fm.match(/^model:\s*(.+)$/m)?.[1]?.trim();
  const thinking = fm.match(/^thinking:\s*(.+)$/m)?.[1]?.trim();
  return { model, thinking, fallbackModels: [] };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pi herdr extension module", () => {
  it("dogfood .pi/extensions/trellis/herdr.ts stays in sync with template", () => {
    const repoRoot = resolve(import.meta.dirname, "../../../..");
    const dogfood = readFileSync(
      join(repoRoot, ".pi", "extensions", "trellis", "herdr.ts"),
      "utf8",
    );
    expect(dogfood).toBe(getHerdrExtensionTemplate());
  });

  it("splits multi-slash provider/model specs and rejects providerless specs", () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    expect(mod.splitProviderModel("magpie/zhipu/glm-5.4:high")).toEqual({
      provider: "magpie",
      model: "zhipu/glm-5.4",
      thinking: "high",
    });
    expect(mod.splitProviderModel("business-gpt/gpt-6.1-sol", "medium")).toEqual(
      {
        provider: "business-gpt",
        model: "gpt-6.1-sol",
        thinking: "medium",
      },
    );
    expect(mod.splitProviderModel("glm-5.4")).toBeNull();
    expect(mod.splitProviderModel("")).toBeNull();
  });

  it("resolves pi launcher from TRELLIS_PI_BIN, parent piagy.cmd, or fallback pi", () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const envWithPiagy = createFakeHerdrEnv({
      parentArgv: ["cmd.exe", "/c", "C:\\nvm4w\\nodejs\\piagy.cmd"],
    });
    expect(mod.resolvePiLauncher("t1v", envWithPiagy.deps)).toBe("piagy");

    envWithPiagy.deps.env.TRELLIS_PI_BIN = "custom-pi";
    expect(mod.resolvePiLauncher("t1v", envWithPiagy.deps)).toBe("custom-pi");

    const envPlainPi = createFakeHerdrEnv({
      parentArgv: ["node", "/usr/local/bin/pi"],
    });
    expect(mod.resolvePiLauncher("t1v", envPlainPi.deps)).toBe("pi");
  });

  it("/trellis-ask forks current session into read-only pane, focuses it, and never triggers a turn in A", async () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo("12-03-demo");
    const fake = createFakeHerdrEnv();
    const sessionFile = join(root, "parent-session.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-a", cwd: root })}\n`,
    );

    const commands = new Map<string, RegisteredCommand>();
    const sentMessages: unknown[] = [];
    const notices: { msg: string; type?: string }[] = [];

    const handle = mod.registerHerdrPane(
      {
        registerCommand: (name, opts) => {
          commands.set(name, opts);
        },
        sendMessage: (msg, opts) => {
          sentMessages.push({ msg, opts });
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: (ctx) =>
          ctx?.sessionManager?.getSessionId?.() ?? "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => ".trellis/tasks/12-03-demo",
      },
      fake.deps,
    );

    const askCmd = commands.get("trellis-ask");
    expect(askCmd).toBeDefined();

    class FakeSessionManager {
      constructor(
        private readonly sessionId: string,
        private readonly sessionFile: string | undefined,
      ) {}
      getSessionId(): string {
        return this.sessionId;
      }
      getSessionFile(): string | undefined {
        return this.sessionFile;
      }
    }

    await askCmd?.handler('刚才梳理的 "订单补偿" 流程第 3 步是怎么触发的？', {
      cwd: root,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      sessionManager: new FakeSessionManager("sess-a", sessionFile),
      ui: {
        notify: (msg, type) => {
          notices.push({ msg, type });
        },
      },
    });

    handle.stopWatcher();

    // Never injected into A's LLM context or turn loop
    expect(sentMessages).toHaveLength(0);

    // Opened new pane with piagy, --fork <sessionFile>, fresh --session-id, read-only tools, no-mcp
    const openCall = fake.calls.find(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
    );
    expect(openCall).toBeDefined();
    const openPayload = JSON.parse(openCall?.args[2] ?? "{}") as {
      argv: string[];
      direction: string;
    };
    expect(openPayload.direction).toBe("right");
    expect(openPayload.argv[0]).toBe("piagy");
    expect(openPayload.argv).toContain("--fork");
    expect(openPayload.argv[openPayload.argv.indexOf("--fork") + 1]).toBe(
      sessionFile,
    );
    expect(openPayload.argv).toContain("--session-id");
    expect(openPayload.argv).toContain("--no-mcp");
    expect(openPayload.argv).toContain("--tools");
    expect(openPayload.argv).toContain("read,find,grep,ls");

    // Focused the NEW Q&A pane (not A)
    const focusCall = fake.calls.find(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.focus",
    );
    expect(JSON.parse(focusCall?.args[2] ?? "{}")).toEqual({
      pane: "pane-child-1",
    });

    // Sent verbatim question without shell interpolation
    const sendCall = fake.calls.find(
      (c) => c.file === "hc" && c.args[0] === "send",
    );
    expect(sendCall?.args[2]).toBe(
      '刚才梳理的 "订单补偿" 流程第 3 步是怎么触发的？',
    );
    expect(notices.some((n) => n.type === "info")).toBe(true);
  });

  it("/trellis-ask with no args opens a forked pane without sending a prompt, and rejects ephemeral sessions", async () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo("12-03-demo");
    const fake = createFakeHerdrEnv();
    const sessionFile = join(root, "parent-session.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-a", cwd: root })}\n`,
    );

    const commands = new Map<string, RegisteredCommand>();
    const notices: { msg: string; type?: string }[] = [];

    const handle = mod.registerHerdrPane(
      {
        registerCommand: (name, opts) => {
          commands.set(name, opts);
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: () => "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => null,
      },
      fake.deps,
    );

    // 1. Ephemeral (--no-session) session is rejected cleanly
    await commands.get("trellis-ask")?.handler("怎么触发的", {
      cwd: root,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      sessionManager: {
        getSessionId: () => "sess-a",
        getSessionFile: () => undefined,
      },
      ui: {
        notify: (msg, type) => {
          notices.push({ msg, type });
        },
      },
    });
    expect(fake.calls).toHaveLength(0);
    expect(notices[0]?.type).toBe("error");

    // 2. Empty args opens forked pane and focuses it directly (no hc send)
    await commands.get("trellis-ask")?.handler("   ", {
      cwd: root,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      sessionManager: {
        getSessionId: () => "sess-a",
        getSessionFile: () => sessionFile,
      },
      ui: {
        notify: (msg, type) => {
          notices.push({ msg, type });
        },
      },
    });
    handle.stopWatcher();

    expect(
      fake.calls.some(
        (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
      ),
    ).toBe(true);
    expect(
      fake.calls.some((c) => c.file === "hc" && c.args[0] === "send"),
    ).toBe(false);
    expect(
      fake.calls.some(
        (c) => c.file === "herdr-app" && c.args[1] === "pane.focus",
      ),
    ).toBe(true);
  });

  it("/trellis-ask fails cleanly outside Herdr and never falls back to A", async () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo("12-03-demo");
    const fake = createFakeHerdrEnv();
    fake.deps.env = {};

    const commands = new Map<string, RegisteredCommand>();
    const sentMessages: unknown[] = [];
    const notices: { msg: string; type?: string }[] = [];

    const handle = mod.registerHerdrPane(
      {
        registerCommand: (name, opts) => {
          commands.set(name, opts);
        },
        sendMessage: (msg) => {
          sentMessages.push(msg);
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: () => "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => ".trellis/tasks/12-03-demo",
      },
      fake.deps,
    );

    await commands.get("trellis-ask")?.handler("这个问题怎么理解", {
      cwd: root,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      ui: {
        notify: (msg, type) => {
          notices.push({ msg, type });
        },
      },
    });
    handle.stopWatcher();

    expect(fake.calls).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
    expect(notices[0]?.type).toBe("error");
  });

  it.each(
    ["review", "ask"].flatMap((role) => [
      { role, focusedPaneId: "pane-c", focusAfterWait: undefined, parentMissing: false },
      { role, focusedPaneId: undefined, focusAfterWait: "pane-c", parentMissing: false },
      { role, focusedPaneId: "pane-c", focusAfterWait: undefined, parentMissing: true },
    ]),
  )("$role binds to A and preserves C (during startup: $focusAfterWait, parent missing: $parentMissing)", async ({ role, ...options }) => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo();
    const fake = createFakeHerdrEnv(options);
    const notices: string[] = [];
    const sessionFile = join(root, "parent-session.jsonl");
    writeFileSync(sessionFile, "{}\n");
    let tool: RegisteredTool | undefined;
    const commands = new Map<string, RegisteredCommand>();
    const handle = mod.registerHerdrPane(
      {
        registerTool: (value) => {
          tool = value as RegisteredTool;
        },
        registerCommand: (name, command) => {
          commands.set(name, command);
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: () => "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => ".trellis/tasks/12-03-demo",
      },
      fake.deps,
    );
    const ctx: PiContextMock = {
      cwd: root,
      model: { provider: "magpie", id: "zhipu/glm-5.4" },
      sessionManager: { getSessionFile: () => sessionFile },
      ui: {
        notify: (message) => {
          notices.push(message);
        },
      },
    };
    try {
      if (role === "review") {
        const result = await tool?.execute(
          "review", { action: "review" }, undefined, undefined, ctx,
        );
        expect(result?.isError).toBe(options.parentMissing ? true : undefined);
      } else {
        await commands.get("trellis-ask")?.handler("", ctx);
        if (options.parentMissing) {
          expect(notices.join("\n")).toContain("无法唯一定位");
        }
      }
      const split = fake.calls.find((call) => call.args[1] === "pane.split");
      if (options.parentMissing) {
        expect(split).toBeUndefined();
        expect(mod.loadTaskState(root, "12-03-demo")).toBeNull();
        return;
      }
      expect(split).toBeDefined();
      expect(JSON.parse(split?.args[2] ?? "{}")).toMatchObject({
        pane: "pane-parent-a", direction: "right",
      });
      expect(mod.loadTaskState(root, "12-03-demo")?.parentPaneId).toBe("pane-parent-a");
      expect(fake.calls.filter((call) => call.args[1] === "pane.focus")).toHaveLength(0);
    } finally {
      handle.stopWatcher();
    }
  });

  it("dispatches review B, blocks write tools in B, submits atomic round-1.md, keeps B open, respects idle/draft gates, and deduplicates wakeup", async () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo("12-03-demo");
    const fake = createFakeHerdrEnv();

    let tool: RegisteredTool | undefined;
    const handlers = new Map<
      string,
      (event: unknown, ctx?: PiContextMock) => unknown
    >();
    const entries: { type: string; customType: string; data: unknown }[] = [];
    const sentMessages: {
      msg: { customType: string; content: string; details?: unknown };
      opts?: unknown;
    }[] = [];

    const handle = mod.registerHerdrPane(
      {
        registerTool: (t) => {
          tool = t as RegisteredTool;
        },
        on: (ev, h) => {
          handlers.set(ev, h);
        },
        appendEntry: (customType, data) => {
          entries.push({ type: "custom", customType, data });
        },
        sendMessage: (msg, opts) => {
          sentMessages.push({ msg, opts });
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: (ctx) =>
          ctx?.sessionManager?.getSessionId?.() ?? "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => ".trellis/tasks/12-03-demo",
      },
      fake.deps,
    );

    let aIsIdle = true;
    let editorDraft = "";
    const ctxA: PiContextMock = {
      cwd: root,
      isIdle: () => aIsIdle,
      hasPendingMessages: () => false,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      sessionManager: {
        getSessionId: () => "sess-a",
        getEntries: () => entries,
      },
      ui: {
        getEditorText: () => editorDraft,
        notify: () => undefined,
      },
    };

    // 1. A dispatches review round 1 (must NOT pass --fork; B gets restricted write, no trellis_pane)
    const reviewRes = await tool?.execute("c1", { action: "review" }, undefined, undefined, ctxA);
    expect(reviewRes?.isError).toBeUndefined();
    expect(reviewRes?.content[0]?.text).toContain("第 1 轮方案评审");
    const reviewOpenCall = fake.calls.find(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
    );
    const reviewOpenPayload = JSON.parse(reviewOpenCall?.args[2] ?? "{}") as {
      argv: string[];
    };
    expect(reviewOpenPayload.argv).not.toContain("--fork");
    expect(reviewOpenPayload.argv[reviewOpenPayload.argv.indexOf("--tools") + 1]).toBe(
      "read,find,grep,ls,write",
    );

    // Focus was restored to A after opening B
    const focusCall = fake.calls.find(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.focus",
    );
    expect(JSON.parse(focusCall?.args[2] ?? "{}")).toEqual({
      pane: "pane-parent-a",
    });

    const state = mod.loadTaskState(root, "12-03-demo");
    expect(state?.reviewPane?.model).toBe("magpie/zhipu/glm-5.4");
    expect(state?.pendingRound).toBe(1);
    const childSessionId = state?.reviewPane?.sessionId ?? "";
    const childTerminalId = state?.reviewPane?.terminalId ?? "";

    // 2. Duplicate dispatch while pending returns existing run without opening another pane
    const openCountBefore = fake.calls.filter(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
    ).length;
    const dupRes = await tool?.execute("c2", { action: "review" }, undefined, undefined, ctxA);
    expect(dupRes?.content[0]?.text).toContain("仍在进行中");
    const openCountAfter = fake.calls.filter(
      (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
    ).length;
    expect(openCountAfter).toBe(openCountBefore);

    // 3. Child B tool_call guard blocks bash/edit/trellis_pane and writes outside round-1.md
    const ctxB: PiContextMock = {
      cwd: root,
      model: { provider: "magpie", id: "zhipu/glm-5.4" },
      sessionManager: { getSessionId: () => childSessionId },
    };
    const toolCallHook = handlers.get("tool_call");
    expect(
      toolCallHook?.({ toolName: "bash", input: { command: "rm -rf ." } }, ctxB),
    ).toMatchObject({ block: true });
    expect(
      toolCallHook?.({ toolName: "edit", input: {} }, ctxB),
    ).toMatchObject({ block: true });
    expect(
      toolCallHook?.(
        { toolName: "trellis_pane", input: { action: "close" } },
        ctxB,
      ),
    ).toMatchObject({ block: true });
    expect(
      toolCallHook?.(
        { toolName: "write", input: { path: ".trellis/tasks/12-03-demo/prd.md", content: "hack" } },
        ctxB,
      ),
    ).toMatchObject({ block: true });
    const wrongReportBlock = toolCallHook?.(
      {
        toolName: "write",
        input: { path: ".trellis/tasks/12-03-demo/plan-review/wrong.md", content: "x" },
      },
      ctxB,
    ) as { block?: boolean; reason?: string } | undefined;
    expect(wrongReportBlock?.block).toBe(true);
    expect(wrongReportBlock?.reason).toContain(".trellis/tasks/12-03-demo/plan-review/round-1.md");
    expect(
      toolCallHook?.({ toolName: "read", input: { path: "prd.md" } }, ctxB),
    ).toBeUndefined();
    expect(
      toolCallHook?.(
        {
          toolName: "write",
          input: { path: ".trellis/tasks/12-03-demo/plan-review/round-1.md", content: "# Review" },
        },
        ctxB,
      ),
    ).toBeUndefined();
    const reportPath = join(
      root,
      ".trellis",
      "tasks",
      "12-03-demo",
      "plan-review",
      "round-1.md",
    );
    expect(
      toolCallHook?.(
        {
          toolName: "write",
          input: { path: reportPath, content: "# Review" },
        },
        ctxB,
      ),
    ).toBeUndefined();

    // 4. B writes round-1.md directly; while B is still working, A defers wakeup until B finishes
    mkdirSync(join(root, ".trellis", "tasks", "12-03-demo", "plan-review"), {
      recursive: true,
    });
    writeFileSync(
      reportPath,
      "# Plan Review — Round 1\n\n- **Blocking Issues**: YES\n\n### R1-1 [BLOCKING] 缺少回退步骤\n",
      "utf8",
    );
    expect(existsSync(reportPath)).toBe(true);
    expect(readFileSync(reportPath, "utf8")).toContain("### R1-1 [BLOCKING]");

    const childPaneState = fake.panes.get(childTerminalId);
    expect(childPaneState).toBeDefined();
    if (childPaneState) childPaneState.status = "working";
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(0);

    if (childPaneState) childPaneState.status = "done";

    // Verify pane.close was NEVER called!
    expect(
      fake.calls.some(
        (c) => c.file === "herdr-app" && c.args[1] === "pane.close",
      ),
    ).toBe(false);

    // 5. A-side wake-up respects busy / draft / blocked gates
    aIsIdle = false;
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(0);

    aIsIdle = true;
    editorDraft = "user typing draft...";
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(0);

    editorDraft = "";
    fake.setParentState("blocked");
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(0);

    // 6. All gates pass -> wakes A once and persists delivery entry, STILL keeps B open
    fake.setParentState("idle");
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.msg.customType).toBe("trellis-plan-review-ready");
    expect(sentMessages[0]?.opts).toEqual({ triggerTurn: true });
    expect(entries).toHaveLength(1);
    expect(
      fake.calls.some(
        (c) => c.file === "herdr-app" && c.args[1] === "pane.close",
      ),
    ).toBe(false);

    // 7. Calling checkPendingDeliveries again (even if state were re-armed) deduplicates via session entry
    const reloaded = mod.loadTaskState(root, "12-03-demo");
    expect(reloaded?.pendingRound).toBeUndefined();
    expect(reloaded?.lastDeliveredRound).toBe(1);
    handle.checkPendingDeliveries(ctxA);
    expect(sentMessages).toHaveLength(1);

    // 8. Round 2 reuses the live B pane instead of splitting another pane
    const round2Res = await tool?.execute(
      "c5",
      { action: "review", focusNote: "复核 R1-1" },
      undefined,
      undefined,
      ctxA,
    );
    expect(round2Res?.isError).toBeUndefined();
    expect(round2Res?.content[0]?.text).toContain("第 2 轮方案评审（复用 pane）");
    expect(
      fake.calls.filter(
        (c) => c.file === "herdr-app" && c.args[1] === "pane.split",
      ),
    ).toHaveLength(1);

    handle.stopWatcher();
  });

  it("explicit cleanup closes only owned idle panes, protects A and working panes", async () => {
    const mod = loadHerdrModule(getHerdrExtensionTemplate());
    const root = createTestRepo("12-03-demo");
    const fake = createFakeHerdrEnv();

    let tool: RegisteredTool | undefined;
    const commands = new Map<string, RegisteredCommand>();
    const handle = mod.registerHerdrPane(
      {
        registerTool: (t) => {
          tool = t as RegisteredTool;
        },
        registerCommand: (name, opts) => {
          commands.set(name, opts);
        },
      },
      {
        resolveRoot: () => root,
        getKey: () => "pi_sess-a",
        currentSessionId: () => "sess-a",
        parseAgentFM: simpleParseAgentFM,
        readActiveTaskRel: () => ".trellis/tasks/12-03-demo",
      },
      fake.deps,
    );

    const ctxA: PiContextMock = {
      cwd: root,
      model: { provider: "magpie", id: "agy-cli/gemini-4-carbon" },
      sessionManager: { getSessionId: () => "sess-a" },
      ui: { notify: () => undefined },
    };

    // Open 1 review pane (tchild1 / pane-child-1) and 1 ask pane (tchild2 / pane-child-2)
    await tool?.execute("c1", { action: "review" }, undefined, undefined, ctxA);
    await commands.get("trellis-ask")?.handler("问题 1", ctxA);

    // Refuses to close parent A pane or unknown pane
    const closeParent = await tool?.execute(
      "c2",
      { action: "close", target: "pane-parent-a" },
      undefined,
      undefined,
      ctxA,
    );
    expect(closeParent?.isError).toBe(true);
    const closeForeign = await tool?.execute(
      "c3",
      { action: "close", target: "pane-other-task" },
      undefined,
      undefined,
      ctxA,
    );
    expect(closeForeign?.isError).toBe(true);

    // Mark ask pane as working -> cleanup must preserve it and only close idle review pane
    const askPane = fake.panes.get("tchild2");
    if (askPane) askPane.status = "working";

    const cleanup1 = await tool?.execute(
      "c4",
      { action: "cleanup" },
      undefined,
      undefined,
      ctxA,
    );
    expect(cleanup1?.isError).toBeUndefined();
    expect(cleanup1?.content[0]?.text).toContain("已关闭 1 个，保留 1 个");
    expect(fake.panes.get("tchild1")?.live).toBe(false);
    expect(fake.panes.get("tchild2")?.live).toBe(true);

    // Once ask pane finishes (done), second cleanup closes it and removes state file
    if (askPane) askPane.status = "done";
    const cleanup2 = await tool?.execute(
      "c5",
      { action: "cleanup" },
      undefined,
      undefined,
      ctxA,
    );
    expect(cleanup2?.content[0]?.text).toContain("已关闭 1 个，保留 0 个");
    expect(fake.panes.get("tchild2")?.live).toBe(false);
    expect(mod.loadTaskState(root, "12-03-demo")).toBeNull();

    handle.stopWatcher();
  });
});
