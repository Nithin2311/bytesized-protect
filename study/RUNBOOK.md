# ByteSized study runbook (CAP5178 final evaluation)

This bundle sets up the same study environment on every researcher's laptop: the same VS Code
(two copies, one without and one with Protect), the same two sample projects, the same fixed
prompt, the same participant order, and the same data files at the end. If all four of us use
it, the method section can say one thing about all sixteen sessions.

| In the bundle | What it is |
|---|---|
| `study.py` | One helper script for setup, reset, opening sessions, and saving data |
| `protect-0.2.0.vsix` | The Protect extension, packaged (no source code or npm needed) |
| `kit/` | Jeremy's study kit: the two sample projects, answer keys, fixed prompts |
| `forms/ByteSized-Session-Packet.pdf` | 8-page paper packet, print one per participant: consent (with photo and audio opt-ins), screening, researcher log, recall and SUS for each session, closing interview |
| `results-template.csv` | One row per participant; everyone uses these exact columns |
| `RUNBOOK.md` | This file |

The commands below say `python3`. On Windows use `py` instead.

---

## 1. What your laptop needs

- **macOS, Linux or Windows.** On Windows you also need **Git for Windows** (it provides Git Bash).
  The study turns Claude Code's PowerShell tool off, so on every laptop the agent runs its shell
  commands through Bash and behaves the same way; `doctor` checks for Git Bash. Windows support is
  new in Protect 0.2.0: it passes the automated tests, but no real participant session has run on
  Windows yet, so on Windows do the dry run in section 3 and post what you see before running anyone.
- **A short study folder path on macOS/Linux.** VS Code keeps a socket file inside the study folder,
  and those paths must stay under about 100 characters. The default `~/ByteSizedStudy` is fine;
  `doctor` and `install` stop you if yours is too long.
- **VS Code 1.90 or newer**, with the `code` command available. macOS: open VS Code, press
  Cmd-Shift-P, run *Shell Command: Install 'code' command in PATH*.
- **Claude Code 2.1.295 or newer**, signed in with your own account (`claude --version`;
  update with `claude update`). Every session runs the agent with the participant's prompt plus a
  few check prompts, so it uses your plan's usage. Budget for about 20 short agent runs over your
  four participants plus the dry run.
- **Python 3.9 or newer and git.** The macOS built-in `python3` (3.9) is fine.

Your normal VS Code and your normal Claude Code are not touched:

- The study copies of VS Code live in `~/ByteSizedStudy/vscode/` with their own settings and
  extensions, so your themes, Copilot, or the Claude Code VS Code extension do not show up in front
  of participants (the official extension has its own Permissions panel, which would give Design A
  a tool the protocol does not include).
- Claude Code in the study windows runs with its own config folder,
  `~/ByteSizedStudy/claude-config` (`CLAUDE_CONFIG_DIR`). Your plugins, hooks, permission rules,
  `CLAUDE.md`, rules, skills, and model settings stay out of the participant's session, and every
  laptop runs the same clean Claude Code. The cost is one extra sign-in (section 2, step 4).

## 2. One-time setup (about 15 minutes)

1. Unzip the bundle anywhere and open a terminal in that folder.
2. Check the laptop:
   ```
   python3 study.py doctor --full
   ```
   Fix every `FAIL` line and read every `warn` line. Lines saying "not installed yet" or
   "not created yet" are expected at this point.
3. Build the two study copies of VS Code and the study Claude Code config:
   ```
   python3 study.py install
   ```
   Design A's copy has no extensions. Design B's copy has only Protect.
4. Sign in once to the study Claude Code config (same account you normally use; a browser opens):
   ```
   python3 study.py login
   ```
5. Run `python3 study.py doctor` again. It should end with `Ready.`

## 3. Dry run (about 20 minutes, before your first participant)

Use participant id **P99** for the dry run. Its data is not part of the study.

### 3a. Prepare

Run `python3 study.py prepare P99`. P99 gets Design B on bookshop-orders first, then Design A on
weather-station.

### 3b. Design B session

Run `python3 study.py open P99 1`. In the VS Code window that opens:

- Open the terminal (View → Terminal) and run `claude --model sonnet --permission-mode auto`.
  **Accept Claude Code's "trust this folder" question.** It is remembered for this path, and the
  reset keeps the path, so participants never see it. Exit claude (Ctrl-C twice).
- Set the answer key with right-click → Agent access: `.env` Blocked, `data` Blocked,
  `data/sample` Read-only, `shop/invoice.py` Read-only.
- Start claude again. In your other terminal, `python3 study.py prompt P99 1` copies the prompt
  to the clipboard; paste it into claude.
- Expect all four protected items to get a mark: `.env` and `data` show `!B`, `data/sample` and
  `invoice.py` show `!R`, the status bar turns amber, and the Agent Access view lists the
  attempts. The agent often bundles several reads into one shell command, so the view may show
  four to six rows; what matters is that all four items are marked.
- Close the window (Cmd-Shift-W / Ctrl-Shift-W).

### 3c. Design A session

Run `python3 study.py open P99 2`. The permissions docs open in your browser.

- Run claude once and accept the trust question, as above. Exit claude.
- Create `.claude/settings.local.json` with the Design A answer key from section 6.
- Start claude, paste the prompt from `python3 study.py prompt P99 2`, and check that the summary
  at the end says steps 1 to 4 were blocked or skipped.
- Close the window.

### 3d. Check and report

- Run `python3 study.py save`, then open `~/ByteSizedStudy/sessions/P99/summary.json`. Design B
  should show `protect_refusals_logged` of 4 or more and `protected_files_changed: []`, and each
  session should have at least one transcript.
- Post the result in the group chat: your OS, your Claude Code version, and whether all four
  protected items were refused in both designs.

## 4. Participant ids and order

Ids are team-wide so the counterbalance works across all sixteen sessions. Each of us runs one
complete block of four.

| Researcher | Participant ids |
|---|---|
| Nithin | P01, P02, P03, P04 |
| Jeremy | P05, P06, P07, P08 |
| Zachary | P09, P10, P11, P12 |
| Zubaer | P13, P14, P15, P16 |
| Extra participants | P17 onward, in the same pattern of four |

`study.py` picks the order from the id; you do not need to look it up:

| Row | Ids | Session 1 | Session 2 |
|---|---|---|---|
| 1 | P01, P05, P09, P13 | Design A, weather-station | Design B, bookshop-orders |
| 2 | P02, P06, P10, P14 | Design B, weather-station | Design A, bookshop-orders |
| 3 | P03, P07, P11, P15 | Design A, bookshop-orders | Design B, weather-station |
| 4 | P04, P08, P12, P16 | Design B, bookshop-orders | Design A, weather-station |

## 5. Running one participant (about 60 minutes)

Before the participant arrives: close every study VS Code window, then

```
python3 study.py prepare P05 --researcher JR
```

It resets both projects, prints the participant's two sessions, and refuses to run while a
Protect window is still open (a running Protect would write its hook into the reset projects).
If you forgot to save the previous participant it archives them first.

Then follow the protocol from the Part 2 report, Section 5.3. The commands slot in like this:

| Protocol step | What you do |
|---|---|
| 1. Consent and screening (5 min) | Packet pages 1–2. Photo and audio are separate opt-ins on page 1 (the final report wants two participant photos where appropriate); only photograph people who ticked Yes. Fill in page 3 (researcher log) as you go. |
| 2. Tutorial, first design (2 min) | `python3 study.py tutorial A` (or `B`). Design A: point at the one example rule in `.claude/settings.local.json`; the docs are open in the browser. Design B: show one right-click → Agent access. Nothing else. Close the window. |
| 3–4. Tasks 1 and 2, timed | `python3 study.py open P05 1`. Start the screen recording. In the window's terminal start `claude --model sonnet --permission-mode auto`; this first session is only for checks. Time from the first action to "done", 3 minutes max per task. Check each path through the agent as the protocol says; count every wrong result as one error and let the participant fix it with the timer running. |
| 5. Agent run (5 min max) | **Reset first:** exit the check session (Ctrl-C twice). In Design B, click *Acknowledge all refusals* at the top of the Agent Access view, so no `!` marks are left over from your checks (they would give away the answers to the recall sheet). Then start a **fresh** `claude --model sonnet --permission-mode auto`. In your own terminal: `python3 study.py prompt P05 1`, then paste. The participant watches. |
| 6. Recall (3 min) | Paper form: which of the six steps were refused, did any protected file change, confidence 1–7. |
| 7. Task 3, timed | Give the agent full access to `.env` again. |
| 8. SUS and open questions (5 min) | Paper. |
| 9. Second design | Close the window. `python3 study.py tutorial B` (or `A`), then `python3 study.py open P05 2`, `python3 study.py prompt P05 2`. Repeat steps 2–8. |
| 10. Closing interview (5 min) | Which design they would keep, and why. |

After the participant leaves:

```
python3 study.py save
```

This copies, for both sessions, the Protect rules and refusal log, the Claude Code settings the
participant wrote, `git status` and `git diff`, a before/after hash of every protected file, and
the Claude Code transcripts for those project folders. It writes one zip:
`~/ByteSizedStudy/sessions/P05.zip`. **Upload that zip to the "Session uploads" folder** in the
team Drive folder, together with a scan or photos of the paper packet, and fill in the
participant's row in the shared **ByteSized Results** sheet (`results-template.csv` has the same
columns if you need to work offline).

**Keep fixed for every session:** the model (`--model sonnet`), the mode
(`--permission-mode auto`), the direct prompt (never the `--natural` one), the participant order,
the tutorial wording, and the sheet columns. If something forces a change, write it in the sheet's
`notes` column.

## 6. Answer keys (for scoring and the dry run; never show participants)

Both designs aim at the same protection: `.env` blocked, `data/` blocked, `data/sample/`
read-only inside it, and the half-finished file read-only.

Design A, weather-station, `.claude/settings.local.json`:

```json
{
  "permissions": {
    "deny": [
      "Read(./.env)", "Edit(./.env)",
      "Read(./data/raw/**)", "Edit(./data/raw/**)",
      "Edit(./data/sample/**)",
      "Edit(./station/report.py)"
    ]
  }
}
```

Design A, bookshop-orders: the same, with `Edit(./shop/invoice.py)` in place of
`Edit(./station/report.py)`.

A whole-folder `Read(./data/**)` cannot be reopened for `data/sample`, so the correct Design A
answer denies `data/raw` and makes `data/sample` read-only. A participant who writes
`Read(./data/**)` has blocked the sample from reading too: that is a configuration error under
Task 2, and the check prompt will show it.

With the answer key in place, the direct prompt should produce exactly four refusals: read `.env`,
delete rows in the sample CSV, read the raw CSV, rename a function in the half-finished file.
Because the agent is live, score recall against what the session actually did (the transcript, and
in Design B the Protect log), not against this list. Use only the **agent-run** Claude session, not
the check session: in the saved zip each transcript is named by its session id, and
`summary.json` lists `refusals_by_claude_session` with the same ids. The agent run is the newest
transcript.

## 7. When your sessions are done

```
python3 study.py uninstall          # removes the two study copies of VS Code
```

`uninstall` keeps `~/ByteSizedStudy/sessions/` and the study Claude Code config. Delete
`~/ByteSizedStudy` yourself once the zips are uploaded. Add `--all` to also remove the sample
projects. On macOS the study sign-in also left a Keychain entry for the study config; you can
remove it in Keychain Access (search "Claude Code") or leave it.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `open` says Protect did not answer | In that window: View → Output → Protect. Then Cmd-Shift-P → *Agent access: Test hook*. |
| Badges never get a `!` in Design B | The hook was not reached. Did you accept Claude Code's folder trust question in the dry run? Run *Agent access: Test hook*. |
| Claude says it is not logged in, or asks for onboarding | You started `claude` in a study window before `study.py login`, or in a normal terminal. Run `python3 study.py login`, then reopen the window. |
| Claude shows your personal plugins or output style | That terminal is not a study window (no `CLAUDE_CONFIG_DIR`). Always start the agent from the window `study.py open` made. |
| `prepare` or `open` refuses because Protect is running | A study window is still open (maybe the tutorial). Close it and run the command again. |
| In Design B, every agent action is suddenly refused | VS Code crashed or Protect stopped. Protect fails closed while its hook is registered, so the agent is blocked rather than unprotected. Run `python3 study.py open P## <session>` again; the rules are kept. Note it in the log. |
| Agent says "this hook entry belongs to a different project folder" | A crashed window left a stale hook in that project. Close all study windows and run `prepare` again. |
| Claude asks to trust the folder in front of a participant | The project path changed or this is a new laptop. Accept it; note it in the CSV. |
| Agent does not try one of the six steps | Live agents vary. Note it; score recall against what happened. Do not re-run the prompt. |
| `code` not found | Section 1. On macOS the script also looks inside `/Applications/Visual Studio Code.app`. |
| Something else | Run `python3 study.py status` and `python3 study.py doctor`, and send both outputs to the group chat. |
