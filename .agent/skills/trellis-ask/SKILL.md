---
name: trellis-ask
description: Open a native fork of this Antigravity conversation in a dedicated read-only pane for follow-up questions. Invoke without arguments.
---

Run `/trellis-ask` with no arguments, then type your questions in the new pane.
The native Trellis hook opens the pane and stops the parent before calling its model.
The parent retains the command entry; questions, answers and follow-ups remain in the fork.

If these instructions reach the parent model, the native hook is missing or failed.
Only report that the hook needs to be checked. Do not answer questions, run shell commands,
open panes yourself, or substitute a recent conversation for the current one.
