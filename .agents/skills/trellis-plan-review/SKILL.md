---
name: trellis-plan-review
description: Dispatch an independent cross-model plan review into a dedicated Herdr pane (supports both Pi and Antigravity backends) with automatic wakeup back to this main session.
---

Use this skill during planning before final human review, or invoke `/trellis-plan-review [--backend pi|agy] [--model <id>] [--launcher <bin>] [--task <name>] [note]` manually.

## Main Session Workflow

1. Configure your default reviewer backend and model in `.agents/agents/trellis-plan-review.md` (for example `backend: pi`, `model: business-gpt/gpt-6.1-sol`, or `backend: agy`).
2. After completing the draft planning files (`prd.md`, `design.md`, `implement.md`), run:
   `node .agents/hooks/trellis-herdr.cjs review --task <task-name>`
   Then **end your turn immediately** without polling.
3. When the reviewer finishes writing `<task>/plan-review/round-<n>.md`, the background watcher wakes this session with `<trellis-plan-review-ready>`.
4. Read the report, verify every finding against actual code/specs, write `<task>/plan-review/resolution-<n>.md`, and revise the planning documents.
5. If verified blocking issues remain and `round < maxRounds`, run `node .agents/hooks/trellis-herdr.cjs review --task <task-name>` again for re-review; otherwise stop in `planning` and present the summary for final human review. Never auto-run `task.py start`.
6. Reviewer and Q&A child panes must ignore these dispatch instructions.
