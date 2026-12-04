import { readFileSync } from "node:fs";
import { AI_TOOLS } from "../types/ai-tools.js";
import { collectBothTemplates } from "./shared.js";

/**
 * The Antigravity file set — written at init and diffed by `trellis update`.
 * - workflows/ — start + finish-work as slash commands
 * - hooks + trellis-ask — 原生 CLI 分支问答入口及只读权限边界
 */
export function collectAntigravityTemplates(): Map<string, string> {
  const files = collectBothTemplates(
    AI_TOOLS.antigravity.templateContext,
    (n) => `.agent/workflows/${n}.md`,
    ".agent/skills",
  );
  files.set(
    ".agent/hooks/trellis-herdr.cjs",
    readFileSync(
      new URL(
        "../templates/antigravity/trellis-herdr.cjs.txt",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  files.set(
    ".agent/hooks.json",
    JSON.stringify(
      {
        "trellis-herdr": {
          SessionStart: [
            {
              type: "command",
              command: "node hooks/trellis-herdr.cjs",
              timeout: 60,
            },
          ],
          PreInvocation: [
            {
              type: "command",
              command: "node hooks/trellis-herdr.cjs",
              timeout: 60,
            },
          ],
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: "node hooks/trellis-herdr.cjs",
                  timeout: 10,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ) + "\n",
  );
  files.set(
    ".agent/skills/trellis-ask/SKILL.md",
    `---
name: trellis-ask
description: Open a native fork of this Antigravity conversation in a dedicated read-only pane for follow-up questions. Invoke without arguments.
---

Run \`/trellis-ask\` with no arguments, then type your questions in the new pane.
The native Trellis hook opens the pane and stops the parent before calling its model.
The parent retains the command entry; questions, answers and follow-ups remain in the fork.

If these instructions reach the parent model, the native hook is missing or failed.
Only report that the hook needs to be checked. Do not answer questions, run shell commands,
open panes yourself, or substitute a recent conversation for the current one.
`,
  );
  return files;
}
