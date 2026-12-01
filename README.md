# Protect — agent access in the VS Code Explorer

Team ByteSized · CAP5178 Human-Computer Interaction, USF, Fall 2026 · Part 2 implementation.

Protect lets a developer set what a coding agent (Claude Code) may do with each file or folder, from the place they already look: the Explorer. Right-click → **Agent access** → Full access / Read-only / Blocked. The extension writes the matching Claude Code deny rules, registers itself as a Claude Code hook, refuses the agent when it crosses a line, and shows the refusal on the file, in the status bar, and in an **Agent Access** view. No prompt interrupts the agent; the agent is told why it was refused and asked to leave the decision to the user.

## How it works

```
 Explorer (badges R / B, !R / !B)        Agent Access view        status bar
        ▲                                    ▲                        ▲
        └──────────── extension (TypeScript, runs inside VS Code) ────┘
                 │                                   ▲
   writes        │                                   │ HTTP POST per tool call
                 ▼                                   │ (PreToolUse, PermissionDenied)
 .vscode/agent-access.json   .claude/settings.local.json ◄──── Claude Code CLI (auto mode)
 (rules: path → level)       (deny rules = backstop; hook registration)
```

1. **Rules store** `.vscode/agent-access.json`: `{ "version": 1, "rules": { "data/raw": "blocked", ".env": "blocked", "data/processed": "readonly" } }`. A folder level covers everything under it; a child may carry its own level (override, either direction).
2. **Backstop** `.claude/settings.local.json`: the extension always writes four deny rules that keep the agent out of the policy files themselves. The path rules (`Read(/data/raw/**)`, `Edit(/data/raw/**)`, `Edit(/data/processed/**)`, …) are written **only while the hook is offline**: when the extension starts without a free port, and when the window closes (`deactivate` swaps the hook entries for the full rule set), so files stay protected while VS Code is closed. While the hook is live they are left out on purpose: Claude Code checks deny rules before PreToolUse hooks (observed on 2.1.333; 2.1.318 still ran the hook first), so a path rule would refuse a Read or Edit before Protect saw it, and the refusal would never reach the Explorer. If VS Code crashes instead of closing, the files are unprotected until it reopens. The file is added to `.gitignore`.
3. **Hook**: the extension listens on `http://127.0.0.1:48731/` (next free port up to +10) and registers itself in the same settings file as an HTTP `PreToolUse` hook for `Read|Edit|Write|NotebookEdit|Glob|Grep|Bash` and as a `PermissionDenied` hook. On every tool call Claude Code POSTs the event; the extension maps the paths the call touches to rules and answers `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "Protect: \"…\" is blocked for the agent by the user. …"}}` or `{}`.
4. **Refusals** are appended to `.vscode/agent-access-log.jsonl` and shown live: the badge becomes `!R` / `!B` and the row takes the theme's warning / error color until the refusal is clicked in the view; the status bar shows `N refused · M protected` with a warning background; the Agent Access view opens by itself on the first refusal of a session and lists the agent's own one-line description of what it was trying.

## Requirements

- macOS (tested on macOS 26 / Darwin 25). Linux should work; Windows paths untested.
- VS Code ≥ 1.90, Node ≥ 22 (built with Node 25; the test runner's glob needs 21+), npm.
- Claude Code ≥ 2.1.295 (HTTP hooks and `onFailure`; built against 2.1.318), signed in, run from the integrated terminal.

## Run it

```bash
cd FinalProject/protect
npm install
npm test                  # 107 unit tests: rules, Bash + PowerShell parsing, decisions, settings writer, log, server
npm run test:integration  # 10 tests inside a real VS Code + a post-exit backstop check
                          #   (VSCODE_EXECUTABLE=/path/to/Code reuses an installed VS Code)
python3 study/test_study.py                      # 17 study.py tests (BYTESIZED_GUI_TEST=1 opens a study window)
python3 -I study/kit/tools/selftest.py           # study kit selftest (167 checks)
python3 study/ci_agent_check.py                  # real Claude Code, Design A + B (uses tokens)
npm run watch             # keep tsc running
```

Run `scripts/launch-devhost.sh` (resets the demo, compiles, opens the Extension Development Host with a clean environment), or open the `protect` folder in VS Code and press **F5**. Do not launch the Dev Host from a shell that is itself inside a Claude Code session without the script: the Dev Host's terminals inherit `CLAUDE_CODE_*` variables and a `claude` started there runs as a child session with transcript saving off. The Extension Development Host opens `demo/EXAMPLE-PROJECT`. In that window:

1. Right-click `.env` → Agent access → Blocked. Badge `B` appears; `.claude/settings.local.json` holds the hook entry (the path deny rules appear there when the window closes).
2. Right-click `data/raw` → Blocked; `data/processed` → Read-only.
3. Open the integrated terminal, run `claude` (auto mode), paste the prompt from `demo/PROMPT.md`.
4. Watch: refused attempts turn badges into `!B` / `!R`, the status bar goes amber, the Agent Access view opens with the list.
5. Click a refusal in the view: the file is revealed and the mark clears.

`Agent access: Test hook` (Command Palette) posts a synthetic call to the endpoint and reports the verdict, so a session can be checked in ten seconds.

### Version A (baseline for the study)

Run `Agent access: Remove hook and rules (Version A mode)` or delete `.claude/settings.local.json`, close the Dev Host, and open `demo/EXAMPLE-PROJECT` in a plain VS Code window. Participants protect files by editing `.claude/settings.local.json` by hand with the Claude Code permissions docs open. `scripts/reset-demo.sh` resets the demo between participants.

`.github/workflows/ci.yml` runs all of the above except the real agent on Ubuntu, macOS and Windows
for every push; a manual run with the `agent` box ticked (and an `ANTHROPIC_API_KEY` secret) also
runs `study/ci_agent_check.py` on Windows (PowerShell tool off and on) and macOS.

### Study bundle (running the evaluation on other laptops)

```bash
npm run package                                   # dist/protect-0.1.0.vsix
study/build-bundle.sh "../agent-access-study-kit (1).zip"   # dist/ByteSized-Study-Bundle.zip
```

The bundle holds the `.vsix`, the study kit, `study.py`, `RUNBOOK.md` and `results-template.csv`.
On each researcher's laptop `study.py install` creates two isolated copies of VS Code
(`--user-data-dir` / `--extensions-dir`): A with no extensions, B with only Protect. Claude Code in
those windows runs with its own `CLAUDE_CONFIG_DIR`, so the researcher's plugins, hooks, rules and
skills never reach a participant. `study.py prepare/open/prompt/save` reset the kit projects, pick the
counterbalanced order from the participant id, and archive logs, transcripts and a damage check.
See `study/RUNBOOK.md`.

## Coverage

| Agent action | Refused by |
|---|---|
| `Read`, `Glob`, `Grep` on a Blocked path or into a folder holding one | hook (Claude Code `Read(...)` deny rule while VS Code is closed) |
| `Edit`, `Write`, `NotebookEdit` on Blocked or Read-only | hook (`Edit(...)` deny rule while VS Code is closed) |
| Bash `cat/head/tail/sed/tee/…` and redirections `> file` | hook, and Claude Code applies Read/Edit rules to these commands |
| Bash `rm`, `mv`, `cp`, `touch`, `chmod`, `mkdir`, `sed -i`, `dd of=`, `find -delete/-exec`, `tar -x`, `git checkout/restore/rm/clean`, `bash -c "…"`, `eval`, `cd x && …` | hook only |
| Writes to `.vscode/agent-access.json`, `.claude/settings*.json`, `~/.claude/settings*.json` | hook and deny rules, always |
| `Glob` at a folder above a Blocked file (names only, no contents) is allowed; `Grep` there is refused | by design |
| PowerShell tool (Windows): `Get-Content`/`gc`/`type`, `Remove-Item`/`del`, `Set-Content`, `Out-File`, `New-Item`, `Copy-Item`, `Move-Item`, `Get-ChildItem -Recurse`, any `Export-*`/`Expand-*`-style write cmdlet; Windows `\` paths and Git Bash `/c/...` paths | hook |
| Commands Protect cannot read: undecodable `-EncodedCommand`, `-Command -` (stdin), `iex`/`-Command` text built at run time (`$`, `(`, `{`), `cmd /c` with `%VAR%`, shells nested more than three deep | hook refuses them (fail closed) |
| Scripts that open files themselves (`python script.py`), `$VAR` / `$(…)` substitutions in plain Bash commands, MCP tools | **not covered** (fail-open by design; the backstop rules still apply to recognized file commands while VS Code is closed) |

Design rule: the hook never fails closed. If the extension is not running after a normal close, the deny rules written at close protect the files; no `!` marks appear.

## Files

- `src/core/` pure Node, unit-tested: `rules.ts` store, `paths.ts`, `bash.ts` command → paths, `decide.ts` event → deny/allow, `settingsWriter.ts` backstop + hook registration, `refusals.ts` log.
- `src/server.ts` loopback HTTP endpoint. `src/decorations.ts`, `src/view.ts`, `src/statusbar.ts`, `src/commands.ts`, `src/extension.ts` VS Code layer.
- `demo/EXAMPLE-PROJECT` study/demo workspace (fake data), `demo/PROMPT.md` fixed study prompt, `scripts/reset-demo.sh`.
- `docs/superpowers/plans/` implementation plan; design in `../part2/2026-11-09-protect-design.md`.

## Colors and badges

At rest a protected item shows only a letter badge, `R` or `B`, in the default foreground. Color appears only after the agent is refused: `list.warningForeground` for read-only, `list.errorForeground` for blocked, the same tokens VS Code's Problems panel uses, until the user looks at the refusal. This follows the Part 1 critique that a red filename reads as "this file has an error".

## Acknowledgments

Built with help from Claude (Anthropic) for design review, code, and tests; the team reviewed and tested every part. Icons are VS Code Codicons.
