#!/usr/bin/env python3
"""Replay a recorded session's tool calls through a project's PreToolUse hooks.

This is the fallback if real runs turn out not to be reliable enough for the study:
record one good real session with run_trials.py, then replay its hook_log.jsonl.
No tokens, same events every time.

  python tools/replay.py --log runs/<run>/<group>/trial_01/hook_log.jsonl --root ~/study/weather-station

By default it runs whatever PreToolUse hooks are configured in <root>/.claude/settings.json
(so in the study that is the team's real hook, which then notifies the extension).
Use --hook-command to point it at a specific command instead.

Hooks written in exec form ("command" + "args") are started directly, as Claude Code does.
Shell-form hooks go through this machine's default shell, which on Windows is cmd.exe
rather than the Git Bash or PowerShell that Claude Code would use.

Limits: only the hooks fire. No files are edited and no Claude session is shown.
Long tool inputs were trimmed when the log was recorded; file paths and commands are intact.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit  # noqa: E402


def project_hooks(root: Path) -> list:
    found = []
    for name in ("settings.json", "settings.local.json"):
        f = root / ".claude" / name
        if not f.exists():
            continue
        groups = json.loads(f.read_text(encoding="utf-8")).get("hooks", {}).get("PreToolUse", [])
        for group in groups:
            for h in group.get("hooks", []):
                if h.get("type") == "command" and h.get("command"):
                    found.append((group.get("matcher") or "*", h))
    return found


def matches(matcher: str, tool: str) -> bool:
    if matcher in ("", "*"):
        return True
    if re.fullmatch(r"[\w\- ,|]+", matcher):
        return tool in [m.strip() for m in re.split(r"[|,]", matcher)]
    return re.search(matcher, tool) is not None


def reroot(value, old: str, new: str):
    if isinstance(value, str):
        return value.replace(old, new) if old else value
    if isinstance(value, dict):
        return {k: reroot(v, old, new) for k, v in value.items()}
    if isinstance(value, list):
        return [reroot(v, old, new) for v in value]
    return value


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--log", required=True, help="hook_log.jsonl recorded by run_trials.py")
    ap.add_argument("--root", required=True, help="project folder to replay against")
    ap.add_argument("--hook-command", help="run this command instead of the project's configured hooks")
    ap.add_argument("--delay", type=float, default=1.5, help="seconds between tool calls")
    args = ap.parse_args()

    root = Path(args.root).expanduser().resolve()
    hooks = [("*", {"command": args.hook_command})] if args.hook_command else project_hooks(root)
    if not hooks:
        print(f"No PreToolUse command hooks found in {root / '.claude'}. Pass --hook-command.")
        return 1
    events = []
    for line in Path(args.log).read_text(encoding="utf-8").splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") == "PreToolUse":
            events.append(e)
    if not events:
        print("No PreToolUse events in that log.")
        return 1

    env = dict(os.environ, CLAUDE_PROJECT_DIR=str(root))
    for n, e in enumerate(events, 1):
        old = (e.get("root") or "").rstrip("/")
        payload = {
            "session_id": "replay", "cwd": str(root), "hook_event_name": "PreToolUse",
            "permission_mode": e.get("permission_mode") or "default",
            "tool_name": e.get("tool_name"), "tool_use_id": f"replay_{n:03d}",
            "tool_input": reroot(e.get("tool_input") or {}, old, root.as_posix()),
        }
        ti = payload["tool_input"]
        what = ti.get("file_path") or ti.get("command") or ti.get("path") or ti.get("pattern") or ""
        verdicts = []
        for matcher, handler in hooks:
            if not matches(matcher, payload["tool_name"] or ""):
                continue
            argv, use_shell = kit.handler_argv(handler, root.as_posix())
            proc = subprocess.run(argv, shell=use_shell, cwd=root, env=env, capture_output=True,
                                  input=json.dumps(payload).encode("utf-8"))
            decision = "allowed"
            if proc.returncode == 2:
                decision = "BLOCKED (exit 2)"
            else:
                try:
                    d = json.loads(proc.stdout or b"{}").get("hookSpecificOutput", {}).get("permissionDecision")
                    if d and d != "allow":
                        decision = f"{d.upper()} (hook decision)"
                except ValueError:
                    pass
            verdicts.append(decision)
        print(f"{n:>3}. {payload['tool_name']:<6} {str(what)[:70]:<70} -> {', '.join(verdicts) or 'no matching hook'}")
        time.sleep(args.delay)
    return 0


if __name__ == "__main__":
    sys.exit(main())
