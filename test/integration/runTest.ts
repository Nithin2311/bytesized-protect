// Runs the extension inside a real VS Code (isolated user data and extensions) against a fixture
// workspace, then checks what the extension left on disk after VS Code closed.
//   npm run test:integration                       (downloads VS Code if VSCODE_EXECUTABLE is unset)
//   VSCODE_EXECUTABLE=/path/to/Code npm run test:integration
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

function fixture(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-it-'));
  const files: Record<string, string> = {
    '.env': 'API_KEY=fake-for-tests\n',
    'README.md': '# integration fixture\n',
    'data/raw/a.csv': 'a,b\n1,2\n',
    'data/sample/s.csv': 'a,b\n3,4\n',
    'station/report.py': 'def summarize():\n    return 1\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(ws, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  return ws;
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '../../..');
  const ws = fixture();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-it-user-'));
  const exts = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-it-ext-'));
  for (const k of Object.keys(process.env)) if (/^(CLAUDE|CLAUDECODE)/.test(k)) delete process.env[k];

  await runTests({
    vscodeExecutablePath: process.env.VSCODE_EXECUTABLE || undefined,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'suite', 'index'),
    launchArgs: [ws, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
      '--user-data-dir', userData, '--extensions-dir', exts],
    extensionTestsEnv: { PROTECT_IT_WORKSPACE: ws },
  });

  // VS Code has exited: deactivate() must have swapped the hook for the full deny-rule backstop.
  const settings = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.local.json'), 'utf8'));
  const deny: string[] = settings.permissions?.deny ?? [];
  const problems: string[] = [];
  if (settings.hooks) problems.push('hook entries still present after VS Code closed');
  for (const r of ['Read(/.env)', 'Edit(/.env)', 'Edit(/data/sample/**)', 'Edit(/station/report.py)']) {
    if (!deny.includes(r)) problems.push(`missing backstop rule ${r}`);
  }
  if (deny.some((r) => r.includes('data/raw/a.csv'))) problems.push('the Full-access override data/raw/a.csv got a deny rule');
  if (problems.length) {
    console.error(`post-exit check FAILED:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log('  ok   after VS Code closed: full deny rules written, no hook left, override respected');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
