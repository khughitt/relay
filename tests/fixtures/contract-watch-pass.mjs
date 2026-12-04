// One contract watch pass in its own process, for the test that kills the pass after it reserves and
// launches: the fixture probe it launches SIGKILLs this process before any outcome is recorded.
//   contract-watch-pass.mjs ROOT VERSION
import { watchPass } from '../../scripts/hook-qualification/contract/watch.mjs';
import { fixtureHost } from '../helpers/contract-host.js';

const [root, version] = process.argv.slice(2);
const { host } = fixtureHost({ root, clock: { now: new Date() }, behaviour: { args: ['kill-parent'] } });
await watchPass(host, { detect: () => [{ harness: 'codex', binary: '/usr/bin/true', version }], preflight: () => ({ ok: true }) });
process.stderr.write('the pass finished, but its probe should have killed it\n');
process.exitCode = 3;
