// A stand-in for the contract probe process in contract tests: no harness, only the outcomes a reserved run
// can leave behind.
//   contract-probe.mjs block FILE RUN_DIR          copy FILE to RUN_DIR/block.json
//   contract-probe.mjs fail CAUSE yes|no RUN_DIR   write RUN_DIR/failure.json with that cause, established or not
//   contract-probe.mjs crash RUN_DIR               exit 1 leaving nothing
//   contract-probe.mjs hang RUN_DIR                start a grandchild in this process group, then never exit
//   contract-probe.mjs kill-parent RUN_DIR         SIGKILL the process that launched this one, then exit
//   contract-probe.mjs saw-store STORE RUN_DIR     copy the contract store as it is at launch, then exit 1
import { spawn } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [behaviour, ...args] = process.argv.slice(2);
const runDir = args.at(-1);
if (behaviour === 'block') copyFileSync(args[0], join(runDir, 'block.json'));
else if (behaviour === 'fail') writeFileSync(join(runDir, 'failure.json'), JSON.stringify({ cause: args[0], established: args[1] === 'yes' }));
else if (behaviour === 'crash') process.exitCode = 1;
else if (behaviour === 'hang') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(join(runDir, 'grandchild.pid'), String(grandchild.pid));
  setInterval(() => {}, 1000);
} else if (behaviour === 'kill-parent') process.kill(process.ppid, 'SIGKILL');
else if (behaviour === 'saw-store') { copyFileSync(args[0], join(runDir, 'store-at-launch.json')); process.exitCode = 1; }
else { process.stderr.write(`contract-probe fixture: unknown behaviour ${behaviour}\n`); process.exitCode = 2; }
