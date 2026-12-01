// @ts-check
// Host-side entry for the addressed pilot. The child sees runtime libraries, pinned
// binaries and source, and the designated evidence directory. It has no host home or etc.
// With --donor, it also sees a checked donor bundle: the Stop owner commands read-only at the
// owner home, the rendered config read-only, and a fresh copy of the fixture state.
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkoutIdentity } from './cli.mjs';
import { DONOR_OUTER_MS, SANDBOX, checkDonorBundle } from './donor-bundle.mjs';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const probe = '/relay/scripts/hook-qualification/probes/addressed.mjs';
const candidateFiles = ['bin', 'src', 'scripts/hook-qualification', 'package.json'];
const path = '/opt:/usr/bin:/bin';
const mode = process.argv[2];
const donorCases = ['donor-delivery', 'donor-competing'];
const usage = () => process.stdout.write('Usage: node addressed-sandbox.mjs preflight [--donor BUNDLE] | run --revision SHA --claude PATH --output DIR [--case NAME] [--donor BUNDLE --wall SECONDS]\n');

/** @param {string} program @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [options] */
function checked(program, args, options = {}) {
  const result = spawnSync(program, args, { timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, ...options });
  if (result.status !== 0) throw new Error(`${program} failed (${result.error?.message ?? result.status ?? result.signal})${result.stderr?.length ? `: ${result.stderr}` : ''}`);
  return result.stdout;
}

/** A run refused before launch: a durable verdict in the new evidence directory, and no harness. */
class Refused extends Error {}

if (mode === undefined || mode === '--help') usage();
else {
  const initial = mkdtempSync(join(tmpdir(), 'relay-addressed-sandbox-'));
  /** @type {Record<string, any>} */
  let values = {};
  try {
    ({ values } = parseArgs({ args: process.argv.slice(3), options: {
      revision: { type: 'string' }, claude: { type: 'string' }, output: { type: 'string' }, case: { type: 'string', default: 'delivery' },
      donor: { type: 'string' }, wall: { type: 'string' },
    } }));
    if (!['preflight', 'run'].includes(mode)) throw new Error('expected preflight or run');
    const candidate = join(initial, 'candidate'), hidden = join(initial, 'host-only-marker');
    mkdirSync(candidate, { mode: 0o700 });
    writeFileSync(hidden, 'must be hidden', { mode: 0o600 });
    if (mode === 'run' && !values.output) throw new Error('run requires a new evidence directory');
    const output = mode === 'run' ? resolve(/** @type {string} */ (values.output)) : join(initial, 'evidence');
    if (existsSync(output)) throw new Error('choose a new evidence directory');
    mkdirSync(output, { mode: 0o700 });
    chmodSync(output, 0o700);
    const identity = checkoutIdentity(realpathSync(checkout), candidateFiles);
    // A donor run names its own sandbox limit; the outer Stop binding is the deployed 600 s.
    const wall = mode === 'preflight' ? 15 : values.donor === undefined ? 175 : Number(values.wall);
    if (!(Number.isSafeInteger(wall) && wall > 0 && wall <= 1800)) throw new Refused('a donor run needs --wall SECONDS (1 to 1800), its own sandbox limit');
    // The donor bundle is checked first, against what is installed now, so a changed owner refuses
    // before anything about the run itself.
    const donor = values.donor === undefined ? null : (() => {
      if (mode === 'run' && !donorCases.includes(values.case)) throw new Refused(`--donor runs only ${donorCases.join(' or ')}`);
      let manifest;
      try { manifest = checkDonorBundle(values.donor); } catch (error) { throw new Refused(/** @type {Error} */ (error).message); }
      if (mode === 'run' && (!values.claude || !existsSync(values.claude) || manifest.identity.claude.path !== realpathSync(values.claude))) throw new Refused('the bundle pins another Claude Code binary than --claude names');
      if (mode === 'run' && manifest.identity.node.path !== realpathSync(process.execPath)) throw new Refused('the bundle pins another Node runtime for the driver');
      if (mode === 'run' && manifest.identity.candidate.commit !== identity.commit) throw new Refused(`the bundle pins candidate ${manifest.identity.candidate.commit}, not this checkout's ${identity.commit}`);
      return { bundle: resolve(values.donor), manifest };
    })();
    if (mode === 'run' && donor === null && donorCases.includes(values.case)) throw new Refused(`${values.case} needs --donor BUNDLE`);
    if (mode === 'run' && (!values.revision || values.revision !== identity.commit || identity.dirty || !values.claude)) {
      throw new Refused('run requires the exact clean checkout revision and Claude binary');
    }
    if (mode === 'run') {
      const archive = /** @type {Buffer} */ (checked('git', ['-C', checkout, 'archive', identity.commit, ...candidateFiles]));
      checked('tar', ['-x', '-C', candidate], { input: archive });
    } else {
      // Permit an offline sandbox check while preparing edits. No real harness is mounted.
      checked('cp', ['--parents', '-R', ...candidateFiles, candidate], { cwd: checkout });
    }
    const tools = ['/usr/bin', '/usr/lib', '/usr/share/terminfo'];
    const mounts = tools.filter((dir) => existsSync(dir)).flatMap((dir) => ['--ro-bind', dir, dir]);
    for (const [target, defaultRelative] of [['/bin', 'usr/bin'], ['/lib', 'usr/lib'], ['/lib64', 'usr/lib']]) {
      if (!existsSync(target)) continue;
      const source = realpathSync(target);
      if (source === target) mounts.push('--ro-bind', source, target);
      else mounts.push('--symlink', source.startsWith('/') ? source.slice(1) : defaultRelative, target);
    }
    const passwd = join(initial, 'passwd'), group = join(initial, 'group');
    writeFileSync(passwd, `relay-fixture:x:${process.getuid?.()}:${process.getgid?.()}:Relay fixture:/evidence:/bin/sh\n`);
    writeFileSync(group, `relay-fixture:x:${process.getgid?.()}:\n`);
    const bindings = mode === 'run' ? ['--ro-bind', realpathSync(/** @type {string} */ (values.claude)), '/opt/claude'] : [];
    /** @type {string[]} */
    const donorMounts = [], donorEnv = [];
    if (donor !== null) {
      // A fresh copy of the fixture state for this case; the owner packages and config stay read-only.
      const { manifest, bundle } = donor, owners = manifest.identity.owners, fixture = join(output, 'donor');
      cpSync(join(bundle, 'fixture'), fixture, { recursive: true, verbatimSymlinks: true });
      donorMounts.push('--tmpfs', SANDBOX.owners,
        '--ro-bind', owners['tasks-claim-guard'].path, `${SANDBOX.owners}/.cargo/bin/tasks`,
        '--ro-bind', owners.familiar.path, `${SANDBOX.owners}/d/familiar`,
        '--symlink', `${SANDBOX.fixture}/hq/.githooks/harness-state-refresh`, `${SANDBOX.owners}/.local/bin/harness-state-refresh`,
        '--remount-ro', SANDBOX.owners,
        '--ro-bind', join(fixture, 'stop.json'), `${SANDBOX.fixture}/stop.json`);
      donorEnv.push('--setenv', 'RELAY_PILOT_DONOR', JSON.stringify({ config: manifest.config.sha256, tasks: owners['tasks-claim-guard'].sha256,
        familiar: owners.familiar.launcher, refresh: owners['harness-state-refresh'].script, hostFamiliar: owners.familiar.path }));
    }
    const args = ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--hostname', 'relay-qualification',
      '--die-with-parent', '--clearenv', '--setenv', 'PATH', path, '--setenv', 'HOME', '/evidence', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'RELAY_PILOT_REVISION', identity.commit, '--setenv', 'RELAY_PILOT_HOST_MARKER', hidden,
      '--setenv', 'RELAY_PILOT_HOST_PID', String(process.pid), ...donorEnv,
      ...mounts, '--ro-bind', passwd, '/etc/passwd', '--ro-bind', group, '/etc/group', '--ro-bind', process.execPath, '/opt/node', ...bindings, '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      '--ro-bind', candidate, '/relay', '--bind', output, '/evidence', ...donorMounts, '--chdir', '/relay', '--', '/opt/node', probe,
      ...(mode === 'run' ? ['run', '--claude', '/opt/claude', '--output', '/evidence/run', '--case', values.case,
        ...(donor === null ? ['--outer-ms', '20000'] : ['--outer-ms', String(DONOR_OUTER_MS), '--donor', `${SANDBOX.fixture}/stop.json`, '--donor-sha256', donor.manifest.config.sha256])]
        : ['preflight'])];
    const result = spawnSync('timeout', ['--signal=INT', '--kill-after=5s', `${wall}s`, 'bwrap', ...args],
      { stdio: 'inherit', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });
    if (result.error) throw result.error;
    if (mode === 'run' && !existsSync(join(output, 'run', 'verdict.json'))) {
      writeFileSync(join(output, 'launch-failure.json'), `${JSON.stringify({
        passed: false, status: result.status, signal: result.signal, firstBoundary: 'unknown',
        reason: 'sandbox ended before the pilot finalized', revision: identity.commit, scenario: values.case, wallSeconds: wall,
      })}\n`, { mode: 0o600 });
    }
    process.exitCode = result.status ?? 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Refused && mode === 'run' && values.output && existsSync(resolve(values.output))) {
      writeFileSync(join(resolve(values.output), 'launch-refused.json'), `${JSON.stringify({ passed: false, firstBoundary: 'unknown',
        reason: message, scenario: values.case, donor: values.donor ?? null })}\n`, { mode: 0o600 });
    }
    process.stderr.write(`addressed sandbox: ${message}\n`);
    process.exitCode = 1;
  } finally { rmSync(initial, { recursive: true, force: true }); }
}
