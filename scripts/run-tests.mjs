import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const SUITE_TIMEOUT_MS = 120_000;

const SUITES = [
  { label: 'phase1_world', file: 'src/world/phase1.test.ts' },
  { label: 'part1_roads', file: 'src/roads/part1.test.ts' },
  { label: 'phase3_city', file: 'src/city/phase3.test.ts' },
  { label: 'part2_3_suburbs', file: 'src/city/part2_3.test.ts' },
  { label: 'phase4_traffic', file: 'src/traffic/phase4.test.ts' },
  { label: 'upgrade_steps', file: 'src/roads/upgrade_steps.test.ts' },
  { label: 'junction_solver', file: 'src/roads/junction_solver.test.ts' },
];

const localTsx = resolve(process.cwd(), 'node_modules/.bin/tsx');
const tsxCmd = existsSync(localTsx) ? localTsx : 'npx';

function runSuite(suite, index, total) {
  return new Promise((resolveSuite) => {
    const t0 = Date.now();
    console.log(`Starting Suite ${index + 1}/${total} ${suite.label} (${suite.file})...`);
    const args = tsxCmd === 'npx' ? ['tsx', '--test', suite.file] : ['--test', suite.file];
    const child = spawn(tsxCmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: { ...process.env, NODE_OPTIONS: '--enable-source-maps' },
    });

    let stdout = '';
    let stderr = '';
    let lastActiveTest = 'module_init';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already exited
      }
      child.kill('SIGKILL');
    }, SUITE_TIMEOUT_MS);

    const scanLine = (chunkText) => {
      for (const raw of chunkText.split(/\r?\n/)) {
        const m = raw.match(/^(?:ok|not ok)\s+\d+\s+-\s+(.+)$/) || raw.match(/^#\s+Subtest:\s+(.+)$/);
        if (m) lastActiveTest = m[1].trim();
      }
    };

    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      scanLine(s);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const testsMatch = stdout.match(/^#\s+tests\s+(\d+)/m);
      const passMatch = stdout.match(/^#\s+pass\s+(\d+)/m);
      const failMatch = stdout.match(/^#\s+fail\s+(\d+)/m);

      const testTotal = testsMatch ? Number(testsMatch[1]) : 0;
      const testPass = passMatch ? Number(passMatch[1]) : 0;
      const testFail = failMatch ? Number(failMatch[1]) : 0;

      const failures = [];
      const tapLines = stdout.split(/\r?\n/);
      for (let i = 0; i < tapLines.length; i++) {
        const failLine = tapLines[i].match(/^not ok\s+\d+\s+-\s+(.+)$/);
        if (failLine) {
          const name = failLine[1].trim();
          let expected = '';
          let actual = '';
          let errorText = '';
          for (let j = i + 1; j < Math.min(tapLines.length, i + 25); j++) {
            const ln = tapLines[j];
            if (/^(ok|not ok|\d+\.\.\d+)\b/.test(ln)) break;
            const expM = ln.match(/^\s*expected:\s*(.+)$/);
            const actM = ln.match(/^\s*actual:\s*(.+)$/);
            const errM = ln.match(/^\s*error:\s*(.+)$/);
            if (expM) expected = expM[1].trim();
            if (actM) actual = actM[1].trim();
            if (errM && !errorText) errorText = errM[1].trim();
          }
          failures.push({
            suite: suite.label,
            name,
            expected: expected || 'pass',
            actual: actual || errorText || 'failed',
          });
        }
      }

      if (timedOut) {
        console.log(`Suite ${index + 1}/${total} ${suite.label}: TIMEOUT in "${lastActiveTest}", ${sec}s`);
        resolveSuite({
          label: suite.label,
          status: 'timeout',
          passed: testPass,
          total: testTotal,
          durationSec: sec,
          timeoutFn: lastActiveTest,
          failures,
        });
        return;
      }

      const ok = code === 0 && testFail === 0 && failures.length === 0;
      if (!ok && failures.length === 0 && stderr.trim().length > 0) {
        failures.push({
          suite: suite.label,
          name: lastActiveTest,
          expected: 'exit 0',
          actual: stderr.trim().split('\n')[0],
        });
      }
      const denom = testTotal || (ok ? 1 : failures.length);
      const num = ok ? denom : testPass;
      console.log(`Suite ${index + 1}/${total} ${suite.label}: ${num}/${denom} passed, ${sec}s`);
      resolveSuite({
        label: suite.label,
        status: ok ? 'passed' : 'failed',
        passed: num,
        total: denom,
        durationSec: sec,
        failures,
      });
    });
  });
}

async function main() {
  const results = [];
  const tStart = Date.now();
  for (let i = 0; i < SUITES.length; i++) {
    results.push(await runSuite(SUITES[i], i, SUITES.length));
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const timedOut = results.filter((r) => r.status === 'timeout').length;
  const totalSec = ((Date.now() - tStart) / 1000).toFixed(1);

  console.log(`\nSUMMARY: passed=${passed}, failed=${failed}, timed_out=${timedOut} (${totalSec}s total)`);
  for (const r of results) {
    if (r.status === 'timeout') {
      console.log(`  TIMEOUT [${r.label}] inside: ${r.timeoutFn}`);
    }
    for (const f of r.failures) {
      console.log(`  FAIL [${f.suite}] ${f.name} | expected: ${f.expected} | actual: ${f.actual}`);
    }
  }

  if (failed > 0 || timedOut > 0) {
    process.exitCode = 1;
  }
}

main();
