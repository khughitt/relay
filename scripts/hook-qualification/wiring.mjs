// @ts-check
// Read-only per-host deployment wiring check for latency support across versions and modes.
//   node wiring.mjs --hq HQ_CHECKOUT --snapshot FROZEN_SETTINGS MANIFEST_SET...
// A manifest's event is its relay route key: `Notification:idle_prompt` binds the relay command under the
// native Notification event whose group matcher selects idle_prompt and whose last argument is that key.
// Wiring is what the harness reads for hooks: the live settings file's hooks table, the deployed relay
// artifact and the subscriber config. Other settings, such as a model's effort level, are not compared,
// and the settings source's recorded commit and blob are context only. The harness settings link is
// deliberately not an argument: callers may run this over SSH where that protected link cannot be named.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { packageSha256 } from './deployment.mjs';
import { deployedRelayBinding, sameHooksTable } from './hook-settings.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function requireThat(ok, message) { if (!ok) throw new Error(message); }

export function checkWiring({ hq, snapshot, manifests }) {
  const repo = realpathSync(hq);
  const snapshotBytes = readFileSync(snapshot);
  const snapshotValue = JSON.parse(snapshotBytes.toString('utf8'));
  const executingHost = hostname();
  const reports = [];
  let ok = true;
  for (const file of manifests) {
    const set = JSON.parse(readFileSync(file, 'utf8'));
    const manifests = set.manifests ?? [set];
    requireThat(Array.isArray(manifests) && manifests.length > 0, `${file}: the manifest set names no routes`);
    for (const manifest of manifests) {
      const settings = manifest.settings, deployed = manifest.deployed;
      requireThat(settings?.repository === 'hq' && deployed, `${file}: the route needs hq settings and a deployed baseline`);
      const path = settings.path;
      requireThat(typeof path === 'string' && path === normalize(path) && !isAbsolute(path) && path !== '..' && !path.startsWith('../'),
        `${file}: settings path must be relative to hq`);
      const liveValue = JSON.parse(readFileSync(join(repo, path), 'utf8'));
      const binding = deployedRelayBinding(liveValue.hooks, manifest.event);
      const installed = dirname(dirname(binding.entry));
      const checks = [
        ['executing hostname', executingHost, manifest.host],
        ['manifest set hostname', Array.isArray(set.manifests) ? set.host ?? null : manifest.host, manifest.host],
        ['snapshot sha256 = frozen live sha256', sha(snapshotBytes), settings.liveSha256],
        ['live hooks table = snapshot hooks table', sameHooksTable(liveValue, snapshotValue), true],
        ['deployed package listing sha256', packageSha256(installed), deployed.packageSha256],
        ['deployed subscriber config sha256', sha(readFileSync(binding.config)), deployed.configSha256],
        ['relay line outer budget', binding.outerMs, deployed.outerMs],
      ];
      for (const [, got, want] of checks) if (got !== want) ok = false;
      reports.push({ file, host: manifest.host, event: manifest.event, version: manifest.version, mode: manifest.mode,
        info: `binding ${binding.event} matcher ${JSON.stringify(binding.matcher)} timeout ${JSON.stringify(binding.timeout)}; settings source recorded at hq commit ${settings.commit} blob ${settings.blob}`,
        checks });
    }
  }
  return { ok, reports };
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { hq: { type: 'string' }, snapshot: { type: 'string' } } });
  requireThat(values.hq && values.snapshot && positionals.length > 0,
    'usage: node wiring.mjs --hq HQ_CHECKOUT --snapshot FROZEN_SETTINGS MANIFEST_SET...');
  const { ok, reports } = checkWiring({ hq: resolve(values.hq), snapshot: resolve(values.snapshot), manifests: positionals.map((file) => resolve(file)) });
  for (const report of reports) {
    process.stdout.write(`== ${basename(report.file)} (${report.host}, ${report.event}, recorded ${report.version} ${report.mode})\n`);
    process.stdout.write(`  (info) ${report.info}\n`);
    for (const [name, got, want] of report.checks) {
      const pass = got === want;
      const detail = pass ? '' : ` (got ${String(got).slice(0, 80)}; expected ${String(want).slice(0, 80)})`;
      process.stdout.write(`  ${name}: ${pass ? 'PASS' : 'FAIL'}${detail}\n`);
    }
  }
  process.stdout.write(`${ok ? 'ALL PASS' : 'SOME FAIL'}\n`);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { process.stderr.write(`wiring.mjs: ${error.message}\n`); process.exitCode = 2; }
}
