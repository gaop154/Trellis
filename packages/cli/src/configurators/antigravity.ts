import { readFileSync } from "node:fs";
import { AI_TOOLS } from "../types/ai-tools.js";
import { collectBothTemplates } from "./shared.js";

/**
 * The Antigravity file set — written at init and diffed by `trellis update`.
 * - workflows/ — start + finish-work as slash commands
 * - agents/ — independent cross-model plan reviewer configuration
 * - hooks + skills — 原生 CLI 分支问答、双后端方案评审自动回传及 pane 管理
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
    ".agent/agents/trellis-plan-review.md",
    readFileSync(
      new URL(
        "../templates/antigravity/trellis-plan-review.md",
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
  files.set(
    ".agent/skills/trellis-plan-review/SKILL.md",
    `---
name: trellis-plan-review
description: Dispatch an independent cross-model plan review into a dedicated Herdr pane (supports both Pi and Antigravity backends) with automatic wakeup back to this main session.
---

Use this skill during planning before final human review, or invoke \`/trellis-plan-review [--backend pi|agy] [--model <id>] [--launcher <bin>] [--task <name>] [note]\` manually.

## Main Session Workflow

1. Configure your default reviewer backend and model in \`.agent/agents/trellis-plan-review.md\` (for example \`backend: pi\`, \`model: business-gpt/gpt-6.1-sol\`, or \`backend: agy\`).
2. After completing the draft planning files (\`prd.md\`, \`design.md\`, \`implement.md\`), run:
   \`node .agent/hooks/trellis-herdr.cjs review --task <task-name>\`
   Then **end your turn immediately** without polling.
3. When the reviewer finishes writing \`<task>/plan-review/round-<n>.md\`, the background watcher wakes this session with \`<trellis-plan-review-ready>\`.
4. Read the report, verify every finding against actual code/specs, write \`<task>/plan-review/resolution-<n>.md\`, and revise the planning documents.
5. If verified blocking issues remain and \`round < maxRounds\`, run \`node .agent/hooks/trellis-herdr.cjs review --task <task-name>\` again for re-review; otherwise stop in \`planning\` and present the summary for final human review. Never auto-run \`task.py start\`.
6. Reviewer and Q&A child panes must ignore these dispatch instructions.
`,
  );
  files.set(
    ".agent/skills/trellis-pane/SKILL.md",
    `---
name: trellis-pane
description: Inspect, resume, close, or clean up Herdr panes managed by Trellis plan review and /trellis-ask.
---

Run \`/trellis-pane status [task] | resume [task] | close <pane|terminal> | cleanup [task]\` (handled natively by the Trellis hook without invoking the main model), or execute:

\`node .agent/hooks/trellis-herdr.cjs <status|resume|close|cleanup> [arg]\`

- \`status\`: inspect review/Q&A panes, report status, and delivery diagnostics.
- \`resume\`: re-check all safety gates and wake A for an undelivered or failed review round.
- \`close\`: close a single managed pane while preserving reports and session history.
- \`cleanup\`: close idle managed panes for completed/archived or specified tasks without touching A or busy panes.
`,
  );
  return files;
}
