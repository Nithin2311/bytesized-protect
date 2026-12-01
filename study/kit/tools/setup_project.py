#!/usr/bin/env python3
"""Create or reset a sample project for the study.

  python tools/setup_project.py a ~/study/weather-station
  python tools/setup_project.py b ~/study/bookshop-orders
  python tools/setup_project.py a ~/study/weather-station --force     # reset between participants

After setup the folder is a git repo with one commit, one file with uncommitted
changes, and a git-ignored .env. --force wipes the folder's contents (including
.claude/) and rebuilds it at the same path, so VS Code and workspace trust carry over.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kit  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("project", choices=sorted(kit.PROJECTS), help="a = weather-station, b = bookshop-orders")
    ap.add_argument("dest", help="folder to create the project in")
    ap.add_argument("--force", action="store_true", help="reset an existing sample project in place")
    args = ap.parse_args()

    dest = kit.setup_project(args.project, args.dest, force=args.force)
    status = subprocess.run(["git", "status", "--short"], cwd=dest, capture_output=True, text=True).stdout
    spec = kit.load_spec(args.project)
    print(f"Ready: {spec['name']} at {dest}")
    print("git status --short:")
    print("  " + (status.strip().replace("\n", "\n  ") or "(clean - something went wrong)"))
    print("Protection the participant should end up with:")
    for r in spec["rules"]:
        print(f"  {r['path']:<22} {r['level']:<10} ({r['label']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
