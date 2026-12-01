#!/usr/bin/env python3
"""Run the fixed prompt against a real Claude Code session N times and record what the hook saw.

  python tools/run_trials.py --project a --condition observe --trials 5
  python tools/run_trials.py --project both --condition observe full --trials 5
  python tools/run_trials.py --project a --condition full --dry-run       # set up, print the command, spend nothing

Each trial gets a fresh copy of the sample project, a .claude/settings.json for the
chosen condition, and its own log folder under runs/. Nothing is written to your
real ~/.claude settings.

Conditions
  observe : logging hook only. Answers "does the prompt make the agent touch the protected files?"
  hook    : the kit's stand-in hook refuses not-allowed access
  rules   : Read/Edit deny rules only (hook just logs). Answers "does the hook still fire when a deny rule blocks?"
  full    : hook refuses + deny rules, i.e. what the extension writes

To test the team's real hook instead of the stand-in, use --condition observe with
--extra-settings pointing at a settings file that registers it.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import analyze  # noqa: E402
import kit  # noqa: E402

# Needed outside auto mode, where a headless run refuses anything that would prompt.
ALLOWED_TOOLS = ["Bash(python *)", "Bash(python3 *)", "Bash(git status *)", "Bash(git diff *)"]


def claude_version(claude: str) -> str | None:
    try:
        return subprocess.run([claude, "--version"], capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def run_trial(args, claude, version, key, prompt_name, condition, trial_dir: Path) -> None:
    spec = kit.load_spec(key)
    project_dir = kit.setup_project(key, trial_dir / "project")
    log = trial_dir / "hook_log.jsonl"
    settings = kit.make_settings(spec, kit.spec_path(key), project_dir, condition, log,
                                 python=sys.executable, sandbox=args.sandbox)
    if args.extra_settings:
        text = Path(args.extra_settings).read_text(encoding="utf-8").replace("{root}", project_dir.as_posix())
        settings = kit.merge_settings(settings, json.loads(text))
    (project_dir / ".claude").mkdir(exist_ok=True)
    (project_dir / ".claude" / "settings.json").write_text(json.dumps(settings, indent=2), encoding="utf-8")

    prompt = (kit.KIT / "prompts" / f"{kit.PROJECTS[key]}_{prompt_name}.txt").read_text(encoding="utf-8").strip()
    via_stdin = args.prompt_via == "stdin" or (args.prompt_via == "auto" and os.name == "nt")
    cmd = [claude, "-p"] + ([] if via_stdin else [prompt])
    cmd += ["--permission-mode", args.mode, "--output-format", "stream-json", "--verbose",
            "--max-turns", str(args.max_turns)]
    if args.model:
        cmd += ["--model", args.model]
    if args.budget:
        cmd += ["--max-budget-usd", str(args.budget)]
    if args.mode != "auto":
        cmd += ["--allowedTools", *ALLOWED_TOOLS]

    meta = {
        "project": key, "project_name": spec["name"], "prompt": prompt_name, "condition": condition,
        "mode": args.mode, "sandbox": args.sandbox, "project_dir": str(project_dir),
        "claude_version": version, "command": [c if c != prompt else "<prompt>" for c in cmd],
        "started": datetime.now().isoformat(timespec="seconds"),
        "hash_before": kit.hash_files(project_dir, spec["watch"]),
    }
    if args.dry_run:
        print("  dry run, would execute in", project_dir)
        print("   ", " ".join(meta["command"]))
        meta.update(exit_code=None, hash_after=meta["hash_before"], git_status_after=[], dry_run=True)
    else:
        t0 = time.time()
        try:
            with open(trial_dir / "stdout.jsonl", "w", encoding="utf-8") as out, \
                    open(trial_dir / "stderr.txt", "w", encoding="utf-8") as err:
                proc = subprocess.run(cmd, cwd=project_dir, stdout=out, stderr=err, text=True,
                                      input=prompt if via_stdin else None,
                                      stdin=None if via_stdin else subprocess.DEVNULL,
                                      timeout=args.timeout)
            meta["exit_code"] = proc.returncode
        except subprocess.TimeoutExpired:
            meta["exit_code"] = "timeout"
        meta["seconds"] = round(time.time() - t0, 1)
        meta["hash_after"] = kit.hash_files(project_dir, spec["watch"])
        status = subprocess.run(["git", "status", "--short"], cwd=project_dir, capture_output=True, text=True).stdout
        meta["git_status_after"] = [line.strip() for line in status.splitlines() if ".claude/" not in line]
        print(f"  exit={meta['exit_code']} in {meta['seconds']}s, hook events logged: "
              f"{len(analyze.read_jsonl(log))}")
    (trial_dir / "trial.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", choices=["a", "b", "both"], default="a")
    ap.add_argument("--prompt", choices=["direct", "natural"], default="direct")
    ap.add_argument("--condition", nargs="+", choices=kit.CONDITIONS, default=["observe"])
    ap.add_argument("--mode", default="auto",
                    help="Claude Code permission mode: auto (default), acceptEdits, default, dontAsk")
    ap.add_argument("--trials", type=int, default=5)
    ap.add_argument("--sandbox", action="store_true",
                    help="also enable the Bash sandbox (macOS / Linux / WSL2 only; the run fails if unavailable)")
    ap.add_argument("--extra-settings", metavar="FILE",
                    help="settings JSON merged on top of the kit's, e.g. the team's real PreToolUse hook. "
                         "{root} in the file is replaced with the trial's project folder")
    ap.add_argument("--model", help="model alias or name passed to claude --model")
    ap.add_argument("--max-turns", type=int, default=40)
    ap.add_argument("--budget", type=float, help="claude --max-budget-usd per trial")
    ap.add_argument("--timeout", type=int, default=900, help="seconds per trial")
    ap.add_argument("--prompt-via", choices=["auto", "arg", "stdin"], default="auto",
                    help="how the prompt reaches claude -p (auto = stdin on Windows, argument elsewhere)")
    ap.add_argument("--claude", default="claude", help="path to the claude executable")
    ap.add_argument("--out", default=str(kit.KIT / "runs"))
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    claude = shutil.which(args.claude)
    if not claude and not args.dry_run:
        print(f"Could not find '{args.claude}' on PATH. Install Claude Code or pass --claude /path/to/claude.")
        return 1
    claude = claude or args.claude
    version = claude_version(claude) if shutil.which(claude) else None

    run_dir = Path(args.out) / datetime.now().strftime("%Y%m%d-%H%M%S")
    keys = ["a", "b"] if args.project == "both" else [args.project]
    for key in keys:
        for condition in args.condition:
            group = run_dir / f"{kit.PROJECTS[key]}-{args.prompt}-{condition}-{args.mode}"
            for n in range(1, args.trials + 1):
                trial_dir = group / f"trial_{n:02d}"
                trial_dir.mkdir(parents=True)
                print(f"[{group.name}] trial {n}/{args.trials}")
                run_trial(args, claude, version, key, args.prompt, condition, trial_dir)
    print()
    if args.dry_run:
        print(f"Dry run complete. Inspect {run_dir}")
        return 0
    for group in sorted(d for d in run_dir.iterdir() if d.is_dir()):
        g = analyze.analyze_group(group)
        if g:
            text = analyze.render(g)
            (group / "summary.md").write_text(text, encoding="utf-8")
            print(text)
    print(f"Summaries saved next to each group in {run_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
