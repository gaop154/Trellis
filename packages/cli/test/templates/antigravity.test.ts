import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  collectPlatformTemplates,
  configurePlatform,
  getConfiguredPlatforms,
} from "../../src/configurators/index.js";
import {
  classifyLegacyAntigravityDir,
  mergeAntigravityHooksJson,
} from "../../src/configurators/antigravity.js";
import { AI_TOOLS } from "../../src/types/ai-tools.js";
import {
  resetResolvedPythonCommand,
  setResolvedPythonCommand,
} from "../../src/configurators/shared.js";
import {
  setWriteMode,
  startRecordingWrites,
  stopRecordingWrites,
} from "../../src/utils/file-writer.js";
import { initializeHashes, computeHash } from "../../src/utils/template-hash.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const TEMPLATE_SCRIPTS_ROOT = path.join(
  REPO_ROOT,
  "packages",
  "cli",
  "src",
  "templates",
  "trellis",
  "scripts",
);

function getPythonBin(): string {
  for (const bin of process.platform === "win32"
    ? ["python", "python3"]
    : ["python3", "python"]) {
    try {
      execFileSync(bin, ["--version"], { stdio: "pipe" });
      return bin;
    } catch {
      // try next candidate
    }
  }
  throw new Error("Python 3 interpreter not found for hook tests");
}

function runPython(
  scriptPath: string,
  options: { cwd: string; input?: string; env?: Record<string, string> },
): string {
  const python = getPythonBin();
  return execFileSync(python, [scriptPath], {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf-8",
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      ...options.env,
    },
  });
}

describe("Antigravity CLI templates and configurator", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-"));
    setWriteMode("force");
    resetResolvedPythonCommand();
  });

  afterEach(() => {
    stopRecordingWrites();
    setWriteMode("ask");
    resetResolvedPythonCommand();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers Antigravity with private .agents/hooks ownership and shared .agents/skills", () => {
    const tool = AI_TOOLS.antigravity;
    expect(tool.configDir).toBe(".agents/hooks");
    expect(tool.supportsAgentSkills).toBe(true);
    expect(tool.extraManagedPaths).toContain(".agents/agents");
    expect(tool.extraManagedPaths).toContain(".agents/hooks.json");
    expect(tool.hasPythonHooks).toBe(true);
    expect(tool.templateContext.agentCapable).toBe(true);
    expect(tool.templateContext.hasHooks).toBe(true);
  });

  it("generates entity skills, native agents, native hook script, and Trellis hooks.json", () => {
    const files = collectPlatformTemplates("antigravity");
    expect(files).toBeInstanceOf(Map);
    if (!files) return;

    // Shared workflow + bundled skills under .agents/skills/
    expect(files.has(".agents/skills/trellis-before-dev/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-brainstorm/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-check/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-break-loop/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-update-spec/SKILL.md")).toBe(true);
    expect(
      files.has(
        ".agents/skills/trellis-meta/references/local-architecture/overview.md",
      ),
    ).toBe(true);

    // Command skills avoid clobbering Codex's shared trellis-continue/finish-work
    expect(
      files.has(".agents/skills/trellis-antigravity-continue/SKILL.md"),
    ).toBe(true);
    expect(
      files.has(".agents/skills/trellis-antigravity-finish-work/SKILL.md"),
    ).toBe(true);
    expect(files.has(".agents/skills/trellis-continue/SKILL.md")).toBe(false);
    expect(files.has(".agents/skills/trellis-finish-work/SKILL.md")).toBe(
      false,
    );
    expect(files.has(".agents/skills/trellis-start/SKILL.md")).toBe(false);
    expect(
      files.get(".agents/skills/trellis-antigravity-continue/SKILL.md"),
    ).toContain("--platform antigravity");

    // Native agents with real Antigravity CLI tool names and model: inherit
    for (const agentName of [
      "trellis-implement",
      "trellis-check",
      "trellis-research",
    ]) {
      const content = files.get(`.agents/agents/${agentName}.md`);
      expect(content, `missing ${agentName}`).toBeDefined();
      expect(content).toContain(`name: ${agentName}`);
      expect(content).toContain("model: inherit");
      expect(content).toContain("- read_file");
      expect(content).toContain("- write_file");
      expect(content).toContain("- run_command");
      expect(content).not.toMatch(/view_file|write_to_file/);
    }
    expect(files.get(".agents/agents/trellis-implement.md")).toContain(
      "- edit_file",
    );
    expect(files.get(".agents/agents/trellis-implement.md")).toContain(
      "Required: Load Trellis Context First",
    );
    expect(files.get(".agents/agents/trellis-check.md")).toContain(
      "- edit_file",
    );
    expect(files.get(".agents/agents/trellis-check.md")).toContain(
      "Required: Load Trellis Context First",
    );
    expect(files.get(".agents/agents/trellis-research.md")).not.toContain(
      "Required: Load Trellis Context First",
    );

    // Native hook script and hooks.json group
    expect(files.has(".agents/hooks/trellis-antigravity.py")).toBe(true);
    expect(files.has(".agents/hooks/trellis-herdr.cjs")).toBe(true);
    expect(files.has(".agents/agents/trellis-plan-review.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-ask/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-plan-review/SKILL.md")).toBe(true);
    expect(files.has(".agents/skills/trellis-pane/SKILL.md")).toBe(true);
    const hooksRaw = files.get(".agents/hooks.json");
    expect(hooksRaw).toBeDefined();
    if (!hooksRaw) return;
    const hooksJson = JSON.parse(hooksRaw);
    expect(Object.keys(hooksJson)).toEqual(["trellis", "trellis-herdr"]);
    expect(hooksJson.trellis.SessionStart).toHaveLength(1);
    expect(hooksJson.trellis.PreInvocation).toHaveLength(1);
    expect(hooksJson.trellis.PreToolUse).toHaveLength(1);
    expect(hooksJson.trellis.PreToolUse[0].matcher).toBe("run_command");
    expect(hooksJson.trellis.SessionStart[0].command).toContain(
      "trellis-antigravity.py",
    );
    expect(hooksJson["trellis-herdr"].PreInvocation[0].command).toBe(
      "node hooks/trellis-herdr.cjs",
    );
  });

  it("keeps every overlapping .agents/skills/ file byte-identical with Codex and Pi", () => {
    const agyFiles = collectPlatformTemplates("antigravity");
    const codexFiles = collectPlatformTemplates("codex");
    const piFiles = collectPlatformTemplates("pi");
    expect(agyFiles).toBeInstanceOf(Map);
    expect(codexFiles).toBeInstanceOf(Map);
    expect(piFiles).toBeInstanceOf(Map);
    if (!agyFiles || !codexFiles || !piFiles) return;

    let codexOverlap = 0;
    for (const [relPath, agyContent] of agyFiles) {
      if (!relPath.startsWith(".agents/skills/")) continue;
      if (codexFiles.has(relPath)) {
        codexOverlap++;
        expect(agyContent, `Codex drift on ${relPath}`).toBe(
          codexFiles.get(relPath),
        );
      }
      if (piFiles.has(relPath)) {
        expect(agyContent, `Pi drift on ${relPath}`).toBe(piFiles.get(relPath));
      }
    }
    expect(codexOverlap).toBeGreaterThanOrEqual(5);
  });

  it("does not detect Antigravity from shared .agents/skills/ alone", async () => {
    // Configure Pi (which writes .agents/skills/) without Antigravity
    const written = startRecordingWrites(tmpDir);
    try {
      await configurePlatform("pi", tmpDir);
    } finally {
      stopRecordingWrites();
    }
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    initializeHashes(tmpDir, { trackedPaths: written });

    const detected = getConfiguredPlatforms(tmpDir);
    expect(detected.has("pi")).toBe(true);
    expect(detected.has("antigravity")).toBe(false);
  });

  it("merges .agents/hooks.json replacing only the trellis group while preserving user hooks and unknown keys", async () => {
    const hooksPath = path.join(tmpDir, ".agents", "hooks.json");
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    const existing = {
      $schema: "https://example.invalid/custom-schema",
      "user-linter": {
        PostToolUse: [
          {
            matcher: "edit_file",
            hooks: [{ type: "command", command: "npm run lint" }],
          },
        ],
      },
      trellis: {
        SessionStart: [{ type: "command", command: "old-command" }],
      },
    };
    fs.writeFileSync(hooksPath, `${JSON.stringify(existing, null, 2)}\n`);

    await configurePlatform("antigravity", tmpDir);
    const afterFirst = fs.readFileSync(hooksPath, "utf-8");
    const parsed = JSON.parse(afterFirst);

    expect(parsed.$schema).toBe("https://example.invalid/custom-schema");
    expect(parsed["user-linter"]).toEqual(existing["user-linter"]);
    expect(parsed.trellis.SessionStart[0].command).toContain(
      "trellis-antigravity.py",
    );
    expect(parsed["trellis-herdr"].PreToolUse[0].hooks[0].command).toBe(
      "node hooks/trellis-herdr.cjs",
    );

    // Byte-stable when merged again with the same map
    const map = collectPlatformTemplates("antigravity");
    expect(map).toBeInstanceOf(Map);
    if (!map) return;
    mergeAntigravityHooksJson(tmpDir, map);
    expect(map.get(".agents/hooks.json")).toBe(afterFirst);
  });

  it("classifies legacy .agent files into official, modified, and unknown without deleting user files", () => {
    const legacyWfDir = path.join(tmpDir, ".agent", "workflows");
    const legacySkillDir = path.join(
      tmpDir,
      ".agent",
      "skills",
      "trellis-check",
    );
    const userSkillDir = path.join(tmpDir, ".agent", "skills", "my-custom");
    fs.mkdirSync(legacyWfDir, { recursive: true });
    fs.mkdirSync(legacySkillDir, { recursive: true });
    fs.mkdirSync(userSkillDir, { recursive: true });

    const officialContent = "# Continue Current Task\noriginal";
    const modifiedContent = "# Finish Work\nuser edited content";
    const unknownContent = "# My custom skill";

    fs.writeFileSync(path.join(legacyWfDir, "continue.md"), officialContent);
    fs.writeFileSync(path.join(legacyWfDir, "finish-work.md"), modifiedContent);
    fs.writeFileSync(path.join(legacySkillDir, "SKILL.md"), "# custom check");
    fs.writeFileSync(path.join(userSkillDir, "SKILL.md"), unknownContent);

    const hashes: Record<string, string> = {
      ".agent/workflows/continue.md": computeHash(officialContent),
      ".agent/workflows/finish-work.md": computeHash("# Finish Work\noriginal"),
      ".agent/skills/trellis-check/SKILL.md": computeHash("# original check"),
    };

    const report = classifyLegacyAntigravityDir(tmpDir, hashes);
    expect(report.official).toContain(".agent/workflows/continue.md");
    expect(report.modified).toContain(".agent/workflows/finish-work.md");
    expect(report.modified).toContain(".agent/skills/trellis-check/SKILL.md");
    expect(report.unknown).toContain(".agent/skills/my-custom/SKILL.md");
    expect(report.hasConflicts).toBe(true);

    // Classification is strictly read-only
    expect(fs.existsSync(path.join(userSkillDir, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(legacyWfDir, "finish-work.md"))).toBe(true);
  });

  it("runs native Python hook with 1.5.23 payloads: SessionStart, PreInvocation dedupe/inline/isolation, and PreToolUse shell ticket", async () => {
    setResolvedPythonCommand("python3");
    await configurePlatform("antigravity", tmpDir);

    // Seed minimal .trellis runtime scripts + workflow.md + active task
    const scriptsDest = path.join(tmpDir, ".trellis", "scripts");
    fs.cpSync(TEMPLATE_SCRIPTS_ROOT, scriptsDest, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\ninitialized_at=2026-12-04T00:00:00Z\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      [
        "## Phase Index",
        "[workflow-state:no_task]",
        "No task body",
        "[/workflow-state:no_task]",
        "[workflow-state:in_progress]",
        "Subagent in_progress body",
        "[/workflow-state:in_progress]",
        "[workflow-state:in_progress-inline]",
        "Inline in_progress body",
        "[/workflow-state:in_progress-inline]",
        "## End",
      ].join("\n"),
    );

    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-04-demo");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "demo", title: "Demo Task", status: "in_progress" }),
    );

    // Bind active task to conv-a only (conv-b has no task)
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "antigravity_conv-a.json"),
      JSON.stringify({
        current_task: ".trellis/tasks/12-04-demo",
        context_key: "antigravity_conv-a",
      }),
    );

    const hookScript = path.join(
      tmpDir,
      ".agents",
      "hooks",
      "trellis-antigravity.py",
    );
    const transcriptA = path.join(tmpDir, "transcript_a.jsonl");
    fs.writeFileSync(
      transcriptA,
      `${JSON.stringify({
        step_index: 1,
        source: "user",
        type: "user_input",
        status: "done",
        content: "continue",
      })}\n`,
    );

    // 1. SessionStart emits injectSteps -> systemMessage.systemMessage
    const ssOut = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: "conv-a",
          rootConversationId: "conv-a",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptA,
        }),
      }),
    );
    expect(Array.isArray(ssOut.injectSteps)).toBe(true);
    expect(ssOut.injectSteps[0].systemMessage.systemMessage).toContain(
      "Demo Task",
    );

    // 2. PreInvocation first call injects inline breadcrumb
    const pre1 = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          rootConversationId: "conv-a",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptA,
          invocationNum: 1,
          lastUserInput: "continue",
        }),
      }),
    );
    expect(pre1.injectSteps[0].systemMessage.systemMessage).toContain(
      "Inline in_progress body",
    );

    // 3. Same user turn (same step_index=1, invocationNum=2) dedupes -> {}
    const pre2 = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          rootConversationId: "conv-a",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptA,
          invocationNum: 2,
          lastUserInput: "continue",
        }),
      }),
    );
    expect(pre2).toEqual({});

    // 4. New turn with IDENTICAL user text ("continue") but new step_index=4 injects again
    fs.appendFileSync(
      transcriptA,
      `${JSON.stringify({
        step_index: 4,
        source: "user",
        type: "user_input",
        status: "done",
        content: "continue",
      })}\n`,
    );
    const pre3 = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          rootConversationId: "conv-a",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptA,
          invocationNum: 3,
          lastUserInput: "continue",
        }),
      }),
    );
    expect(pre3.injectSteps[0].systemMessage.systemMessage).toContain(
      "Inline in_progress body",
    );

    // 5. Partial/truncated trailing line does NOT advance dedupe cursor
    fs.appendFileSync(transcriptA, '{"step_index": 7, "source": "user"');
    const prePartial = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-a",
          rootConversationId: "conv-a",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptA,
          invocationNum: 4,
          lastUserInput: "continue",
        }),
      }),
    );
    expect(prePartial).toEqual({});

    // 6. Session isolation: conv-b gets no_task breadcrumb, not conv-a's task
    const transcriptB = path.join(tmpDir, "transcript_b.jsonl");
    fs.writeFileSync(
      transcriptB,
      `${JSON.stringify({
        step_index: 1,
        source: "user",
        type: "user_input",
        status: "done",
        content: "hello",
      })}\n`,
    );
    const preB = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-b",
          rootConversationId: "conv-b",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          transcriptPath: transcriptB,
          invocationNum: 1,
          lastUserInput: "hello",
        }),
      }),
    );
    expect(preB.injectSteps[0].systemMessage.systemMessage).toContain(
      "No task body",
    );

    // 7. PreToolUse for run_command invoking task.py writes shell ticket and emits explicit allow
    //    (Antigravity CLI 1.5.23 treats PreToolUse `{}` as deny; `allow` delegates to host policy)
    const preToolOut = JSON.parse(
      runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-b",
          rootConversationId: "conv-b",
          cwd: tmpDir,
          workspacePaths: [tmpDir],
          toolCall: {
            id: "call_1",
            name: "run_command",
            args: {
              CommandLine: "python ./.trellis/scripts/task.py start 12-04-demo",
            },
          },
        }),
      }),
    );
    expect(preToolOut).toEqual({ decision: "allow" });
    const ticketDir = path.join(
      tmpDir,
      ".trellis",
      ".runtime",
      "shell-tickets",
    );
    const tickets = fs.readdirSync(ticketDir);
    expect(tickets.length).toBeGreaterThan(0);
    const ticket = JSON.parse(
      fs.readFileSync(path.join(ticketDir, tickets[0]), "utf-8"),
    );
    expect(ticket.context_key).toBe("antigravity_conv-b");
  });

  it("Python cli_adapter detects Antigravity by Trellis hooks, not bare .agents/skills, and defaults inline", () => {
    const python = getPythonBin();
    const probe = [
      "import json, sys",
      "from pathlib import Path",
      `sys.path.insert(0, ${JSON.stringify(TEMPLATE_SCRIPTS_ROOT)})`,
      "from common.cli_adapter import CLIAdapter, detect_platform",
      "from common.workflow_phase import resolve_effective_platform",
      "root = Path(sys.argv[1])",
      "r1 = detect_platform(root)",
      "(root / '.agents' / 'skills' / 'trellis-check').mkdir(parents=True, exist_ok=True)",
      "(root / '.agents' / 'skills' / 'trellis-check' / 'SKILL.md').write_text('# check', encoding='utf-8')",
      "r2 = detect_platform(root)",
      "(root / '.agents' / 'hooks').mkdir(parents=True, exist_ok=True)",
      "(root / '.agents' / 'hooks' / 'trellis-antigravity.py').write_text('# hook', encoding='utf-8')",
      "r3 = detect_platform(root)",
      "adapter = CLIAdapter('antigravity')",
      "print(json.dumps({",
      "  'empty': r1,",
      "  'skills_only': r2,",
      "  'with_hooks': r3,",
      "  'config_dir': adapter.config_dir_name,",
      "  'cli_name': adapter.cli_name,",
      "  'continue_cmd': adapter.get_trellis_command_path('continue'),",
      "  'effective': resolve_effective_platform('antigravity', {}),",
      "  'effective_auto': resolve_effective_platform('antigravity', {'antigravity': {'dispatch_mode': 'auto'}}),",
      "  'effective_invalid': resolve_effective_platform('antigravity', {'antigravity': {'dispatch_mode': 'bogus'}}),",
      "}))",
    ].join("\n");

    const out = execFileSync(python, ["-c", probe, tmpDir], {
      encoding: "utf-8",
    });
    const parsed = JSON.parse(out);
    expect(parsed.skills_only).not.toBe("antigravity");
    expect(parsed.with_hooks).toBe("antigravity");
    expect(parsed.config_dir).toBe(".agents");
    expect(parsed.cli_name).toBe("agy");
    expect(parsed.continue_cmd).toBe(
      ".agents/skills/trellis-antigravity-continue/SKILL.md",
    );
    expect(parsed.effective).toBe("antigravity-inline");
    expect(parsed.effective_auto).toBe("antigravity-sub-agent");
    expect(parsed.effective_invalid).toBe("antigravity-inline");
  });

  it("skips main-session Python hook injection for Herdr-managed child panes", async () => {
    await configurePlatform("antigravity", tmpDir);
    fs.mkdirSync(path.join(tmpDir, ".trellis", ".runtime", "herdr", "antigravity"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".runtime", "herdr", "antigravity", "child-herdr-1.json"),
      JSON.stringify({ version: 1, role: "plan-review", sessionId: "child-herdr-1" }),
    );
    const hookScript = path.join(tmpDir, ".agents", "hooks", "trellis-antigravity.py");
    for (const hookEventName of ["SessionStart", "PreInvocation", "PreToolUse"]) {
      const out = runPython(hookScript, {
        cwd: tmpDir,
        input: JSON.stringify({
          hookEventName,
          conversationId: "child-herdr-1",
          rootConversationId: "child-herdr-1",
          cwd: tmpDir,
          lastUserInput: "review plan",
          ...(hookEventName === "PreToolUse" ? { toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } } : {}),
        }),
      });
      expect(JSON.parse(out)).toEqual(
        hookEventName === "PreToolUse" ? { decision: "allow" } : {},
      );
    }
  });
});
