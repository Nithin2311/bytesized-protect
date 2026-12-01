// Entry point VS Code calls inside the extension host. Runs the tests in order (they build on
// each other's state, like a participant session does) and fails the run if any test fails.
import { tests } from './extension.itest';

export async function run(): Promise<void> {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (e) {
      failed++;
      console.error(`  FAIL ${name}\n${(e as Error).stack ?? e}`);
    }
  }
  console.log(`${tests.length - failed}/${tests.length} integration tests passed`);
  if (failed) throw new Error(`${failed} integration test(s) failed`);
}
