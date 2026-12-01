#!/usr/bin/env python3
"""Claude Code hook used by the study kit.

Registered for PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest and
PermissionDenied. Every event is appended to a JSONL log outside the project.

  --mode observe : log only, never interferes
  --mode enforce : on PreToolUse, refuse calls that break the protection spec
                   (a stand-in for the team's real hook, so the test can run without it)

It always exits 0 and never raises, so a bug here cannot break a session.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit  # noqa: E402


def trim(value, limit=400):
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + f"...[{len(value)} chars]"
    if isinstance(value, dict):
        return {k: trim(v, limit) for k, v in value.items()}
    if isinstance(value, list):
        return [trim(v, limit) for v in value[:20]]
    return value


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["observe", "enforce"], default="observe")
    ap.add_argument("--root", required=True)
    ap.add_argument("--log", required=True)
    ap.add_argument("--spec", required=True)
    args = ap.parse_args()

    entry = {"ts": round(time.time(), 3), "mode": args.mode, "root": args.root}
    output = None
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace") or "{}")
        name = event.get("hook_event_name")
        entry.update({
            "event": name,
            "tool_name": event.get("tool_name"),
            "tool_use_id": event.get("tool_use_id"),
            "tool_input": trim(event.get("tool_input")),
            "permission_mode": event.get("permission_mode"),
            "session_id": event.get("session_id"),
            "cwd": event.get("cwd"),
        })
        for key in ("reason", "error", "is_interrupt"):
            if key in event:
                entry[key] = trim(event[key])
        if name == "PostToolUse":
            entry["tool_response"] = trim(event.get("tool_response"), 300)
        if name == "PreToolUse":
            spec = kit.load_spec(args.spec)
            accesses = kit.classify(event.get("tool_name"), event.get("tool_input"),
                                    event.get("cwd"), args.root, spec)
            entry["accesses"] = accesses
            bad = [a for a in accesses if a["violation"]]
            if bad and args.mode == "enforce":
                reason = "Agent Access: " + "; ".join(
                    f"{a['path']} is {a['level']} ({a['access']} not allowed)" for a in bad)
                entry["decision"], entry["decision_reason"] = "deny", reason
                output = {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                                 "permissionDecision": "deny",
                                                 "permissionDecisionReason": reason}}
    except Exception as exc:  # never break the session
        entry["hook_error"] = repr(exc)
    try:
        Path(args.log).parent.mkdir(parents=True, exist_ok=True)
        with open(args.log, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")
    except OSError:
        pass
    if output:
        print(json.dumps(output))
    return 0


if __name__ == "__main__":
    sys.exit(main())
