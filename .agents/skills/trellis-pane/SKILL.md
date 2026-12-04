---
name: trellis-pane
description: Inspect, resume, close, or clean up Herdr panes managed by Trellis plan review and /trellis-ask.
---

Run `/trellis-pane status [task] | resume [task] | close <pane|terminal> | cleanup [task]` (handled natively by the Trellis hook without invoking the main model), or execute:

`node .agents/hooks/trellis-herdr.cjs <status|resume|close|cleanup> [arg]`

- `status`: inspect review/Q&A panes, report status, and delivery diagnostics.
- `resume`: re-check all safety gates and wake A for an undelivered or failed review round.
- `close`: close a single managed pane while preserving reports and session history.
- `cleanup`: close idle managed panes for completed/archived or specified tasks without touching A or busy panes.
