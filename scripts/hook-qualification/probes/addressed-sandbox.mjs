// @ts-check
// Host-side entry for the addressed pilot. The child sees runtime libraries, pinned
// binaries and source, and the designated evidence directory. It has no host home or etc.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkoutIdentity } from './cli.mjs';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const probe = '/relay/scripts/hook-qualification/probes/addressed.mjs';
const candidateFiles = ['bin', 'src', 'scripts/hook-qualification', 'package.json'];
const path = '/opt:/usr/bin:/bin';
const mode = process.argv[2];
const usage = () => process.stdout.write('Usage: node addressed-sandbox.mjs preflight | run --revision SHA --claude PATH --output DIR [--case NAME]\n');

/** @param {string} program @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [options] */
function checked(program, args, options = {}) {
  const result = spawnSync(program, args, { timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, ...options });
  if (result.status !== 0) throw new Error(`${program} failed (${result.error?.message ?? result.status ?? result.signal})${result.stderr?.length ? `: ${result.stderr}` : ''}`);
  return result.stdout;
}

if (mode === undefined || mode === '--help') usage();
else {
  const initial = mkdtempSync(join(tmpdir(), 'relay-addressed-sandbox-'));
  try {
    const { values } = parseArgs({ args: process.argv.slice(3), options: {
      revision: { type: 'string' }, claude: { type: 'string' }, output: { type: 'string' }, case: { type: 'string', default: 'delivery' },
    } });
    if (!['preflight', 'run'].includes(mode)) throw new Error('expected preflight or run');
    const candidate = join(initial, 'candidate'), hidden = join(initial, 'host-only-marker');
    mkdirSync(candidate, { mode: 0o700 });
    writeFileSync(hidden, 'must be hidden', { mode: 0o600 });
    const identity = checkoutIdentity(realpathSync(checkout), candidateFiles);
    if (mode === 'run' && (!values.revision || values.revision !== identity.commit || identity.dirty || !values.claude || !values.output)) {
      throw new Error('run requires the exact clean checkout revision, Claude binary, and a new evidence directory');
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
    const output = mode === 'run' ? resolve(/** @type {string} */ (values.output)) : join(initial, 'evidence');
    mkdirSync(output, { mode: 0o700 });
    chmodSync(output, 0o700);
    const bindings = mode === 'run' ? ['--ro-bind', realpathSync(/** @type {string} */ (values.claude)), '/opt/claude'] : [];
    const args = ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--hostname', 'relay-qualification',
      '--die-with-parent', '--clearenv', '--setenv', 'PATH', path, '--setenv', 'HOME', '/evidence', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'RELAY_PILOT_REVISION', identity.commit, '--setenv', 'RELAY_PILOT_HOST_MARKER', hidden,
      '--setenv', 'RELAY_PILOT_HOST_PID', String(process.pid),
      ...mounts, '--ro-bind', passwd, '/etc/passwd', '--ro-bind', group, '/etc/group', '--ro-bind', process.execPath, '/opt/node', ...bindings, '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      '--ro-bind', candidate, '/relay', '--bind', output, '/evidence', '--chdir', '/relay', '--', '/opt/node', probe,
      ...(mode === 'run' ? ['run', '--claude', '/opt/claude', '--output', '/evidence/run', '--outer-ms', '20000', '--case', values.case] : ['preflight'])];
    const result = spawnSync('timeout', ['--signal=INT', '--kill-after=5s', mode === 'run' ? '175s' : '15s', 'bwrap', ...args],
      { stdio: 'inherit', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });
    if (result.error) throw result.error;
    if (mode === 'run' && !existsSync(join(output, 'run', 'verdict.json'))) {
      writeFileSync(join(output, 'launch-failure.json'), `${JSON.stringify({
        passed: false, status: result.status, signal: result.signal, firstBoundary: 'unknown',
        reason: 'sandbox ended before the pilot finalized', revision: identity.commit, scenario: values.case,
      })}\n`, { mode: 0o600 });
    }
    process.exitCode = result.status ?? 1;
  } catch (error) {
    process.stderr.write(`addressed sandbox: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  } finally { rmSync(initial, { recursive: true, force: true }); }
}
