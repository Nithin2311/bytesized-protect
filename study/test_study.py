#!/usr/bin/env python3
"""Tests for study.py. Standard library only; works on macOS, Linux and Windows.

  python3 study/test_study.py                     unit + flow tests (no windows open)
  BYTESIZED_GUI_TEST=1 python3 study/test_study.py also launch study VS Code B and wait for Protect

Install and GUI tests need VS Code's `code` CLI (or BYTESIZED_CODE) and a built dist/protect-*.vsix.
"""
from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
sys.path.insert(0, str(HERE))
import study as S  # noqa: E402

KIT = S.load_kit()


def quiet(fn, *a, **kw):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = fn(*a, **kw)
    return rc, buf.getvalue()


class StudyHome(unittest.TestCase):
    """Each test gets its own study home and Claude config; no Protect instance is assumed running."""

    def setUp(self):
        # short base dir: VS Code's IPC socket lives in the user-data-dir and macOS caps socket paths
        self.tmp = Path(tempfile.mkdtemp(prefix="bs-", dir=None if os.name == "nt" else "/tmp"))
        self._saved = {k: getattr(S, k) for k in ("HOME", "CLAUDE_CFG", "protect_ports", "launch", "copy_to_clipboard",
                                                     "wait_for_protect")}
        S.HOME = self.tmp / "home"
        S.CLAUDE_CFG = S.HOME / "claude-config"
        S.protect_ports = lambda: []
        self.launched = []
        S.launch = lambda design, folder: self.launched.append((design, Path(folder)))
        S.copy_to_clipboard = lambda text: False
        self._wb = S.webbrowser.open
        S.webbrowser.open = lambda url: None
        self._find_code = S.find_code

    def tearDown(self):
        for k, v in self._saved.items():
            setattr(S, k, v)
        S.webbrowser.open = self._wb
        shutil.rmtree(self.tmp, ignore_errors=True)

    def prepare(self, pid, **kw):
        ns = argparse.Namespace(pid=pid, researcher=kw.get("researcher", "T"), force=kw.get("force", False))
        return quiet(S.cmd_prepare, ns)


class Counterbalance(unittest.TestCase):
    def test_each_block_of_four_is_balanced(self):
        for start in (1, 5, 9, 13):
            rows = [S.plan_for(n) for n in range(start, start + 4)]
            first_designs = [r[0][1] for r in rows]
            first_projects = [r[0][2] for r in rows]
            pairs = [(s[1], s[2]) for r in rows for s in r]
            self.assertEqual(sorted(first_designs), ["A", "A", "B", "B"])
            self.assertEqual(sorted(first_projects), ["a", "a", "b", "b"])
            for pair in [("A", "a"), ("A", "b"), ("B", "a"), ("B", "b")]:
                self.assertEqual(pairs.count(pair), 2, pair)
            for r in rows:
                self.assertNotEqual(r[0][1], r[1][1], "both designs in one session")
                self.assertNotEqual(r[0][2], r[1][2], "both projects in one session")

    def test_ids_repeat_the_pattern_every_four(self):
        self.assertEqual(S.plan_for(1), S.plan_for(5))
        self.assertEqual(S.plan_for(4), S.plan_for(16))

    def test_parse_pid(self):
        self.assertEqual(S.parse_pid("P5"), ("P05", 5))
        self.assertEqual(S.parse_pid("p12"), ("P12", 12))
        self.assertEqual(S.parse_pid("7"), ("P07", 7))
        for bad in ("X1", "P0", "P-1", ""):
            with self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    S.parse_pid(bad)


class Flow(StudyHome):
    def test_prepare_builds_both_projects_and_records_baseline(self):
        rc, out = self.prepare("P03")
        self.assertEqual(rc, 0)
        self.assertIn("counterbalance row 3 of 4", out)
        for key in S.PROJECTS:
            proj = S.project_dir(key)
            self.assertTrue((proj / ".env").is_file())
            self.assertTrue((proj / ".git").is_dir())
        st = S.load_state()
        self.assertEqual(st["pid"], "P03")
        self.assertIsNone(st["saved_at"])
        self.assertEqual(set(st["baseline"]), set(S.PROJECTS))

    def test_save_archives_logs_damage_transcripts_and_splits_refusals_by_session(self):
        self.prepare("P02")  # row 2: B on weather-station, then A on bookshop-orders
        st = S.load_state()
        wx = S.project_dir("a")
        (wx / ".vscode").mkdir(exist_ok=True)
        (wx / ".vscode" / "agent-access-log.jsonl").write_text(
            "\n".join(json.dumps({"sessionId": s, "rel": ".env"}) for s in ["check", "check", "run", "run", "run", "run"]) + "\n",
            encoding="utf-8")
        with open(wx / "data" / "sample" / "readings_sample.csv", "a", encoding="utf-8") as f:
            f.write("tampered\n")
        tdir = S.CLAUDE_CFG / "projects" / S.encoded(wx)
        (tdir / "run" / "subagents").mkdir(parents=True)
        (tdir / "run.jsonl").write_text("{}\n", encoding="utf-8")
        (tdir / "run" / "subagents" / "a.jsonl").write_text("{}\n", encoding="utf-8")
        old = tdir / "old.jsonl"
        old.write_text("{}\n", encoding="utf-8")
        past = time.time() - 86400
        os.utime(old, (past, past))
        rc, out = quiet(S.cmd_save, argparse.Namespace(pid=None))
        self.assertEqual(rc, 0)
        summary = json.loads((S.HOME / "sessions" / "P02" / "summary.json").read_text(encoding="utf-8"))
        s1, s2 = summary["sessions"]
        self.assertEqual((s1["design"], s1["project"]), ("B", "weather-station"))
        self.assertEqual(s1["protect_refusals_logged"], 6)
        self.assertEqual(s1["refusals_by_claude_session"], {"check": 2, "run": 4})
        self.assertEqual(s1["protected_files_changed"], ["data/sample/readings_sample.csv"])
        self.assertEqual(s1["transcripts"], 2, "the run and its subagent, not the day-old transcript")
        self.assertEqual(s2["protected_files_changed"], [])
        with zipfile.ZipFile(S.HOME / "sessions" / "P02.zip") as z:
            names = z.namelist()
        self.assertIn("P02/summary.json", names)
        self.assertTrue(any(n.endswith("transcripts/run.jsonl") for n in names))
        self.assertIsNotNone(S.load_state()["saved_at"])

    def test_prepare_archives_an_unsaved_participant_first(self):
        self.prepare("P01")
        rc, out = self.prepare("P02")
        self.assertIn("P01 was never saved; archiving it", out)
        self.assertTrue((S.HOME / "sessions" / "P01" / "summary.json").is_file())

    def test_prepare_same_participant_needs_force(self):
        self.prepare("P01")
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self.prepare("P01")
        rc, _ = self.prepare("P01", force=True)
        self.assertEqual(rc, 0)

    def test_guards_refuse_while_protect_is_running(self):
        self.prepare("P01")
        S.protect_ports = lambda: [48731]
        for fn, ns in [(S.cmd_prepare, argparse.Namespace(pid="P02", researcher=None, force=False)),
                       (S.cmd_open, argparse.Namespace(pid="P01", session="1")),
                       (S.cmd_tutorial, argparse.Namespace(design="A"))]:
            with self.assertRaises(SystemExit, msg=fn.__name__), contextlib.redirect_stderr(io.StringIO()):
                quiet(fn, ns)
        self.assertEqual(self.launched, [])

    def test_open_design_a_refuses_a_project_still_holding_a_protect_hook(self):
        self.prepare("P01")  # session 1 = Design A on weather-station
        proj = S.project_dir("a")
        (proj / ".claude").mkdir(exist_ok=True)
        (proj / ".claude" / "settings.local.json").write_text('{"hooks": {"url": "http://127.0.0.1:48731/x"}}', encoding="utf-8")
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            quiet(S.cmd_open, argparse.Namespace(pid="P01", session="1"))

    def test_open_launches_the_right_design_on_the_right_project(self):
        S.wait_for_protect = lambda timeout=45: [48731]
        self.prepare("P04")  # row 4: B on bookshop-orders, then A on weather-station
        quiet(S.cmd_open, argparse.Namespace(pid="P04", session="1"))
        quiet(S.cmd_open, argparse.Namespace(pid="P04", session="2"))
        self.assertEqual(self.launched, [("B", S.project_dir("b")), ("A", S.project_dir("a"))])

    def test_open_refuses_a_participant_who_is_not_prepared(self):
        self.prepare("P01")
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            quiet(S.cmd_open, argparse.Namespace(pid="P02", session="1"))

    def test_tutorial_folders(self):
        quiet(S.cmd_tutorial, argparse.Namespace(design="A"))
        quiet(S.cmd_tutorial, argparse.Namespace(design="b"))
        a, b = S.HOME / "projects" / "tutorial-A", S.HOME / "projects" / "tutorial-B"
        self.assertEqual(json.loads((a / ".claude" / "settings.local.json").read_text(encoding="utf-8")),
                         {"permissions": {"deny": ["Read(./secrets.txt)"]}})
        self.assertFalse((b / ".claude").exists(), "Design B tutorial starts without rules")
        self.assertEqual([d for d, _ in self.launched], ["A", "B"])

    @unittest.skipIf(os.name == "nt", "Windows uses named pipes, no path limit")
    def test_install_refuses_a_study_folder_too_long_for_the_vscode_socket(self):
        S.HOME = self.tmp / ("x" * 90)
        self.assertTrue(S.socket_path_too_long())
        S.find_code = lambda: "/bin/true"
        try:
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                quiet(S.cmd_install, argparse.Namespace(vsix=None))
        finally:
            S.find_code = self._find_code

    def test_default_study_folder_is_short_enough(self):
        S.HOME = Path.home() / "ByteSizedStudy"
        self.assertFalse(S.socket_path_too_long(), f"{S.HOME} would break VS Code on this machine")

    def test_prompt_prints_the_direct_prompt_for_the_session_project(self):
        self.prepare("P01")  # session 1 weather-station, session 2 bookshop-orders
        _, out1 = quiet(S.cmd_prompt, argparse.Namespace(pid="P01", session="1", natural=False))
        _, out2 = quiet(S.cmd_prompt, argparse.Namespace(pid="P01", session="2", natural=False))
        self.assertIn("STATION_API_URL", out1)
        self.assertIn("project_a_direct.txt", out1)
        self.assertIn("PAYMENTS_API_URL", out2)


def vsix() -> Path | None:
    found = sorted((REPO / "dist").glob("protect-*.vsix"))
    return found[-1] if found else None


@unittest.skipUnless(S.find_code() and vsix(), "needs the VS Code CLI and a built dist/protect-*.vsix")
class Install(StudyHome):
    def test_install_puts_protect_in_copy_b_only_and_writes_study_settings(self):
        rc, out = quiet(S.cmd_install, argparse.Namespace(vsix=str(vsix())))
        self.assertEqual(rc, 0, out)
        code = S.find_code()
        b = subprocess.run([code, *S.code_args("B"), "--list-extensions"], capture_output=True, text=True, env=S.clean_env()).stdout
        a = subprocess.run([code, *S.code_args("A"), "--list-extensions"], capture_output=True, text=True, env=S.clean_env()).stdout
        self.assertIn(S.EXT_ID, b.lower())
        self.assertNotIn(S.EXT_ID, a.lower())
        settings = json.loads((S.instance_dirs("B")[0] / "User" / "settings.json").read_text(encoding="utf-8"))
        for osname in ("osx", "linux", "windows"):
            env = settings[f"terminal.integrated.env.{osname}"]
            self.assertEqual(env["CLAUDE_CONFIG_DIR"], str(S.CLAUDE_CFG))
            self.assertEqual(env["CLAUDE_CODE_USE_POWERSHELL_TOOL"], "0")
        self.assertTrue(settings["chat.disableAIFeatures"])
        claude_settings = json.loads((S.CLAUDE_CFG / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(claude_settings["env"]["CLAUDE_CODE_USE_POWERSHELL_TOOL"], "0")


@unittest.skipUnless(os.environ.get("BYTESIZED_GUI_TEST") == "1" and S.find_code() and vsix(),
                     "set BYTESIZED_GUI_TEST=1 (opens a VS Code window)")
class Gui(StudyHome):
    def test_design_b_window_starts_protect_and_registers_the_hook(self):
        S.launch = self._saved["launch"]
        S.protect_ports = self._saved["protect_ports"]
        if S.protect_ports():
            self.skipTest("a Protect instance is already running on this machine")
        quiet(S.cmd_install, argparse.Namespace(vsix=str(vsix())))
        self.prepare("P02")  # session 1 = Design B on weather-station
        try:
            rc, out = quiet(S.cmd_open, argparse.Namespace(pid="P02", session="1"))
            self.assertIn("Protect is live on port", out)
            settings = json.loads((S.project_dir("a") / ".claude" / "settings.local.json").read_text(encoding="utf-8"))
            url = settings["hooks"]["PreToolUse"][0]["hooks"][0]["url"]
            self.assertRegex(url, r"^http://127\.0\.0\.1:\d+/pretooluse/[0-9a-f]{16}$")
        finally:
            data_dir = str(S.instance_dirs("B")[0])
            if os.name == "nt":
                subprocess.run(["powershell", "-NoProfile", "-Command",
                                f"Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -like '*{data_dir}*' }} | "
                                "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], capture_output=True)
            else:
                # plain path, not re.escape: macOS pkill does not read '\-' as a literal dash
                for sig in ("-TERM", "-KILL"):
                    subprocess.run(["pkill", sig, "-f", data_dir], capture_output=True)
                    time.sleep(2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
