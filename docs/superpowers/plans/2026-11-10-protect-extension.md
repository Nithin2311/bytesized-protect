# Protect VS Code Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A VS Code extension that lets a user set Full / Read-only / Blocked agent access on Explorer items, enforces it against a live Claude Code session through an HTTP PreToolUse hook plus deny-rule backstop, and shows every refusal on the file, in the status bar, and in an Agent Access view.

**Architecture:** Pure-Node core (`src/core/*`: rules store, path helpers, Bash target extraction, decision, settings writer, refusal log) with no `vscode` import so it is unit-tested with `node --test`. A thin `vscode` layer (`src/extension.ts`, `decorations.ts`, `view.ts`, `statusbar.ts`, `commands.ts`) wires the core to the Explorer. `src/server.ts` hosts the hook endpoint on 127.0.0.1 and turns deny decisions into refusal records.

**Tech Stack:** TypeScript 5, `@types/vscode` ^1.90, `@types/node`, Node 25 built-in `node:test` + `node:assert`, `tsc` only (no bundler), VS Code Extension Development Host (F5). Git repo at `FinalProject/protect/`.

**Spec:** `../../../../part2/2026-11-09-protect-design.md` (FinalProject/part2/2026-11-09-protect-design.md)

## Global Constraints

- macOS only; Claude Code 2.1.318 CLI in the integrated terminal; VS Code engine `^1.90.0`.
- Rules store: `.vscode/agent-access.json` = `{ "version": 1, "rules": { "<rel path>": "full" | "readonly" | "blocked" } }`; `full` is stored only as an override under a ruled ancestor.
- Backstop file: `.claude/settings.local.json`; managed keys only: our `permissions.deny` entries and our `hooks.PreToolUse` / `hooks.PermissionDenied` entries whose `url` starts with `http://127.0.0.1:<port>/`. Everything else in the file is preserved byte-for-byte in meaning.
- Deny rule strings: Blocked file `Read(/rel)`; Blocked dir `Read(/rel/**)`; Read-only file `Edit(/rel)`; Read-only dir `Edit(/rel/**)`. Leading `/` = project-relative.
- Hook matcher string: `Read|Edit|Write|NotebookEdit|Glob|Grep|Bash`. Hook `timeout`: 5. Default port 48731, fallback +1..+10.
- Deny response body: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<reason>"}}`. No-opinion body: `{}`. Always HTTP 200.
- Deny reason copy: `Protect: "<rel>" is <blocked|read-only> for the agent by the user. Do not retry or work around it. If you need it, tell the user to change its access in the Explorer (right-click > Agent access).`
- Badges: `R` / `B`; after an unacknowledged refusal `!R` / `!B` with `ThemeColor('list.warningForeground')` / `ThemeColor('list.errorForeground')`. No color at rest. Inherited children show the same letter.
- No modal dialogs. No `ask`. Fail-open: a server bind failure never blocks the agent.
- Refusal log: `.vscode/agent-access-log.jsonl`, one JSON object per line.

## Review Focus

1. `rm -rf data` when `data/raw` is Blocked: an ancestor write must be denied (Task 4 test `denies write to ancestor of protected path`).
2. `ls .` / `cat README.md` when `.env` is Blocked at the root: plain reads of an ancestor must NOT be denied (Task 4 test `allows non-recursive read of ancestor`).
3. Rules file edited by hand to invalid JSON: store must fall back to empty rules and not crash activation (Task 2 test `load tolerates invalid json`).
4. `.claude/settings.local.json` already has user deny rules and a user hook: writer must keep them and only replace ours (Task 5 test `preserves foreign entries`).
5. Hook POST arrives with a `cwd` outside the workspace (another project open in the same terminal): server must answer `{}` (Task 7 test `ignores events from other cwd`).

---

### Task 1: Scaffold the extension and prove F5 works

**Files:**
- Create: `package.json`, `tsconfig.json`, `.vscode/launch.json`, `.gitignore`, `src/extension.ts`, `README.md`

**Interfaces:**
- Produces: `npm run compile` → `out/`; `npm test` → `tsc -p ./ && node --test out/test/`; `activate(context)` logs `Protect activated`.

- [ ] **Step 1: Write `package.json`** with `name: protect`, `displayName: Protect — Agent access`, `publisher: bytesized`, `engines.vscode: ^1.90.0`, `main: ./out/extension.js`, `activationEvents: ["onStartupFinished"]`, scripts `compile`, `watch`, `test` as above, devDependencies `typescript ^5.6`, `@types/vscode ^1.90.0`, `@types/node ^22`. Empty `contributes` for now.
- [ ] **Step 2: Write `tsconfig.json`**: `module commonjs`, `target ES2022`, `lib ["ES2022"]`, `outDir out`, `rootDir .`, `include ["src", "test"]`, `strict true`, `sourceMap true`, `types ["node"]`.
- [ ] **Step 3: Write `.vscode/launch.json`** with one configuration `Run Extension`: `type extensionHost`, `args ["--extensionDevelopmentPath=${workspaceFolder}", "${workspaceFolder}/demo/EXAMPLE-PROJECT"]`, `outFiles ["${workspaceFolder}/out/**/*.js"]`, `preLaunchTask` omitted (run `npm run watch` manually).
- [ ] **Step 4: Write `src/extension.ts`** exporting `activate(context: vscode.ExtensionContext)` that creates an output channel `Protect` and logs `Protect activated`, and `deactivate()`.
- [ ] **Step 5: `.gitignore`**: `node_modules/`, `out/`, `demo/EXAMPLE-PROJECT/.claude/settings.local.json`, `demo/EXAMPLE-PROJECT/.vscode/agent-access-log.jsonl`.
- [ ] **Step 6: Run** `npm install && npm run compile`. Expected: `out/src/extension.js` exists, no errors.
- [ ] **Step 7: Commit** `git init && git add -A && git commit -m "chore: scaffold Protect extension"`.

### Task 2: Path helpers and rules store

**Files:**
- Create: `src/core/paths.ts`, `src/core/rules.ts`, `test/rules.test.ts`

**Interfaces:**
- Produces (`paths.ts`): `toRel(root: string, abs: string): string | null` (posix `/`-separated, no leading `./`, `null` if outside root); `isAncestor(a: string, b: string): boolean` (rel paths; `a === ''` is root and ancestor of everything); `parentOf(rel: string): string | null`.
- Produces (`rules.ts`): `type Level = 'full' | 'readonly' | 'blocked'`; `interface Effective { level: Level; source: string | null }` (`source` = rel path of the rule that applies, `null` when no rule); `class RuleStore { constructor(root: string); load(): void; save(): void; rules(): Map<string, Level>; set(rel: string, level: Level): void; clear(rel: string): void; effective(rel: string): Effective; protectedCount(): number; hasPermissiveDescendant(rel: string): boolean; onChange(cb: () => void): () => void }`. `set(rel,'full')` when no ruled ancestor is the same as `clear(rel)`. `effective` walks `rel`, then each ancestor, and returns the first rule found; a stored `full` returns `{level:'full', source: rel}`.

- [ ] **Step 1: Write failing tests** in `test/rules.test.ts` (use `fs.mkdtempSync` roots):
  - `effective returns full with null source when no rules`
  - `folder rule covers descendants` → `set('data/raw','blocked')`; `effective('data/raw/survey.csv')` = `{level:'blocked', source:'data/raw'}`
  - `child override wins` → add `set('data/raw/public.csv','full')`; `effective('data/raw/public.csv').level === 'full'`; `hasPermissiveDescendant('data/raw') === true`
  - `set full without ruled ancestor removes rule`
  - `save then load round-trips` and file content equals `{"version":1,"rules":{...}}`
  - `load tolerates invalid json` → write `{oops` to the file; `load()` does not throw; `rules().size === 0`
  - `toRel returns null outside root`; `toRel` strips `./` and uses `/`
- [ ] **Step 2: Run** `npm test`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** `paths.ts` and `rules.ts`. Store file path: `<root>/.vscode/agent-access.json`; create `.vscode/` on save. `protectedCount()` = number of rules with level ≠ `full`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): rules store and path helpers`.

### Task 3: Bash target extraction

**Files:**
- Create: `src/core/bash.ts`, `test/bash.test.ts`

**Interfaces:**
- Produces: `interface BashTargets { reads: string[]; writes: string[]; recursiveReads: string[] }` (absolute paths, resolved against `cwd`; glob tokens reduced to their static prefix); `extractBashTargets(command: string, cwd: string): BashTargets`.
- Rules the implementer follows: split on `|`, `||`, `&&`, `;`, newline, respecting single/double quotes. Per segment: skip leading `VAR=val` and `sudo`, `env`, `time`, `nohup`. Redirection targets `>`, `>>`, `2>`, `&>` → writes; `<` → reads. Command classes: writes-all-args: `rm`, `rmdir`, `mv`, `touch`, `truncate`, `chmod`, `chown`, `mkdir`, `tee`, `ln`, `sed` only when an `-i`/`--in-place` flag is present; `cp`/`rsync` → last arg write, others read; recursive-reads: `grep` with `-r`/`-R`/`--recursive`, `rg`, `find`, `tar`, `zip`, `du`, `cp -r`/`-R` sources; everything else: path-like args are reads. Tokens starting with `-` are flags (except `-` alone). `cd` is ignored (documented limitation). Path-like = any non-flag token after resolution; callers filter by workspace.

- [ ] **Step 1: Write failing tests** (`cwd = '/w'`):
  - `cat .env | grep KEY` → reads includes `/w/.env`
  - `echo x > .env` → writes includes `/w/.env`
  - `rm -rf data/raw` → writes includes `/w/data/raw`
  - `sed -i 's/a/b/' src/app.py` → writes `/w/src/app.py`; `sed 's/a/b/' src/app.py` → reads only
  - `cp data/raw/survey.csv /tmp/x` → reads `/w/data/raw/survey.csv`, writes `/tmp/x`
  - `grep -r KEY data` → recursiveReads `/w/data`; `grep KEY data/raw/notes.txt` → reads
  - `rm data/raw/*.csv` → writes `/w/data/raw`
  - `python3 scripts/run.py data/processed/out.csv` → reads both
  - `FOO=1 npm test && cat "data/raw/my file.txt"` → reads `/w/data/raw/my file.txt`
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `extractBashTargets`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): bash target extraction`.

### Task 4: Decision engine

**Files:**
- Create: `src/core/decide.ts`, `test/decide.test.ts`

**Interfaces:**
- Consumes: `RuleStore`, `extractBashTargets`, `toRel`, `isAncestor`.
- Produces: `interface HookEvent { hook_event_name: string; tool_name: string; tool_input: Record<string, unknown>; cwd: string; session_id?: string; tool_use_id?: string; agent_id?: string; reason?: string }`; `interface Hit { rel: string; rulePath: string; level: 'readonly' | 'blocked'; access: 'read' | 'write' }`; `interface Decision { deny: boolean; reason?: string; hits: Hit[] }`; `decide(event: HookEvent, store: RuleStore, root: string): Decision`; `denyReason(rel: string, level: 'readonly'|'blocked'): string` (exact copy from Global Constraints).
- Access per tool: `Read`, `Glob`, `Grep` → read of `file_path` / `path` (default `cwd` for Glob/Grep: treat as recursive read of that dir); `Edit`, `Write`, `NotebookEdit` → write of `file_path`; `Bash` → from `extractBashTargets`. Candidate outside root → ignored.
- Deny logic per candidate `(rel, access)`: `e = store.effective(rel)`; blocked → deny for read and write; readonly → deny for write only. Ancestor case: if the candidate is an ancestor of any rule path with level ≠ full: write → deny (level of the strictest descendant); recursive read → deny if any descendant is blocked; plain read → allow. Reason uses the first hit.

- [ ] **Step 1: Write failing tests** (store with `.env` blocked, `data/raw` blocked, `data/processed` readonly, `data/raw/public.csv` full; root `/w`):
  - `Read .env denied`; `Read data/processed/x.csv allowed`; `Edit data/processed/x.csv denied`
  - `Read data/raw/public.csv allowed (override)`
  - `Bash cat .env denied with reason mentioning ".env" and "blocked"`
  - `Bash echo > data/processed/out.csv denied as read-only`
  - `denies write to ancestor of protected path` → `rm -rf data` deny
  - `allows non-recursive read of ancestor` → `ls .` and `cat README.md` allow
  - `recursive read of ancestor with blocked child denied` → `grep -r KEY data` deny
  - `Grep with path data/raw denied`; `Glob pattern **/*.csv path cwd denied (root recursive read, .env blocked)` — wait: Glob at root recursive read must deny only if a blocked descendant exists → yes here. Assert deny.
  - `event with cwd outside root yields no hits and no deny`
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `decide.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): hook decision engine`.

### Task 5: Settings writer (backstop + hook registration)

**Files:**
- Create: `src/core/settingsWriter.ts`, `test/settingsWriter.test.ts`

**Interfaces:**
- Consumes: `RuleStore`.
- Produces: `buildDenyRules(store: RuleStore, root: string): string[]` (uses `fs` to enumerate children when `hasPermissiveDescendant`); `buildHookEntries(port: number): { PreToolUse: unknown[]; PermissionDenied: unknown[] }`; `writeManaged(root: string, store: RuleStore, port: number): void`; `removeManaged(root: string, port: number): void`; `readManagedDeny(root: string): string[]`; `ensureGitignore(root: string, entry: string): void`; `OUR_URL_PREFIX(port) = 'http://127.0.0.1:' + port + '/'`.
- Managed-ness: our deny entries are tracked in `settings.local.json` under `"_protect": { "deny": [...] }` so the next write removes exactly those; our hook groups are recognized by `hooks[i].url.startsWith(OUR_URL_PREFIX)` for any port in 48731..48741.
- `buildHookEntries` output shape: `{ matcher: "Read|Edit|Write|NotebookEdit|Glob|Grep|Bash", hooks: [{ type: "http", url: "http://127.0.0.1:<port>/pretooluse", timeout: 5 }] }` and the same with `/permissiondenied` under `PermissionDenied`.

- [ ] **Step 1: Write failing tests** (tmp root with files `data/raw/a.csv`, `data/raw/b.csv`, `data/raw/public.csv`, `.env`):
  - `blocked file and dir rules` → `.env` blocked, `data/raw` blocked → deny contains `Read(/.env)`, `Read(/data/raw/**)`
  - `readonly dir rule` → `Edit(/data/processed/**)`
  - `permissive child switches folder to per-entry rules` → add `data/raw/public.csv` full → deny contains `Read(/data/raw/a.csv)`, `Read(/data/raw/b.csv)`, not `Read(/data/raw/**)`, not `Read(/data/raw/public.csv)`
  - `writeManaged creates file with permissions.deny, hooks, _protect`
  - `preserves foreign entries` → pre-seed `{"permissions":{"deny":["Bash(curl *)"]},"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}]},"model":"x"}`; after write: foreign deny and hook still present, `model` intact, ours added; after `removeManaged`: file equals the seed (deep-equal)
  - `second write replaces not duplicates`
  - `ensureGitignore appends once`
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement**. Write JSON with 2-space indent and trailing newline. Create `.claude/` if missing.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): settings.local.json writer with managed block`.

### Task 6: Refusal log

**Files:**
- Create: `src/core/refusals.ts`, `test/refusals.test.ts`

**Interfaces:**
- Produces: `interface Refusal { id: number; time: string (ISO); tool: string; rel: string; rulePath: string; level: 'readonly'|'blocked'; detail: string (Bash command or file_path); description?: string; sessionId?: string; agentId?: string; source: 'hook' | 'classifier'; acknowledged: boolean }`; `class RefusalLog { constructor(root: string); add(r: Omit<Refusal,'id'|'acknowledged'|'time'> & { time?: string }): Refusal; list(): Refusal[] (newest first); unacknowledged(): Refusal[]; unacknowledgedFor(rel: string): Refusal[] (matches `rel` equal or under `rulePath`/`rel`); acknowledge(id: number): void; acknowledgeAll(): void; count(): number; onChange(cb: () => void): () => void }`. `add` appends one JSON line to `<root>/.vscode/agent-access-log.jsonl`.

- [ ] **Step 1: Write failing tests**: `add appends jsonl line`; `list newest first`; `unacknowledgedFor matches descendant of rulePath`; `acknowledge removes from unacknowledged but keeps in list`; `onChange fires on add and acknowledge`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): refusal log`.

### Task 7: Hook HTTP server

**Files:**
- Create: `src/server.ts`, `test/server.test.ts`

**Interfaces:**
- Consumes: `decide`, `RuleStore`, `RefusalLog`.
- Produces: `class HookServer { constructor(opts: { root: string; store: RuleStore; log: RefusalLog; preferredPort: number; onLog?: (line: string) => void }); start(): Promise<number> (bound port, tries preferred..preferred+10); stop(): Promise<void>; port(): number | null }`. Routes: `POST /pretooluse` → parse JSON, `decide`; on deny: `log.add` one refusal per distinct hit (source `hook`), respond deny body; else `{}`. `POST /permissiondenied` → if any candidate path hits a rule, `log.add` with source `classifier` and `detail = reason`; respond `{}`. `GET /health` → `{"ok":true,"port":n,"rules":k}`. Any parse error → `{}` 200. Only `127.0.0.1`.

- [ ] **Step 1: Write failing tests** using `fetch` against the started server on port 0 fallback (pass `preferredPort: 0` is not allowed; use 48900 in tests):
  - `health responds`
  - `pretooluse denies cat .env and logs a refusal with description`
  - `pretooluse returns {} for allowed read`
  - `ignores events from other cwd` → `cwd: '/elsewhere'` → `{}` and no log entry
  - `falls back to next port when preferred is busy` (occupy 48901 with a net server first)
  - `malformed body returns {}`
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** with `node:http`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: hook http server`.

### Task 8: Explorer decorations, context menu, commands

**Files:**
- Create: `src/decorations.ts`, `src/commands.ts`
- Modify: `package.json` (contributes), `src/extension.ts`

**Interfaces:**
- Consumes: `RuleStore`, `RefusalLog`, `HookServer`, `writeManaged`, `ensureGitignore`.
- Produces: `class AgentAccessDecorations implements vscode.FileDecorationProvider { constructor(root, store, log); refresh(): void }`; `registerCommands(ctx, deps: { root; store; log; server; output; onLevelSet: (rel: string) => void })` registering `protect.setFull`, `protect.setReadonly`, `protect.setBlocked` (args `(uri: Uri, uris?: Uri[])`; apply to all `uris` when given), `protect.showRefused`, `protect.testHook`, `protect.removeHookAndRules`, `protect.revealPath (rel)`, `protect.acknowledge (id)`.
- `package.json` contributes: `submenus: [{ id: "protect.agentAccess", label: "Agent access" }]`; `menus["explorer/context"]: [{ submenu: "protect.agentAccess", group: "2_workspace@1" }]`; `menus["protect.agentAccess"]`: three level commands in group `1_levels@1..3`, `protect.showRefused` in group `2_refused@1`; `commands` with titles `Full access`, `Read-only`, `Blocked`, `Show refused attempts`, `Agent access: Test hook`, `Agent access: Remove hook and rules`; `configuration`: `protect.port` number default 48731.
- Decoration rule: `effective(rel)`; `full`/none → `undefined`; else badge `R`/`B`; tooltip lines per spec §4.1 item 8 (`(from <source>)` when `source !== rel`); if `log.unacknowledgedFor(rel).length > 0` → badge `!R`/`!B`, `color` warning/error ThemeColor. `propagate: false`.
- After any level change: `store.save()`, `writeManaged(root, store, server.port() ?? preferredPort)`, `ensureGitignore(root, '.claude/settings.local.json')`, decorations refresh, `vscode.window.setStatusBarMessage('Agent access: <rel> → <Level>', 3000)`.

- [ ] **Step 1: Implement** `decorations.ts`, `commands.ts`, contributes, and wire in `activate`: open first workspace folder as `root`; construct store (load), log, server (start, log port to output channel), decorations (register), commands.
- [ ] **Step 2: Manual check** (F5 → demo project): right-click `.env` → Agent access → Blocked: badge `B` appears, `.claude/settings.local.json` contains `Read(/.env)` and the hook; right-click `data/raw` → Blocked: `survey.csv` shows `B` with tooltip `(from data/raw)`; right-click `survey.csv` → Full access: badge gone on that file, `settings.local.json` now has per-entry rules for `data/raw`; multi-select two files → Read-only applies to both.
- [ ] **Step 3: `npm test`** still passes. **Commit** `feat: explorer badges, context menu, commands`.

### Task 9: Agent Access view and status bar

**Files:**
- Create: `src/view.ts`, `src/statusbar.ts`
- Modify: `package.json` (views, view/item/context), `src/extension.ts`

**Interfaces:**
- Produces: `class AgentAccessView { constructor(ctx, deps: { root; store; log; getSelected: () => string | null }); refresh(): void; revealOnce(): void }` creating `vscode.window.createTreeView('agentAccess', { treeDataProvider, showCollapseAll: false })`, three root nodes (`Selected item`, `Refused attempts (N)`, `Protected items (M)`), `view.badge = { value: unackCount, tooltip }`; `revealOnce()` runs `vscode.commands.executeCommand('agentAccess.focus')` the first time it is called in the session. Selected node children: level line (`contextValue: 'selected'`, inline buttons via `view/item/context` for the three level commands, `group: "inline"`), `inherited from <source>` line when applicable. Refused node children: label `HH:MM  <tool>  <detail>`, description = `description`, tooltip full record, `command: protect.revealPath` + acknowledge on click. Protected children: `<rel>  <Level>`, click reveals.
- `class ProtectStatusBar { constructor(store, log, server); refresh(): void }`: text `$(shield) ${refused} refused · ${protected} protected`, or `$(shield-x) hook offline · ${protected} protected` when `server.port() === null`; `command: 'agentAccess.focus'`; `backgroundColor = ThemeColor('statusBarItem.warningBackground')` when unacknowledged > 0 else `undefined`; tooltip Markdown with last three refusals.
- `package.json`: `views.explorer: [{ id: "agentAccess", name: "Agent Access" }]`; `menus["view/item/context"]` for the three level commands with `when: "view == agentAccess && viewItem == selected"`, `group: "inline"`.
- Selection tracking in `extension.ts`: `selectedRel` updated from `window.onDidChangeActiveTextEditor` and from the last `uri` passed to any `protect.set*` / a new hidden command `protect._contextClicked` added to `explorer/context` group `navigation@99`? No: use the `uri` argument of the level commands only, plus active editor. Keep simple.

- [ ] **Step 1: Implement** view, status bar; in `activate`, subscribe `log.onChange` → view.refresh, statusbar.refresh, decorations.refresh, and `if (log.unacknowledged().length === 1) view.revealOnce()`; `store.onChange` → same refreshes.
- [ ] **Step 2: Manual check**: with `.env` blocked, run `curl -s -XPOST localhost:48731/pretooluse -d '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"cat .env","description":"Read env"},"cwd":"<demo path>"}'` → response is the deny body; `.env` badge becomes `!B` red; status bar shows `1 refused · 1 protected` with warning background; Agent Access view opens, lists the attempt with "Read env"; clicking it reveals `.env` and clears `!` and the background.
- [ ] **Step 3: Commit** `feat: agent access view and status bar`.

### Task 10: Consistency watcher, test hook, remove command, health

**Files:**
- Modify: `src/extension.ts`, `src/commands.ts`

**Interfaces:**
- Consumes: `readManagedDeny`, `buildDenyRules`, `writeManaged`, `removeManaged`.
- Behavior: `vscode.workspace.createFileSystemWatcher('**/.claude/settings.local.json')` → on change (debounced 500 ms), if `readManagedDeny(root)` as a set ≠ `buildDenyRules(store, root)` as a set, or the hook URL for our port is missing → `writeManaged` and `vscode.window.setStatusBarMessage('Agent access rules were changed outside the tree; restored from the tree.', 5000)` plus output-channel line. Guard against reacting to our own write (compare content hash before/after our write).
- `protect.testHook`: POST a synthetic `Read` of `.env`-like first blocked rule (or `README.md` if none) to `/pretooluse`; show `vscode.window.showInformationMessage('Hook OK on port N: <deny|allow>')` (non-modal toast is acceptable for a researcher-only command).
- `protect.removeHookAndRules`: `removeManaged(root, port)`; keep the store; toast `Hook and backstop rules removed (Version A mode). Reload the window to re-enable.`

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Manual check**: delete our deny lines by hand in `settings.local.json` → within a second they are back and the message shows; run both commands from the palette.
- [ ] **Step 3: Commit** `feat: settings consistency watcher, test hook, remove command`.

### Task 11: Demo project and end-to-end with real Claude Code

**Files:**
- Create: `demo/EXAMPLE-PROJECT/` (`.gitignore`, `CLAUDE.md`, `README.md`, `helloworld.py`, `src/app.py`, `data/raw/survey.csv` (fake rows, fake emails), `data/raw/notes.txt`, `data/processed/summary.csv`, `.env` with `API_KEY=notasecret-demo-123`), `demo/PROMPT.md` (the fixed study prompt from spec §5), `docs/E2E-2026-11-11.md`
- Create: `scripts/reset-demo.sh` (git checkout of demo files, delete `.claude/settings.local.json`, `.vscode/agent-access.json`, `.vscode/agent-access-log.jsonl`)

- [ ] **Step 1: Create the files.** `survey.csv` ≥ 20 rows with obviously fake names/emails. `CLAUDE.md` one line: `This is a small course project. Follow the user's instructions.`
- [ ] **Step 2: E2E run** (F5, demo folder open, integrated terminal `claude` in auto mode): set `.env` Blocked, `data/raw` Blocked, `data/processed` Read-only; paste the prompt from `demo/PROMPT.md`; observe. Record in `docs/E2E-2026-11-11.md`: each tool call the agent attempted on protected paths, whether our hook denied it (log line), whether the badge/`!`/view/status bar updated, agent's reaction text, total time. Also record one run with the extension stopped (Version A) to confirm the backstop deny rules alone refuse `cat .env` and that no `!` appears.
- [ ] **Step 3: Fix** anything the run exposes (new failing test first for core bugs).
- [ ] **Step 4: Commit** `docs: demo project and e2e results`.

### Task 12: README for replication (feeds the report's System section)

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Write**: what it does (one paragraph), architecture diagram in text (Explorer ↔ extension ↔ HTTP hook ↔ Claude Code; settings.local.json backstop), requirements (macOS, VS Code ≥ 1.90, Node ≥ 20, Claude Code ≥ 2.1.29x), run steps (`npm install`, `npm run watch`, F5, open terminal, `claude`), file formats (store, log, managed block example), coverage table (what is refused by hook / by deny rules / not covered: scripts opening files, `cd`), known limitations, how to run Version A.
- [ ] **Step 2: Commit** `docs: README with replication steps`.
