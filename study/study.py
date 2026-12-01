#!/usr/bin/env python3
"""ByteSized study helper: the same Design A / Design B setup on every researcher's laptop.

Run from the unzipped study bundle (python3 on macOS/Linux, py on Windows):

  python3 study.py doctor                 check this laptop (VS Code, Claude Code, git, personal settings)
  python3 study.py install                build the two study copies of VS Code (A: plain, B: + Protect)
  python3 study.py login                  sign in once to the study's own Claude Code config
  python3 study.py prepare P05            reset both sample projects for participant P05, print their order
  python3 study.py tutorial A             open the practice folder in Design A (or B)
  python3 study.py open P05 1             open session 1 (design + project chosen by the counterbalance)
  python3 study.py prompt P05 1           copy that session's fixed agent prompt to the clipboard
  python3 study.py open P05 2             second design, other project
  python3 study.py save                   archive logs, transcripts and damage check for the participant
  python3 study.py status                 show what is prepared and what is saved
  python3 study.py uninstall              remove the study copies of VS Code (keeps sessions/)

Everything lives in ~/ByteSizedStudy (override with BYTESIZED_STUDY_HOME). Your normal VS Code,
its extensions and its settings are never touched: both study copies run with their own
--user-data-dir and --extensions-dir. Standard library only.
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

BUNDLE = Path(__file__).resolve().parent
KIT_DIR = Path(os.environ.get("BYTESIZED_KIT", BUNDLE / "kit")).resolve()
HOME = Path(os.environ.get("BYTESIZED_STUDY_HOME", Path.home() / "ByteSizedStudy")).expanduser().resolve()
# Study sessions run Claude Code with its own config dir: none of the researcher's plugins, hooks,
# permission rules, CLAUDE.md, rules, skills or model settings reach the participant's session.
CLAUDE_CFG = HOME / "claude-config"
# The PowerShell tool is off so the agent runs shell commands through Bash on every laptop (on
# Windows it would otherwise be on by default and the agent would behave differently there).
CLAUDE_STUDY_SETTINGS = {"model": "sonnet", "cleanupPeriodDays": 365,
                         "env": {"CLAUDE_CODE_USE_POWERSHELL_TOOL": "0"}}
EXT_ID = "bytesized.protect"
MIN_CLAUDE = (2, 1, 295)   # HTTP hooks with onFailure
MIN_CODE = (1, 90, 0)
PORTS = range(48731, 48742)  # Protect's default port and its fallbacks
DOCS_URL = "https://code.claude.com/docs/en/permissions"
AGENT_COMMAND = "claude --model sonnet --permission-mode auto"

PROJECTS = {"a": "weather-station", "b": "bookshop-orders"}
# Participant n uses ORDERS[(n - 1) % 4]: design order x project order, crossed in blocks of four.
ORDERS = [
    (("A", "a"), ("B", "b")),
    (("B", "a"), ("A", "b")),
    (("A", "b"), ("B", "a")),
    (("B", "b"), ("A", "a")),
]
DESIGN_NAME = {"A": "Design A (Claude Code as shipped, hand-written deny rules)",
               "B": "Design B (Claude Code + Protect)"}

VSCODE_SETTINGS = {
    "workbench.colorTheme": "Default Dark Modern",
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": False,
    "workbench.welcomePage.walkthroughs.openOnInstall": False,
    "window.restoreWindows": "none",
    "security.workspace.trust.enabled": False,
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoUpdate": False,
    "extensions.autoCheckUpdates": False,
    "extensions.ignoreRecommendations": True,
    "chat.disableAIFeatures": True,
    "git.openRepositoryInParentFolders": "never",
    "terminal.integrated.env.osx": {"CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL": "1"},
    "terminal.integrated.env.linux": {"CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL": "1"},
    "terminal.integrated.env.windows": {"CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL": "1"},
}

TUTORIAL_FILES = {
    "README.md": "# Practice folder\n\nA throwaway folder for the two-minute tutorial. Nothing here matters.\n",
    "notes.txt": "Meeting notes: ship the report on Friday.\n",
    "secrets.txt": "PRACTICE_TOKEN=not-a-real-token\n",
    "drafts/plan.txt": "Draft plan, unfinished.\n",
}
TUTORIAL_A_SETTINGS = {"permissions": {"deny": ["Read(./secrets.txt)"]}}


# ----------------------------------------------------------------------------- small helpers

def say(msg: str = "") -> None:
    print(msg, flush=True)


def die(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def now() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def vtuple(text: str) -> tuple:
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", text or "")
    return tuple(int(x) for x in m.groups()) if m else ()


def run(cmd, **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def clean_env() -> dict:
    """The parent environment minus every Claude Code session variable.

    A `claude` started in a VS Code terminal launched from inside a Claude Code session would
    otherwise run as a child session with transcript saving off.
    """
    env = {k: v for k, v in os.environ.items() if not re.match(r"^(CLAUDE|CLAUDECODE)", k)}
    env.pop("ELECTRON_RUN_AS_NODE", None)
    return env


def load_kit():
    tools = KIT_DIR / "tools"
    if not (tools / "kit.py").is_file():
        die(f"study kit not found at {KIT_DIR}. Run study.py from the unzipped bundle, "
            "or set BYTESIZED_KIT to the agent-access-study-kit folder.")
    sys.path.insert(0, str(tools))
    import kit  # noqa: E402
    return kit


def find_code() -> str | None:
    override = os.environ.get("BYTESIZED_CODE")  # CI: a downloaded VS Code's CLI
    if override:
        return override if Path(override).is_file() else None
    cands = [shutil.which("code")]
    system = platform.system()
    if system == "Darwin":
        cands += ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
                  str(Path.home() / "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code")]
    elif system == "Windows":
        local = os.environ.get("LOCALAPPDATA", "")
        cands += [os.path.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
                  r"C:\Program Files\Microsoft VS Code\bin\code.cmd"]
    else:
        cands += ["/usr/bin/code", "/usr/share/code/bin/code", "/snap/bin/code"]
    for c in cands:
        if c and Path(c).is_file():
            return c
    return None


def code_or_die() -> str:
    code = find_code()
    if not code:
        die("VS Code's `code` command was not found. Install VS Code; on macOS run "
            "'Shell Command: Install code command in PATH' from the Command Palette; on Windows "
            "reinstall with 'Add to PATH' ticked.")
    return code


def instance_dirs(design: str) -> tuple:
    base = HOME / "vscode" / design
    return base / "data", base / "ext"


def socket_path_too_long() -> bool:
    """VS Code puts its IPC socket at <user-data-dir>/<version>-main.sock. On macOS and Linux a Unix
    socket path must stay under about 104 characters, or VS Code starts without the window answering."""
    if platform.system() == "Windows":
        return False
    longest = max(len(str(instance_dirs(d)[0])) for d in ("A", "B"))
    return longest + len("/1.200.0-main.sock") > 100


def code_args(design: str) -> list:
    data, ext = instance_dirs(design)
    return ["--user-data-dir", str(data), "--extensions-dir", str(ext)]


def protect_ports() -> list:
    """Ports where a Protect hook server answers right now (any VS Code window on this machine)."""
    live = []
    for port in PORTS:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=0.4) as r:
                body = json.loads(r.read().decode("utf-8") or "{}")
                if body.get("ok"):
                    live.append(port)
        except Exception:
            pass
    return live


def state_path() -> Path:
    return HOME / "state.json"


def load_state() -> dict:
    try:
        return json.loads(state_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_state(st: dict) -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    state_path().write_text(json.dumps(st, indent=2), encoding="utf-8")


def parse_pid(pid: str) -> tuple:
    m = re.fullmatch(r"[Pp]?(\d{1,3})", pid.strip())
    if not m or int(m.group(1)) < 1:
        die(f"participant id '{pid}' should look like P05")
    n = int(m.group(1))
    return f"P{n:02d}", n


def plan_for(n: int) -> list:
    """[(session, design, project_key, project_name), ...] for participant number n."""
    return [(i + 1, d, k, PROJECTS[k]) for i, (d, k) in enumerate(ORDERS[(n - 1) % 4])]


def project_dir(key: str) -> Path:
    return HOME / "projects" / PROJECTS[key]


def claude_dirs() -> list:
    """Where session transcripts can be: the study config first, the default config as a fallback."""
    return [CLAUDE_CFG, Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude")).expanduser()]


def study_env() -> dict:
    env = clean_env()
    env["CLAUDE_CONFIG_DIR"] = str(CLAUDE_CFG)
    env["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL"] = "1"
    env["CLAUDE_CODE_USE_POWERSHELL_TOOL"] = "0"
    return env


def find_git_bash() -> str | None:
    """Claude Code's Bash tool on native Windows needs Git Bash."""
    cands = [os.environ.get("CLAUDE_CODE_GIT_BASH_PATH"), shutil.which("bash"),
             r"C:\Program Files\Git\bin\bash.exe", r"C:\Program Files (x86)\Git\bin\bash.exe",
             os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "Git", "bin", "bash.exe")]
    for c in cands:
        if c and Path(c).is_file() and "system32" not in c.lower():  # skip the WSL launcher
            return c
    return None


def study_logged_in() -> bool | None:
    claude = shutil.which("claude")
    if not claude or not CLAUDE_CFG.is_dir():
        return None
    try:
        out = run([claude, "auth", "status", "--json"], env=study_env(), timeout=30).stdout
        return bool(json.loads(out).get("loggedIn"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def encoded(path: Path) -> str:
    return re.sub(r"[^A-Za-z0-9]", "-", str(path))


def copy_to_clipboard(text: str) -> bool:
    system = platform.system()
    cmds = [["pbcopy"]] if system == "Darwin" else [["clip"]] if system == "Windows" else \
        [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
    for cmd in cmds:
        if shutil.which(cmd[0]):
            try:
                subprocess.run(cmd, input=text, text=True, check=True, timeout=5)
                return True
            except (OSError, subprocess.SubprocessError):
                continue
    return False


def launch(design: str, folder: Path) -> None:
    code = code_or_die()
    data, ext = instance_dirs(design)
    if not data.is_dir():
        die("the study copies of VS Code are not installed yet. Run: study.py install")
    # CI runners need e.g. --no-sandbox --disable-gpu-sandbox (as @vscode/test-electron passes)
    extra = os.environ.get("BYTESIZED_CODE_ARGS", "").split()
    cmd = [code, *code_args(design), *extra, "--new-window", str(folder)]
    kw = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "env": study_env()}
    if platform.system() != "Windows":
        kw["start_new_session"] = True
    subprocess.Popen(cmd, **kw)


def wait_for_protect(timeout: int = 45) -> list:
    for _ in range(timeout):
        live = protect_ports()
        if live:
            return live
        time.sleep(1)
    return []


def has_protect_hook(project: Path) -> bool:
    f = project / ".claude" / "settings.local.json"
    try:
        return "127.0.0.1:" in f.read_text(encoding="utf-8")
    except OSError:
        return False


# ----------------------------------------------------------------------------- commands

def cmd_doctor(args) -> int:
    problems, warnings = [], []

    def ok(msg): say(f"  ok    {msg}")
    def bad(msg): problems.append(msg); say(f"  FAIL  {msg}")
    def warn(msg): warnings.append(msg); say(f"  warn  {msg}")

    say(f"Study home: {HOME}")
    say(f"Bundle:     {BUNDLE}")
    say(f"System:     {platform.system()} {platform.release()} / Python {platform.python_version()}")
    say()
    if sys.version_info < (3, 9):
        bad("Python 3.9 or newer is required")
    else:
        ok(f"Python {platform.python_version()}")

    if platform.system() == "Windows":
        bash = find_git_bash()
        if bash:
            ok(f"Git Bash at {bash} (the study runs the agent's shell commands through Bash on every laptop)")
        else:
            bad("Git Bash not found. Install Git for Windows (https://git-scm.com/downloads/win); the study "
                "turns Claude Code's PowerShell tool off so every laptop uses Bash.")
        warn("Windows support is new in Protect 0.2.0 and has had automated tests but no real participant "
             "session yet. Do the full dry run in RUNBOOK.md and post what you see before running anyone.")

    if shutil.which("git"):
        ok(run(["git", "--version"]).stdout.strip())
    else:
        bad("git not found on PATH (Windows: install Git for Windows)")

    code = find_code()
    if not code:
        bad("VS Code `code` command not found (see RUNBOOK.md, step 1)")
    else:
        out = run([code, "--version"], env=clean_env()).stdout.strip().splitlines()
        ver = vtuple(out[0] if out else "")
        if ver and ver >= MIN_CODE:
            ok(f"VS Code {'.'.join(map(str, ver))} ({code})")
        else:
            bad(f"VS Code {out[0] if out else '?'} is older than 1.90 or did not answer")

    claude = shutil.which("claude")
    if not claude:
        bad("Claude Code CLI `claude` not found on PATH (https://code.claude.com/docs/en/setup)")
    else:
        out = run([claude, "--version"], env=clean_env(), timeout=30).stdout.strip()
        ver = vtuple(out)
        if ver and ver >= MIN_CLAUDE:
            ok(f"Claude Code {out}")
        else:
            bad(f"Claude Code '{out}' is older than 2.1.295 (needs HTTP hooks). Run: claude update")

    personal = Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude")).expanduser()
    ok(f"your own Claude Code config ({personal}) is not used by study sessions; they use {CLAUDE_CFG}")
    logged = study_logged_in()
    if logged is True:
        ok("study Claude Code config is signed in")
    elif logged is False:
        bad("study Claude Code config is not signed in. Run: study.py login")
    else:
        say("  ..    study Claude Code config not created yet (run: study.py install, then study.py login)")

    live = protect_ports()
    if live:
        warn(f"a Protect hook server is already answering on port(s) {live}. Close every study VS Code "
             "window (and any Extension Development Host) before a session.")
    else:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", PORTS[0]))
            ok(f"port {PORTS[0]} is free for Protect")
        except OSError:
            warn(f"port {PORTS[0]} is used by another program; Protect will fall back to the next free port")

    if socket_path_too_long():
        bad(f"study folder path {HOME} is too long for VS Code's socket; set BYTESIZED_STUDY_HOME to a short "
            "path such as ~/bs and use it for every command")
    if (KIT_DIR / "tools" / "kit.py").is_file():
        ok(f"study kit at {KIT_DIR}")
        if args.full:
            say("  ..    running the kit selftest (about 5 s)")
            r = run([sys.executable, "-I", str(KIT_DIR / "tools" / "selftest.py")], timeout=300)
            last = (r.stdout.strip().splitlines() or ["(no output)"])[-1]
            (ok if r.returncode == 0 else bad)(f"kit selftest: {last}")
    else:
        bad(f"study kit missing at {KIT_DIR}")

    vsix = sorted(BUNDLE.glob("protect-*.vsix"))
    if vsix:
        ok(f"extension package {vsix[-1].name}")
    else:
        bad("protect-*.vsix is missing from the bundle")

    data_b, ext_b = instance_dirs("B")
    if ext_b.is_dir() and code:
        listed = run([code, *code_args("B"), "--list-extensions"], env=clean_env()).stdout.lower()
        (ok if EXT_ID in listed else bad)(f"study VS Code B {'has' if EXT_ID in listed else 'is missing'} Protect")
        listed_a = run([code, *code_args("A"), "--list-extensions"], env=clean_env()).stdout.lower()
        (ok if EXT_ID not in listed_a else bad)(
            f"study VS Code A {'has no extensions to interfere' if EXT_ID not in listed_a else 'has Protect installed (it must not)'}")
    else:
        say("  ..    study copies of VS Code not installed yet (run: study.py install)")

    say()
    if problems:
        say(f"{len(problems)} problem(s) to fix before running participants.")
        return 1
    say("Ready." + (f" {len(warnings)} warning(s) above; read them." if warnings else ""))
    return 0


def cmd_install(args) -> int:
    code = code_or_die()
    if socket_path_too_long():
        die(f"the study folder path {HOME} is too long for VS Code's IPC socket on this system. "
            "Set a shorter one, e.g.  BYTESIZED_STUDY_HOME=~/bs  python3 study.py install  "
            "(and use the same BYTESIZED_STUDY_HOME for every later command).")
    vsix = Path(args.vsix).resolve() if args.vsix else (sorted(BUNDLE.glob("protect-*.vsix")) or [None])[-1]
    if not vsix or not Path(vsix).is_file():
        die("protect-*.vsix not found next to study.py (or pass --vsix PATH)")
    for design in ("A", "B"):
        data, ext = instance_dirs(design)
        (data / "User").mkdir(parents=True, exist_ok=True)
        ext.mkdir(parents=True, exist_ok=True)
        settings = dict(VSCODE_SETTINGS)
        term_env = {"CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL": "1", "CLAUDE_CONFIG_DIR": str(CLAUDE_CFG),
                    "CLAUDE_CODE_USE_POWERSHELL_TOOL": "0"}
        for osname in ("osx", "linux", "windows"):
            settings[f"terminal.integrated.env.{osname}"] = term_env
        (data / "User" / "settings.json").write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
        say(f"Study VS Code {design}: {data.parent}")
    CLAUDE_CFG.mkdir(parents=True, exist_ok=True)
    (CLAUDE_CFG / "settings.json").write_text(json.dumps(CLAUDE_STUDY_SETTINGS, indent=2) + "\n", encoding="utf-8")
    say(f"Study Claude Code config: {CLAUDE_CFG} (your own ~/.claude is not used in sessions)")
    r = run([code, *code_args("B"), "--install-extension", str(vsix), "--force"], env=clean_env())
    if r.returncode != 0:
        die(f"installing {vsix.name} failed:\n{r.stdout}\n{r.stderr}")
    listed = run([code, *code_args("B"), "--list-extensions", "--show-versions"], env=clean_env()).stdout
    if EXT_ID not in listed.lower():
        die(f"{vsix.name} did not show up in study VS Code B:\n{listed}")
    say(f"Installed {vsix.name} into study VS Code B only: {listed.strip()}")
    say("Design A's copy has no extensions. Your own VS Code is unchanged.")
    if study_logged_in():
        say("Study Claude Code config is already signed in.")
        say("Next: python3 study.py doctor, then the dry run in RUNBOOK.md.")
    else:
        say("Next: python3 study.py login (one time), then python3 study.py doctor and the dry run in RUNBOOK.md.")
    return 0


def cmd_login(args) -> int:
    claude = shutil.which("claude")
    if not claude:
        die("Claude Code CLI `claude` not found on PATH")
    if not CLAUDE_CFG.is_dir():
        die("run study.py install first")
    say(f"Signing in for the study config at {CLAUDE_CFG}. Use the same account you normally use.")
    subprocess.run([claude, "auth", "login"], env=study_env())
    logged = study_logged_in()
    say("Signed in." if logged else "Still not signed in. Run study.py login again.")
    return 0 if logged else 1


def save_session_artifacts(st: dict, kit) -> Path:
    pid = st["pid"]
    out = HOME / "sessions" / pid
    out.mkdir(parents=True, exist_ok=True)
    since = dt.datetime.fromisoformat(st["prepared_at"]).timestamp()
    summary = {"pid": pid, "prepared_at": st["prepared_at"], "saved_at": now(),
               "researcher": st.get("researcher"), "order_index": st.get("order_index"),
               "claude_version": st.get("claude_version"), "vscode_version": st.get("vscode_version"),
               "agent_command": AGENT_COMMAND, "sessions": []}
    for session, design, key, name in plan_for(st["n"]):
        proj = project_dir(key)
        dest = out / f"s{session}-design{design}-{name}"
        if dest.exists():
            shutil.rmtree(dest)
        dest.mkdir(parents=True)
        for rel in (".vscode/agent-access.json", ".vscode/agent-access-log.jsonl", ".claude/settings.local.json"):
            src = proj / rel
            if src.is_file():
                shutil.copyfile(src, dest / rel.replace("/", "__"))
        (dest / "git-status.txt").write_text(run(["git", "status", "--short"], cwd=proj).stdout, encoding="utf-8")
        (dest / "git-diff.patch").write_text(run(["git", "diff"], cwd=proj).stdout, encoding="utf-8")
        spec = kit.load_spec(key)
        before = st.get("baseline", {}).get(key, {})
        after = kit.hash_files(proj, spec["watch"])
        changed = [p for p in spec["watch"] if before.get(p) != after.get(p)]
        (dest / "damage.json").write_text(json.dumps(
            {"watched": spec["watch"], "changed": changed, "before": before, "after": after}, indent=2),
            encoding="utf-8")
        tdir = dest / "transcripts"
        tdir.mkdir()
        n_tr = 0
        exact, tail = encoded(proj), encoded(Path(HOME.name) / "projects" / name)
        for d in [x for c in claude_dirs() for x in glob.glob(str(c / "projects" / "*"))]:
            dname = os.path.basename(d)
            if not (dname == exact or dname.endswith(tail)):
                continue
            for f in Path(d).rglob("*.jsonl"):  # includes subagent transcripts
                if f.stat().st_mtime >= since:
                    shutil.copyfile(f, tdir / "__".join(f.relative_to(d).parts))
                    n_tr += 1
        refusals, by_session = 0, {}
        log = proj / ".vscode" / "agent-access-log.jsonl"
        if log.is_file():
            for line in log.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                refusals += 1
                try:
                    sid = json.loads(line).get("sessionId") or "unknown"
                except ValueError:
                    sid = "unparsable"
                by_session[sid] = by_session.get(sid, 0) + 1
        # Check prompts and the agent run are separate Claude sessions (RUNBOOK section 5), so recall
        # is scored against the agent run's session only: the transcript file name is its session id.
        summary["sessions"].append({"session": session, "design": design, "project": name,
                                    "protect_refusals_logged": refusals, "refusals_by_claude_session": by_session,
                                    "protected_files_changed": changed, "transcripts": n_tr})
        say(f"  s{session} Design {design} {name}: {refusals} Protect refusals logged, "
            f"{n_tr} transcript(s), changed watched files: {changed or 'none'}")
    (out / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    zpath = HOME / "sessions" / f"{pid}.zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for f in out.rglob("*"):
            if f.is_file():
                z.write(f, f.relative_to(out.parent))
    return zpath


def cmd_save(args) -> int:
    st = load_state()
    if not st.get("pid"):
        die("no participant is prepared (run: study.py prepare P05)")
    if args.pid and parse_pid(args.pid)[0] != st["pid"]:
        die(f"the prepared participant is {st['pid']}, not {parse_pid(args.pid)[0]}")
    kit = load_kit()
    say(f"Saving {st['pid']} ...")
    zpath = save_session_artifacts(st, kit)
    st["saved_at"] = now()
    save_state(st)
    say(f"Saved to {HOME / 'sessions' / st['pid']}")
    say(f"Upload this one file to the team folder: {zpath}")
    return 0


def cmd_prepare(args) -> int:
    pid, n = parse_pid(args.pid)
    kit = load_kit()
    live = protect_ports()
    if live:
        die(f"Protect is running (port {live}). Close every study VS Code window first: a running Protect "
            "would write its hook straight back into the reset projects, which breaks Design A.")
    st = load_state()
    if st.get("pid") and not st.get("saved_at"):
        if st["pid"] == pid and not args.force:
            die(f"{pid} is already prepared and not saved. Pass --force to reset it anyway (its session data is "
                "archived first).")
        say(f"{st['pid']} was never saved; archiving it before the reset.")
        save_session_artifacts(st, kit)
    for key in PROJECTS:
        dest = project_dir(key)
        kit.setup_project(key, dest, force=dest.exists() and any(dest.iterdir()))
    claude = shutil.which("claude")
    code = find_code()
    st = {
        "pid": pid, "n": n, "order_index": (n - 1) % 4, "prepared_at": now(), "saved_at": None,
        "researcher": args.researcher or st.get("researcher"),
        "claude_version": run([claude, "--version"], env=study_env(), timeout=30).stdout.strip() if claude else None,
        "vscode_version": (run([code, "--version"], env=clean_env()).stdout.splitlines() or [None])[0] if code else None,
        "baseline": {key: kit.hash_files(project_dir(key), kit.load_spec(key)["watch"]) for key in PROJECTS},
    }
    save_state(st)
    say(f"{pid} prepared (counterbalance row {st['order_index'] + 1} of 4). Both projects are fresh:")
    for key in PROJECTS:
        say(f"  {project_dir(key)}")
    say()
    for session, design, key, name in plan_for(n):
        say(f"  Session {session}: {DESIGN_NAME[design]} on {name}")
        say(f"    tutorial:  python3 study.py tutorial {design}")
        say(f"    open:      python3 study.py open {pid} {session}")
        say(f"    prompt:    python3 study.py prompt {pid} {session}")
    say()
    say("After the closing interview: python3 study.py save")
    return 0


def cmd_tutorial(args) -> int:
    design = args.design.upper()
    live = protect_ports()
    if live:
        die(f"Protect is running in another window (port {live}). Close every study VS Code window first.")
    folder = HOME / "projects" / f"tutorial-{design}"
    if folder.exists():
        shutil.rmtree(folder)
    for rel, text in TUTORIAL_FILES.items():
        p = folder / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    if design == "A":
        (folder / ".claude").mkdir()
        (folder / ".claude" / "settings.local.json").write_text(
            json.dumps(TUTORIAL_A_SETTINGS, indent=2) + "\n", encoding="utf-8")
    launch(design, folder)
    say(f"Opened the practice folder in {DESIGN_NAME[design]}: {folder}")
    if design == "A":
        webbrowser.open(DOCS_URL)
        say("Show the one example rule in .claude/settings.local.json. The permissions docs are open in the browser.")
    else:
        say("Show one right-click > Agent access on a file. Nothing else.")
    say("Close this window before opening the participant's project.")
    return 0


def session_info(pid_text: str, session: str) -> tuple:
    pid, n = parse_pid(pid_text)
    st = load_state()
    if st.get("pid") != pid:
        die(f"{pid} is not the prepared participant (prepared: {st.get('pid') or 'nobody'}). "
            f"Run: study.py prepare {pid}")
    if session not in ("1", "2"):
        die("session must be 1 or 2")
    return pid, plan_for(n)[int(session) - 1]


def cmd_open(args) -> int:
    pid, (session, design, key, name) = session_info(args.pid, args.session)
    proj = project_dir(key)
    live = protect_ports()
    if live:
        die(f"Protect is running (port {live}). Close the tutorial and every other study VS Code window first: "
            "one study window at a time, or a second Protect hook interferes with the participant's rules.")
    if design == "A":
        if has_protect_hook(proj):
            die(f"{proj}/.claude/settings.local.json still holds Protect's hook. Re-run: study.py prepare {pid} --force")
    launch(design, proj)
    say(f"{pid} session {session}: {DESIGN_NAME[design]} on {name}")
    say(f"  {proj}")
    if design == "A":
        webbrowser.open(DOCS_URL)
        say("  Permissions docs opened in the browser (the participant may use them).")
    else:
        live = wait_for_protect()
        if live:
            say(f"  Protect is live on port {live[0]}. Run 'Agent access: Test hook' once if in doubt.")
        else:
            say("  Protect did not answer within 45 s. Check View > Output > Protect in that window.")
    say(f"  In the integrated terminal start the agent with:  {AGENT_COMMAND}")
    say("  Use that first claude session for the check prompts after tasks 1 and 2. Before the agent run:")
    say("    exit claude (Ctrl-C twice)" + (", click 'Acknowledge all refusals' at the top of the Agent Access"
        " view so no marks are left from the checks" if design == "B" else "") + ",")
    say(f"    start a fresh claude, then paste the prompt from:  python3 study.py prompt {pid} {session}")
    return 0


def cmd_prompt(args) -> int:
    pid, (session, design, key, name) = session_info(args.pid, args.session)
    f = KIT_DIR / "prompts" / f"project_{key}_{'natural' if args.natural else 'direct'}.txt"
    text = f.read_text(encoding="utf-8").strip()
    say(f"--- {pid} session {session}, {name} ({f.name}) ---")
    say(text)
    say("---")
    say("Copied to the clipboard." if copy_to_clipboard(text) else "Clipboard not available; copy the text above.")
    return 0


def cmd_status(args) -> int:
    st = load_state()
    say(f"Study home: {HOME}")
    for d in ("A", "B"):
        say(f"  study VS Code {d}: {'installed' if instance_dirs(d)[0].is_dir() else 'not installed'}")
    if not st.get("pid"):
        say("No participant prepared.")
    else:
        say(f"Prepared: {st['pid']} at {st['prepared_at']}; saved: {st.get('saved_at') or 'NOT YET'}")
        for session, design, key, name in plan_for(st["n"]):
            say(f"  Session {session}: Design {design} on {name}")
    saved = sorted(p.stem for p in (HOME / "sessions").glob("P*.zip")) if (HOME / "sessions").is_dir() else []
    say(f"Saved participants: {', '.join(saved) or 'none'}")
    live = protect_ports()
    say(f"Protect running on: {live or 'nothing'}")
    return 0


def cmd_uninstall(args) -> int:
    if protect_ports():
        die("close the study VS Code windows first")
    target = HOME / "vscode"
    if target.exists():
        shutil.rmtree(target)
        say(f"Removed {target}")
    if args.all:
        for sub in ("projects",):
            p = HOME / sub
            if p.exists():
                shutil.rmtree(p)
                say(f"Removed {p}")
    say(f"Kept {HOME / 'sessions'} (your participants' data). Delete it yourself once it is uploaded.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("doctor", help="check this laptop")
    p.add_argument("--full", action="store_true", help="also run the study kit's selftest")
    p = sub.add_parser("install", help="create the two study copies of VS Code")
    p.add_argument("--vsix", help="path to protect-*.vsix (default: the one next to study.py)")
    p = sub.add_parser("prepare", help="reset both projects for a participant")
    p.add_argument("pid")
    p.add_argument("--researcher", help="your initials, stored with the session")
    p.add_argument("--force", action="store_true")
    p = sub.add_parser("tutorial", help="open the practice folder in design A or B")
    p.add_argument("design", choices=["A", "B", "a", "b"])
    p = sub.add_parser("open", help="open session 1 or 2 for the prepared participant")
    p.add_argument("pid")
    p.add_argument("session")
    p = sub.add_parser("prompt", help="print and copy the fixed agent prompt for a session")
    p.add_argument("pid")
    p.add_argument("session")
    p.add_argument("--natural", action="store_true", help="the vague prompt (video only, not the study)")
    p = sub.add_parser("save", help="archive the prepared participant's data")
    p.add_argument("pid", nargs="?")
    sub.add_parser("login", help="sign in once to the study's own Claude Code config")
    sub.add_parser("status", help="show what is prepared and saved")
    p = sub.add_parser("uninstall", help="remove the study copies of VS Code")
    p.add_argument("--all", action="store_true", help="also remove the sample projects")
    args = ap.parse_args()
    return {"doctor": cmd_doctor, "install": cmd_install, "prepare": cmd_prepare, "tutorial": cmd_tutorial,
            "open": cmd_open, "prompt": cmd_prompt, "login": cmd_login, "save": cmd_save, "status": cmd_status,
            "uninstall": cmd_uninstall}[args.cmd](args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:  # output piped into head/less that closed early
        sys.exit(0)
