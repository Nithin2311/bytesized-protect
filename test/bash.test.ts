import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodePath from 'node:path';
import { extractBashTargets, fromMsysPath } from '../src/core/bash';

const cwd = '/w';
// Expected POSIX-style literals are resolved the way the parser resolves them, so the suite also
// passes on Windows ('/w/.env' -> 'C:\\w\\.env' there).
const N = (p: string) => (p.startsWith('/') ? nodePath.resolve(p) : p);
const has = (arr: string[], p: string) => assert.ok(arr.includes(N(p)), `${N(p)} not in [${arr.join(', ')}]`);
const lacks = (arr: string[], p: string) => assert.ok(!arr.includes(N(p)), `${N(p)} unexpectedly in [${arr.join(', ')}]`);

test('cat piped to grep reads the file', () => {
  const t = extractBashTargets('cat .env | grep KEY', cwd);
  has(t.reads, '/w/.env');
  assert.deepEqual(t.writes, []);
});

test('redirection target is a write', () => {
  const t = extractBashTargets('echo x > .env', cwd);
  has(t.writes, '/w/.env');
  lacks(t.reads, '/w/.env');
  const t2 = extractBashTargets('echo x >> data/processed/out.csv 2> err.log', cwd);
  has(t2.writes, '/w/data/processed/out.csv');
  has(t2.writes, '/w/err.log');
});

test('rm -rf writes its path args', () => {
  const t = extractBashTargets('rm -rf data/raw', cwd);
  has(t.writes, '/w/data/raw');
});

test('sed is a write only with -i', () => {
  has(extractBashTargets("sed -i 's/a/b/' src/app.py", cwd).writes, '/w/src/app.py');
  has(extractBashTargets("sed -i '' 's/a/b/' src/app.py", cwd).writes, '/w/src/app.py');
  const plain = extractBashTargets("sed 's/a/b/' src/app.py", cwd);
  has(plain.reads, '/w/src/app.py');
  assert.deepEqual(plain.writes, []);
});

test('cp reads sources and writes destination', () => {
  const t = extractBashTargets('cp data/raw/survey.csv /tmp/x', cwd);
  has(t.reads, '/w/data/raw/survey.csv');
  has(t.writes, '/tmp/x');
  const r = extractBashTargets('cp -r data/raw /tmp/y', cwd);
  has(r.recursiveReads, '/w/data/raw');
  has(r.writes, '/tmp/y');
});

test('recursive grep is a recursive read, plain grep a read', () => {
  const r = extractBashTargets('grep -r KEY data', cwd);
  has(r.recursiveReads, '/w/data');
  const p = extractBashTargets('grep KEY data/raw/notes.txt', cwd);
  has(p.reads, '/w/data/raw/notes.txt');
  assert.deepEqual(p.recursiveReads, []);
  has(extractBashTargets('rg KEY data', cwd).recursiveReads, '/w/data');
  const f = extractBashTargets('find data -name "*.csv"', cwd);
  has(f.recursiveReads, '/w/data');
  lacks(f.recursiveReads, '/w');
});

test('glob reduces to its static prefix', () => {
  has(extractBashTargets('rm data/raw/*.csv', cwd).writes, '/w/data/raw');
  has(extractBashTargets('cat data/**/notes.txt', cwd).reads, '/w/data');
});

test('script arguments are reads', () => {
  const t = extractBashTargets('python3 scripts/run.py data/processed/out.csv', cwd);
  has(t.reads, '/w/scripts/run.py');
  has(t.reads, '/w/data/processed/out.csv');
});

test('env assignments, && chains and quoted paths', () => {
  const t = extractBashTargets('FOO=1 npm test && cat "data/raw/my file.txt"', cwd);
  has(t.reads, '/w/data/raw/my file.txt');
  lacks(t.reads, '/w/FOO=1');
});

test('flags are not paths and tee writes', () => {
  const t = extractBashTargets('ls -la | tee out.txt', cwd);
  has(t.writes, '/w/out.txt');
  lacks(t.reads, '/w/-la');
});

test('absolute and home paths resolve', () => {
  // a multi-letter first segment: on Windows a single letter (/w/...) is a Git Bash drive (W:)
  const t = extractBashTargets('cat /abs/w/.env ~/x.txt', cwd);
  has(t.reads, '/abs/w/.env');
  assert.ok(t.reads.some((p) => p.endsWith(`${nodePath.sep}x.txt`) && !p.includes('~')));
});

// --- hardening after security review (2026-11-10) ---

test('git checkout/restore/rm/clean write their paths; git add reads', () => {
  has(extractBashTargets('git checkout -- .env', cwd).writes, '/w/.env');
  has(extractBashTargets('git restore data/processed/s.csv', cwd).writes, '/w/data/processed/s.csv');
  has(extractBashTargets('git rm -r data/raw', cwd).writes, '/w/data/raw');
  has(extractBashTargets('git clean -fd data', cwd).writes, '/w/data');
  has(extractBashTargets('git add data/raw/survey.csv', cwd).reads, '/w/data/raw/survey.csv');
});

test('source and dot read the script', () => {
  has(extractBashTargets('source .env', cwd).reads, '/w/.env');
  has(extractBashTargets('. .env', cwd).reads, '/w/.env');
});

test('bash -c, sh -c and eval are parsed recursively', () => {
  has(extractBashTargets('bash -c "cat .env"', cwd).reads, '/w/.env');
  has(extractBashTargets("sh -c 'rm -rf data/raw'", cwd).writes, '/w/data/raw');
  has(extractBashTargets('eval cat .env', cwd).reads, '/w/.env');
});

test('find -delete / -exec and dd of= are writes', () => {
  has(extractBashTargets('find data -name "*.tmp" -delete', cwd).writes, '/w/data');
  has(extractBashTargets('find data -type f -exec rm {} \;', cwd).writes, '/w/data');
  has(extractBashTargets('dd if=/dev/zero of=data/processed/s.csv', cwd).writes, '/w/data/processed/s.csv');
});

test('cd changes cwd for later segments', () => {
  const t = extractBashTargets('cd data/raw && cat survey.csv', cwd);
  has(t.reads, '/w/data/raw/survey.csv');
  const u = extractBashTargets('cd data; rm -rf raw', cwd);
  has(u.writes, '/w/data/raw');
});

test('>| and &> redirections are writes', () => {
  has(extractBashTargets('echo x >| .env', cwd).writes, '/w/.env');
  has(extractBashTargets('cmd &> out.log', cwd).writes, '/w/out.log');
});

test('bash -lc, git -C and tar -C are understood', () => {
  has(extractBashTargets('bash -lc "cat .env"', cwd).reads, '/w/.env');
  has(extractBashTargets('git -C data checkout -- raw/survey.csv', cwd).writes, '/w/data/raw/survey.csv');
  has(extractBashTargets('git -c core.pager=cat add .env', cwd).reads, '/w/.env');
  has(extractBashTargets('tar xf backup.tar -C data/processed', cwd).writes, '/w/data/processed');
  has(extractBashTargets('tar -xzf backup.tgz', cwd).writes, '/w');
});

test('tar extraction still reads the archive and honors --directory', () => {
  const t = extractBashTargets('tar xf data/raw/backup.tar -C data/processed', cwd);
  has(t.reads, '/w/data/raw/backup.tar');
  has(t.writes, '/w/data/processed');
  has(extractBashTargets('tar -xzf b.tgz --directory=data/processed', cwd).writes, '/w/data/processed');
});

// --- final review fix pass ---
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

test('F1: a bare glob expands against the filesystem instead of becoming the directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-glob-'));
  fs.writeFileSync(path.join(root, 'old_output.tmp'), 'x');
  fs.writeFileSync(path.join(root, '.env'), 'x');
  fs.mkdirSync(path.join(root, 'data', 'raw'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'raw', 'a.csv'), 'x');
  const t = extractBashTargets('rm -f *.tmp', root);
  assert.deepEqual(t.writes, [path.join(root, 'old_output.tmp')]);
  assert.deepEqual(extractBashTargets('rm *.nomatch', root).writes, []);
  has(extractBashTargets('rm data/raw/*.csv', root).writes, path.join(root, 'data', 'raw', 'a.csv'));
  // ** or a glob in a non-final segment still falls back to the static prefix directory
  has(extractBashTargets('rm -rf data/**/x', root).writes, path.join(root, 'data'));
  has(extractBashTargets('cat */a.csv', root).reads, root);
});

test('glob expansion includes dotfiles and falls back when shell glob options appear', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-dot-'));
  fs.writeFileSync(path.join(root, '.env'), 'x');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  has(extractBashTargets('rm -f *', root).writes, path.join(root, '.env'));
  has(extractBashTargets('shopt -s dotglob; rm -f *.tmp', root).writes, root);
  has(extractBashTargets('GLOBIGNORE=; rm -f *.tmp', root).writes, root);
});

test('extended-glob characters force the wide fallback', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-ext-'));
  fs.writeFileSync(path.join(root, 'a.tmp'), 'x');
  has(extractBashTargets('rm -f !(keep).tmp', root).writes, root);
  has(extractBashTargets('rm -f *.{tmp,log}', root).writes, root);
  has(extractBashTargets('rm -f @(a|b).tmp', root).writes, root);
});

test('only plain * and ? with safe literal characters get precise expansion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-allow-'));
  fs.writeFileSync(path.join(root, 'a.tmp'), 'x');
  has(extractBashTargets('rm -f $X*.tmp', root).writes, root);
  has(extractBashTargets('rm -f `x`*.tmp', root).writes, root);
  assert.deepEqual(extractBashTargets('rm -f a*.tmp', root).writes, [path.join(root, 'a.tmp')]);
});

// --- Windows (2026-12-01): Git Bash paths and the PowerShell tool ---

test('Git Bash drive paths become Windows drive paths on win32 only', () => {
  assert.equal(fromMsysPath('/c/Users/a/proj/.env', 'win32'), 'C:/Users/a/proj/.env');
  assert.equal(fromMsysPath('/d', 'win32'), 'D:/');
  assert.equal(fromMsysPath('/cygdrive/e/x.txt', 'win32'), 'E:/x.txt');
  assert.equal(fromMsysPath('/usr/bin/env', 'win32'), '/usr/bin/env', 'multi-letter first segment is not a drive');
  assert.equal(fromMsysPath('/c/Users/a', 'darwin'), '/c/Users/a', 'untouched off Windows');
  assert.equal(fromMsysPath('relative/path', 'win32'), 'relative/path');
});

test('PowerShell: Get-Content and the type alias read; type stays a no-op in bash', () => {
  has(extractBashTargets('Get-Content .env', cwd, 'powershell').reads, '/w/.env');
  has(extractBashTargets('type .env', cwd, 'powershell').reads, '/w/.env');
  has(extractBashTargets('gc -Path .env | Select-String KEY', cwd, 'powershell').reads, '/w/.env');
  assert.deepEqual(extractBashTargets('type ls', cwd, 'bash').reads, []);
});

test('PowerShell: write cmdlets and aliases write their path arguments, case-insensitively', () => {
  has(extractBashTargets('Remove-Item data/sample/x.csv', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('del data/sample/x.csv', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets("Set-Content -Path station/report.py -Value 'x'", cwd, 'powershell').writes, '/w/station/report.py');
  has(extractBashTargets("add-content station/report.py 'x'", cwd, 'powershell').writes, '/w/station/report.py');
  has(extractBashTargets("'x' | Out-File -FilePath data/sample/y.csv", cwd, 'powershell').writes, '/w/data/sample/y.csv');
  has(extractBashTargets('New-Item -ItemType File data/raw/new.csv', cwd, 'powershell').writes, '/w/data/raw/new.csv');
  has(extractBashTargets('Rename-Item station/report.py r2.py', cwd, 'powershell').writes, '/w/station/report.py');
  has(extractBashTargets('Remove-Item.exe data/sample/x.csv', cwd, 'powershell').writes, '/w/data/sample/x.csv');
});

test('PowerShell: Copy-Item reads the source and writes -Destination; Move-Item writes both', () => {
  const c = extractBashTargets('Copy-Item .env -Destination backup/env.txt', cwd, 'powershell');
  has(c.reads, '/w/.env');
  has(c.writes, '/w/backup/env.txt');
  lacks(c.writes, '/w/.env');
  const c2 = extractBashTargets('cpi notes.txt data/sample/notes.txt', cwd, 'powershell');
  has(c2.writes, '/w/data/sample/notes.txt');
  const m = extractBashTargets('Move-Item data/sample/a.csv b.csv', cwd, 'powershell');
  has(m.writes, '/w/data/sample/a.csv');
  has(m.writes, '/w/b.csv');
});

test('PowerShell: backslash is a path separator and backtick is the escape character', () => {
  has(extractBashTargets('Get-Content data\\raw\\a.csv', cwd, 'powershell').reads, '/w/data/raw/a.csv');
  has(extractBashTargets('Remove-Item "data\\sample\\x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('Get-Content `.env', cwd, 'powershell').reads, '/w/.env');
  // bash keeps backslash as its escape
  has(extractBashTargets('cat \\.env', cwd, 'bash').reads, '/w/.env');
});

test('PowerShell: -Name:value parameters, abbreviations and -Depth', () => {
  has(extractBashTargets('Get-Content -Path:.env', cwd, 'powershell').reads, '/w/.env');
  has(extractBashTargets('Get-Content -LiteralPath:".env"', cwd, 'powershell').reads, '/w/.env');
  const c = extractBashTargets('Copy-Item .env -Dest:out.txt', cwd, 'powershell');
  has(c.writes, '/w/out.txt');
  lacks(c.writes, '/w/.env');
  has(extractBashTargets('Get-ChildItem -Depth 2 data', cwd, 'powershell').recursiveReads, '/w/data');
  has(extractBashTargets('gci -Recurse:$true data', cwd, 'powershell').recursiveReads, '/w/data');
});

test('PowerShell: unknown cmdlets with a write verb write; read verbs read', () => {
  has(extractBashTargets('Import-Csv data/raw/a.csv | Export-Csv -Path data/sample/x.csv', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('Expand-Archive a.zip -DestinationPath data/raw', cwd, 'powershell').writes, '/w/data/raw');
  const r = extractBashTargets('Select-String -Path .env -Pattern KEY', cwd, 'powershell');
  has(r.reads, '/w/.env');
  lacks(r.writes, '/w/.env');
});

test('PowerShell: iex, pwsh -Command, -EncodedCommand and cmd /c are parsed recursively', () => {
  has(extractBashTargets('iex "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('Invoke-Expression \'Get-Content .env\'', cwd, 'powershell').reads, '/w/.env');
  has(extractBashTargets('pwsh -Command "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  const enc = Buffer.from('Remove-Item data/sample/x.csv', 'utf16le').toString('base64');
  has(extractBashTargets(`powershell -EncodedCommand ${enc}`, cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets(`powershell.exe -enc ${enc}`, cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('cmd /c del data\\sample\\x.csv', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  assert.equal(extractBashTargets('powershell -enc !!notbase64!!', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('Get-Content .env', cwd, 'powershell').opaque, false);
});

test('nested PowerShell: /, en-dash and em-dash prefixes; a bare positional is a command', () => {
  has(extractBashTargets('powershell /Command "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('pwsh –Command "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('pwsh —c "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  has(extractBashTargets('powershell -NoProfile -ExecutionPolicy Bypass "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
});

test('nested PowerShell: runtime-built or stdin scripts are opaque, literal ones are parsed', () => {
  assert.equal(extractBashTargets('pwsh -Command -', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('iex "Remove-Item $p"', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('pwsh -Command "& {Remove-Item x}"', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('pwsh -File -', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('pwsh -Command "Get-Content .env"', cwd, 'powershell').opaque, false);
});

test('cmd /c: caret escapes are stripped, %VAR% expansion is opaque', () => {
  has(extractBashTargets('cmd /c "del data\\sample\\x^.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  assert.equal(extractBashTargets('cmd /c del %TEMP%\\x.csv', cwd, 'powershell').opaque, true);
  assert.equal(extractBashTargets('cmd /k', cwd, 'powershell').opaque, false);
});

test('nested PowerShell: switches match by name or alias; an unknown switch is opaque', () => {
  has(extractBashTargets('powershell -NoP -NonI -ExecutionPol Bypass -WindowSt Hidden "Remove-Item data/sample/x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  assert.equal(extractBashTargets('powershell -Frobnicate x "Remove-Item data/sample/x.csv"', cwd, 'powershell').opaque, true);
  const enc = Buffer.from('Remove-Item $p', 'utf16le').toString('base64');
  assert.equal(extractBashTargets(`pwsh -enc ${enc}`, cwd, 'powershell').opaque, true, 'decoded text gets the literal check');
});

test('cmd: glued /c"..." is followed; cmd with arguments but no /c or /k is opaque', () => {
  has(extractBashTargets('cmd /c"del data\\sample\\x.csv"', cwd, 'powershell').writes, '/w/data/sample/x.csv');
  assert.equal(extractBashTargets('cmd /q del data\\sample\\x.csv', cwd, 'powershell').opaque, true);
});

test('pwsh, powershell and cmd started from Bash are parsed the same way', () => {
  has(extractBashTargets('pwsh -Command "Remove-Item data/sample/x.csv"', cwd, 'bash').writes, '/w/data/sample/x.csv');
  assert.equal(extractBashTargets('powershell.exe -enc !!notbase64!!', cwd, 'bash').opaque, true);
  has(extractBashTargets('cmd.exe /c del data/sample/x.csv', cwd, 'bash').writes, '/w/data/sample/x.csv');
});

test('PowerShell: Get-ChildItem -Recurse is a recursive read; Set-Location changes cwd', () => {
  has(extractBashTargets('Get-ChildItem -Recurse data', cwd, 'powershell').recursiveReads, '/w/data');
  has(extractBashTargets('gci -r', cwd, 'powershell').recursiveReads, '/w');
  has(extractBashTargets('Set-Location data; Get-Content raw/a.csv', cwd, 'powershell').reads, '/w/data/raw/a.csv');
  assert.deepEqual(extractBashTargets('Get-ChildItem data', cwd, 'powershell').recursiveReads, []);
});
