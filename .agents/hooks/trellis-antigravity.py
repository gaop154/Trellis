#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Trellis native Antigravity CLI hook (1.5.23 protocol).

Handles SessionStart, PreInvocation, and PreToolUse (run_command) using
Antigravity CLI's verified JSON stdin/stdout contract:
- SessionStart: emits ``injectSteps`` with nested ``systemMessage`` carrying
  compact Trellis session context.
- PreInvocation: emits compact inline ``<workflow-state>`` breadcrumb once per
  complete user turn (deduplicated by stable ``step_index`` in
  ``transcriptPath``; identical user text on a later turn still injects; errors
  never advance the dedupe cursor).
- PreToolUse (run_command): writes a short-lived shell ticket for
  ``task.py start/current/finish`` so CLI commands inherit the Antigravity
  conversation identity, and returns ``{}`` without overriding permissions.
"""
from __future__ import annotations

import warnings
warnings.filterwarnings("ignore")

import hashlib
import json
import os
import queue
import re
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

if sys.platform.startswith("win"):
    import io as _io
    for _stream_name in ("stdin", "stdout", "stderr"):
        _stream = getattr(sys, _stream_name, None)
        if _stream is None:
            continue
        if hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            except Exception:
                pass
        elif hasattr(_stream, "detach"):
            try:
                setattr(
                    sys,
                    _stream_name,
                    _io.TextIOWrapper(_stream.detach(), encoding="utf-8", errors="replace"),
                )
            except Exception:
                pass


DIR_WORKFLOW = ".trellis"
DIR_RUNTIME = ".runtime"
DIR_HOOK_STATE = "antigravity-hooks"
DIR_SHELL_TICKETS = "shell-tickets"
SESSION_SUBCOMMANDS = {"start", "current", "finish"}
TICKET_TTL_SECONDS = 30
DEFAULT_SKIP_KEYWORD = "no-trellis"

_TAG_RE = re.compile(
    r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n(.*?)\n\s*\[/workflow-state:\1\]",
    re.DOTALL,
)

_FIRST_REPLY_NOTICE_HEAD = """<first-reply-notice>
On the first visible assistant reply in this session, briefly acknowledge that Trellis SessionStart context loaded."""

_FIRST_REPLY_NOTICE_TAIL = """Choose the acknowledgment language in this order:
1. Use the language of the user's current request (the user message that triggered this reply).
2. If that request has no clear natural language, use an explicitly established project communication language.
3. If neither provides a language, output the language-neutral fallback exactly: `Trellis SessionStart ✓`.
Continue directly with the user's request after the acknowledgment.
The acknowledgment must not alter the language used for the remainder of the response.
This notice is one-shot: do not repeat it after the first visible assistant reply in this session.
</first-reply-notice>"""


def _emit(payload: dict[str, Any]) -> int:
    print(json.dumps(payload, ensure_ascii=False))
    return 0


def _inject_system_message(text: str) -> dict[str, Any]:
    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": text,
                }
            }
        ]
    }


def _should_skip_hooks() -> bool:
    return (
        os.environ.get("TRELLIS_HOOKS") == "0"
        or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1"
        or os.environ.get("ANTIGRAVITY_NON_INTERACTIVE") == "1"
    )


def _load_hook_input() -> dict[str, Any]:
    result_queue: "queue.Queue[str | Exception]" = queue.Queue(maxsize=1)

    def _read() -> None:
        try:
            result_queue.put(sys.stdin.read())
        except Exception as exc:
            result_queue.put(exc)

    reader = threading.Thread(target=_read, daemon=True)
    reader.start()
    try:
        raw = result_queue.get(timeout=0.5)
    except queue.Empty:
        return {}

    if isinstance(raw, Exception) or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _find_trellis_root(start: Path) -> Path | None:
    try:
        cur = start.resolve()
    except OSError:
        return None
    while True:
        if (cur / DIR_WORKFLOW).is_dir():
            return cur
        if cur == cur.parent:
            return None
        cur = cur.parent


def _resolve_repo_root(payload: dict[str, Any]) -> Path | None:
    candidates: list[Path] = []
    cwd_val = _string_value(payload.get("cwd"))
    if cwd_val:
        candidates.append(Path(cwd_val))
    ws_paths = payload.get("workspacePaths")
    if isinstance(ws_paths, list):
        for item in ws_paths:
            item_str = _string_value(item)
            if item_str:
                candidates.append(Path(item_str))
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass
    # Hook lives at <repo>/.agents/hooks/trellis-antigravity.py
    candidates.append(Path(__file__).resolve().parent.parent.parent)

    for candidate in candidates:
        root = _find_trellis_root(candidate)
        if root is not None:
            return root
    return None


def _ensure_scripts_path(root: Path) -> None:
    scripts_dir = str(root / DIR_WORKFLOW / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)


def _read_config(root: Path) -> dict[str, Any]:
    _ensure_scripts_path(root)
    try:
        from common.trellis_config import read_trellis_config  # type: ignore[import-not-found]
        cfg = read_trellis_config(root)
        return cfg if isinstance(cfg, dict) else {}
    except Exception:
        return {}


def _resolve_dispatch_mode(config: dict[str, Any]) -> str:
    """Antigravity defaults to inline; explicit auto/sub-agent opts into sub-agents."""
    mode = "inline"
    agy_cfg = config.get("antigravity") if isinstance(config, dict) else None
    if isinstance(agy_cfg, dict):
        raw = str(agy_cfg.get("dispatch_mode", mode)).strip().lower()
        if raw in ("auto", "sub-agent"):
            return "auto"
        return "inline"
    return mode


def _resolve_skip_keyword(config: dict[str, Any]) -> str:
    section = config.get("prompt_injection") if isinstance(config, dict) else None
    if isinstance(section, dict):
        raw = section.get("skip_keyword", DEFAULT_SKIP_KEYWORD)
        if isinstance(raw, str):
            return raw
    return DEFAULT_SKIP_KEYWORD


def _prompt_has_skip_keyword(prompt: str, keyword: str) -> bool:
    if not keyword or not isinstance(prompt, str):
        return False
    pattern = r"(?<![\w-])" + re.escape(keyword) + r"(?![\w-])"
    return re.search(pattern, prompt, re.IGNORECASE) is not None


def _load_breadcrumbs(root: Path) -> dict[str, str]:
    workflow = root / DIR_WORKFLOW / "workflow.md"
    if not workflow.is_file():
        return {}
    try:
        content = workflow.read_text(encoding="utf-8")
    except OSError:
        return {}
    result: dict[str, str] = {}
    for match in _TAG_RE.finditer(content):
        status = match.group(1)
        body = match.group(2).strip()
        if body:
            result[status] = body
    return result


def _strip_breadcrumb_tag_blocks(content: str) -> str:
    stripped = _TAG_RE.sub("", content)
    stripped = re.sub(r"<!--.*?-->", "", stripped, flags=re.DOTALL)
    stripped = re.sub(
        r"^\[(?!/?workflow-state:)/?[^\]\n]+\]\s*\n?",
        "",
        stripped,
        flags=re.MULTILINE,
    )
    return re.sub(r"\n{3,}", "\n\n", stripped).strip()


def _extract_range(content: str, start_header: str, end_header: str) -> str:
    lines = content.splitlines()
    start: int | None = None
    end = len(lines)
    start_match = f"## {start_header}"
    end_match = f"## {end_header}"
    for i, line in enumerate(lines):
        stripped = line.strip()
        if start is None and stripped == start_match:
            start = i
            continue
        if start is not None and stripped == end_match:
            end = i
            break
    if start is None:
        return ""
    return "\n".join(lines[start:end]).rstrip()


def _run_git(repo_root: Path, args: list[str]) -> str:
    try:
        result = subprocess.run(
            ["git", *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3,
            cwd=str(repo_root),
        )
    except (subprocess.TimeoutExpired, FileNotFoundError, PermissionError, OSError):
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def _resolve_task_dir(root: Path, task_ref: str) -> Path:
    normalized = task_ref.strip().replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    path_obj = Path(normalized)
    if path_obj.is_absolute():
        return path_obj
    if normalized.startswith(".trellis/"):
        return root / path_obj
    if normalized.startswith("tasks/"):
        return root / DIR_WORKFLOW / path_obj
    return root / DIR_WORKFLOW / "tasks" / path_obj


def _get_active_task_info(
    root: Path, payload: dict[str, Any]
) -> tuple[str, str, str, str] | None:
    """Return (task_id, task_title, status, source) or None when no active task."""
    _ensure_scripts_path(root)
    from common.active_task import resolve_active_task  # type: ignore[import-not-found]

    active = resolve_active_task(root, payload, platform="antigravity")
    if not active.task_path:
        return None

    task_dir = _resolve_task_dir(root, active.task_path)
    if active.stale or not task_dir.is_dir():
        return task_dir.name, task_dir.name, f"stale_{active.source_type}", active.source

    task_json = task_dir / "task.json"
    if not task_json.is_file():
        return task_dir.name, task_dir.name, "task_error", active.source
    try:
        data = json.loads(task_json.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return task_dir.name, task_dir.name, "task_error", active.source
    if not isinstance(data, dict):
        return task_dir.name, task_dir.name, "task_error", active.source

    task_id = str(data.get("id") or task_dir.name)
    task_title = str(data.get("title") or task_id)
    status = data.get("status", "")
    if not isinstance(status, str) or not status:
        return task_dir.name, task_title, "task_error", active.source
    return task_id, task_title, status, active.source


def _handle_session_start(root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    _ensure_scripts_path(root)
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]
    from common.paths import get_developer  # type: ignore[import-not-found]

    context_key = resolve_context_key(payload, platform="antigravity")
    developer = get_developer(root) or "(not initialized)"
    branch = _run_git(root, ["branch", "--show-current"]) or "(detached)"
    dirty_lines = [
        line for line in _run_git(root, ["status", "--porcelain"]).splitlines() if line.strip()
    ]
    git_summary = f"Git: branch {branch}; {'clean' if not dirty_lines else f'dirty {len(dirty_lines)} paths'}."

    task_info = _get_active_task_info(root, payload)
    if task_info is None:
        task_section = (
            "Status: NO ACTIVE TASK\n"
            "Next-Action: Classify the current turn before creating any Trellis task."
        )
    else:
        task_id, task_title, status, source = task_info
        task_section = (
            f"Status: {status.upper()}\n"
            f"Task: {task_title} ({task_id})\n"
            f"Source: {source}"
        )

    update_hint = None
    try:
        from common.session_context import get_update_hint  # type: ignore[import-not-found]
        update_hint = get_update_hint(root, context_key)
    except Exception:
        update_hint = None

    if update_hint:
        first_reply = (
            f"{_FIRST_REPLY_NOTICE_HEAD}\n"
            f"Also relay this Trellis maintenance notice on its own line in that same reply: {update_hint}\n"
            f"{_FIRST_REPLY_NOTICE_TAIL}"
        )
    else:
        first_reply = f"{_FIRST_REPLY_NOTICE_HEAD}\n{_FIRST_REPLY_NOTICE_TAIL}"

    workflow_path = root / DIR_WORKFLOW / "workflow.md"
    phase_index = ""
    if workflow_path.is_file():
        try:
            wf_text = workflow_path.read_text(encoding="utf-8")
            phase_index = _strip_breadcrumb_tag_blocks(
                _extract_range(wf_text, "Phase Index", "Phase Details")
                or _extract_range(wf_text, "Phase Index", "End")
            )
        except OSError:
            phase_index = ""

    config = _read_config(root)
    dispatch_mode = _resolve_dispatch_mode(config)
    platform_line = (
        "Platform: antigravity (dispatch_mode: inline — implement and check directly in the main session; do NOT dispatch trellis-implement / trellis-check sub-agents unless explicitly requested by the user)"
        if dispatch_mode == "inline"
        else "Platform: antigravity (dispatch_mode: auto — sub-agent dispatch enabled)"
    )

    parts = [
        "<session-context>",
        f"Developer: {developer}",
        git_summary,
        platform_line,
        task_section,
    ]
    if phase_index:
        parts.append(phase_index)
    parts.append(first_reply)
    parts.append("</session-context>")
    return _inject_system_message("\n\n".join(parts))


def _latest_complete_user_step_index(transcript_path: Path) -> int | str | None:
    """Return the stable step_index of the latest complete user JSONL record.

    Trailing partial or malformed JSON lines are ignored so an in-flight write
    never advances the deduplication cursor.
    """
    if not transcript_path.is_file():
        return None
    try:
        raw_text = transcript_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None

    latest: int | str | None = None
    for line in raw_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            record = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if not isinstance(record, dict):
            continue
        source = str(record.get("source") or "").strip().lower()
        rec_type = str(record.get("type") or "").strip().lower()
        is_user = source == "user" or rec_type in ("user_input", "user", "user_message")
        if not is_user:
            continue
        step_index = record.get("step_index")
        if isinstance(step_index, int) and not isinstance(step_index, bool):
            latest = step_index
        elif isinstance(step_index, str) and step_index.strip():
            latest = step_index.strip()
    return latest


def _dedupe_state_path(root: Path, context_key: str) -> Path:
    safe_key = re.sub(r"[^A-Za-z0-9_.-]+", "_", context_key).strip("_") or "default"
    return root / DIR_WORKFLOW / DIR_RUNTIME / DIR_HOOK_STATE / f"{safe_key}.json"


def _build_breadcrumb(
    task_id: str | None,
    status: str,
    templates: dict[str, str],
    dispatch_mode: str,
) -> str:
    lookup_key = f"{status}-inline" if dispatch_mode == "inline" else status
    body = templates.get(lookup_key)
    if body is None and lookup_key != status:
        body = templates.get(status)
    if body is None:
        body = "Refer to workflow.md for current step."
    header = f"Status: {status}" if task_id is None else f"Task: {task_id} ({status})"
    return f"<workflow-state>\n{header}\n{body}\n</workflow-state>"


def _handle_pre_invocation(root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    _ensure_scripts_path(root)
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]
    from common.io import read_json, write_json  # type: ignore[import-not-found]

    config = _read_config(root)
    last_input = payload.get("lastUserInput") or ""
    if _prompt_has_skip_keyword(str(last_input), _resolve_skip_keyword(config)):
        return {}

    context_key = resolve_context_key(payload, platform="antigravity")
    transcript_raw = _string_value(payload.get("transcriptPath"))
    latest_step: int | str | None = None
    if transcript_raw:
        latest_step = _latest_complete_user_step_index(Path(transcript_raw))

    state_path: Path | None = None
    if context_key and latest_step is not None:
        state_path = _dedupe_state_path(root, context_key)
        prev_state = read_json(state_path)
        if isinstance(prev_state, dict) and prev_state.get("last_step_index") == latest_step:
            return {}
    elif transcript_raw:
        # Transcript path was supplied, but contains no complete user record yet.
        return {}
    else:
        inv_num = payload.get("invocationNum")
        if isinstance(inv_num, int) and inv_num > 1:
            return {}

    templates = _load_breadcrumbs(root)
    dispatch_mode = _resolve_dispatch_mode(config)
    task_info = _get_active_task_info(root, payload)
    if task_info is None:
        breadcrumb = _build_breadcrumb(None, "no_task", templates, dispatch_mode)
    else:
        task_id, _task_title, status, _source = task_info
        breadcrumb = _build_breadcrumb(task_id, status, templates, dispatch_mode)

    result = _inject_system_message(breadcrumb)

    # Advance dedupe cursor only after breadcrumb build succeeded, via atomic write.
    if state_path is not None and latest_step is not None:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        write_json(
            state_path,
            {
                "conversation_id": _string_value(payload.get("conversationId")),
                "root_conversation_id": _string_value(payload.get("rootConversationId")),
                "context_key": context_key,
                "last_step_index": latest_step,
                "updated_at": time.time(),
            },
        )

    return result


def _extract_task_subcommands(command: str) -> list[dict[str, str]]:
    try:
        tokens = shlex.split(command, posix=os.name != "nt")
    except ValueError:
        return []
    subcommands: list[dict[str, str]] = []
    for idx, token in enumerate(tokens[:-1]):
        if Path(token.strip("\"'")).name != "task.py":
            continue
        name = tokens[idx + 1]
        if name not in SESSION_SUBCOMMANDS:
            continue
        item = {"name": name}
        if name == "start" and idx + 2 < len(tokens):
            item["task_ref"] = tokens[idx + 2]
        subcommands.append(item)
    return subcommands


def _cleanup_expired_tickets(ticket_dir: Path, now: float) -> None:
    if not ticket_dir.is_dir():
        return
    for ticket_path in ticket_dir.glob("*.json"):
        try:
            data = json.loads(ticket_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        expires_at = data.get("expires_at_epoch")
        if isinstance(expires_at, (int, float)) and expires_at < now:
            try:
                ticket_path.unlink()
            except OSError:
                pass


def _noop_result(event: str) -> dict[str, Any]:
    """Antigravity 1.5.23 treats PreToolUse `{}` as deny; emit explicit allow to delegate to host policy."""
    return {"decision": "allow"} if event == "PreToolUse" else {}


def _handle_pre_tool_use(root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return {"decision": "allow"}
    if tool_call.get("name") != "run_command":
        return {"decision": "allow"}
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return {"decision": "allow"}
    command = _string_value(args.get("CommandLine"))
    if not command:
        return {"decision": "allow"}
    subcommands = _extract_task_subcommands(command)
    if not subcommands:
        return {"decision": "allow"}

    _ensure_scripts_path(root)
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]
    from common.io import write_json  # type: ignore[import-not-found]

    context_key = resolve_context_key(payload, platform="antigravity")
    if not context_key:
        return {"decision": "allow"}

    now = time.time()
    ticket_dir = root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SHELL_TICKETS
    ticket_dir.mkdir(parents=True, exist_ok=True)
    _cleanup_expired_tickets(ticket_dir, now)

    digest = hashlib.sha256(f"{context_key}\0{command}\0{now}".encode("utf-8")).hexdigest()[:16]
    ticket_path = ticket_dir / f"{int(now * 1000)}-{digest}.json"
    write_json(
        ticket_path,
        {
            "platform": "antigravity",
            "context_key": context_key,
            "conversation_id": _string_value(payload.get("conversationId")),
            "root_conversation_id": _string_value(payload.get("rootConversationId")),
            "cwd": str(root),
            "host_cwd": _string_value(payload.get("cwd")),
            "command": command,
            "subcommands": subcommands,
            "created_at_epoch": now,
            "expires_at_epoch": now + TICKET_TTL_SECONDS,
        },
    )
    return {"decision": "allow"}


def _is_external_isolated_session(payload: dict[str, Any]) -> bool:
    """Skip main-session context injection for isolated external child sessions (e.g. herdr-pilot)."""
    conv_id = _string_value(payload.get("conversationId"))
    if not conv_id or not re.fullmatch(r"[\w-]{1,128}", conv_id):
        return False
    pilot_home = Path(os.environ.get("HERDR_PILOT_HOME") or (Path.home() / ".config" / "herdr-pilot"))
    runtime_dir = pilot_home / "runtime"
    if runtime_dir.is_dir() and any(runtime_dir.glob(f"*/sessions/{conv_id}.json")):
        return True
    return False


def main() -> int:
    payload = _load_hook_input()
    event = _string_value(payload.get("hookEventName")) or ""
    if _should_skip_hooks():
        return _emit(_noop_result(event))

    root = _resolve_repo_root(payload)
    if root is None:
        return _emit(_noop_result(event))
    if _is_external_isolated_session(payload):
        return _emit(_noop_result(event))

    try:
        if event == "SessionStart":
            return _emit(_handle_session_start(root, payload))
        if event == "PreInvocation":
            return _emit(_handle_pre_invocation(root, payload))
        if event == "PreToolUse":
            return _emit(_handle_pre_tool_use(root, payload))
    except Exception:
        # Never block or corrupt Antigravity execution on hook errors;
        # dedupe cursor is only updated after successful build.
        return _emit(_noop_result(event))

    return _emit(_noop_result(event))


if __name__ == "__main__":
    sys.exit(main())
