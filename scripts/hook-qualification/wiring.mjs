// @ts-check
// Read-only per-host deployment wiring check for latency support across versions and modes.
//   node wiring.mjs [--hq HQ_CHECKOUT] [--settings-root REPO] --snapshot FROZEN_SETTINGS MANIFEST_SET...
// An agy route's settings live in the Git repository that tracks hq's agy hooks file (hq's `local`, named
// by --settings-root), read through its one group's event tables; every other route's in the hq checkout.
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
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { agyGroup, deployedAgyRelayBinding } from './agy-hooks.mjs';
import { packageSha256 } from './deployment.mjs';
import { deployedRelayBinding, sameHooksTable } from './hook-settings.mjs';
import { settingsRootFile } from './settings-root.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function requireThat(ok, message) { if (!ok) throw new Error(message); }

/**
 * The live wiring of one route: an agy route's relay line in the settings root's agy hooks file, compared
 * by its group's event tables; any other route's in the hq checkout's settings, compared by hooks table.
 * @param {any} manifest @param {string} file @param {{hq?: string, settingsRoot?: string, snapshotValue: any}} sources
 */
function liveWiring(manifest, file, { hq, settingsRoot, snapshotValue }) {
  const settings = manifest.settings, path = settings?.path;
  if (manifest.harness === 'agy') {
    requireThat(settings?.repository === 'hq-local' && manifest.deployed, `${file}: the agy route needs hq-local settings and a deployed baseline`);
    requireThat(typeof settingsRoot === 'string', `${file}: an agy route needs --settings-root`);
    const { table } = agyGroup(readFileSync(settingsRootFile(settingsRoot, path).file, 'utf8'));
    return { binding: { ...deployedAgyRelayBinding(table, manifest.event), matcher: null, event: manifest.event },
      sameTable: isDeepStrictEqual(table, agyGroup(JSON.stringify(snapshotValue)).table), source: 'hq-local' };
  }
  requireThat(settings?.repository === 'hq' && manifest.deployed, `${file}: the route needs hq settings and a deployed baseline`);
  requireThat(typeof hq === 'string', `${file}: the route needs --hq`);
  requireThat(typeof path === 'string' && path === normalize(path) && !isAbsolute(path) && path !== '..' && !path.startsWith('../'),
    `${file}: settings path must be relative to hq`);
  const liveValue = JSON.parse(readFileSync(join(realpathSync(hq), path), 'utf8'));
  return { binding: deployedRelayBinding(liveValue.hooks, manifest.event), sameTable: sameHooksTable(liveValue, snapshotValue), source: 'hq' };
}

/** @param {{hq?: string, settingsRoot?: string, snapshot: string, manifests: string[]}} options */
export function checkWiring({ hq, settingsRoot, snapshot, manifests }) {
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
      const { binding, sameTable, source } = liveWiring(manifest, file, { hq, settingsRoot, snapshotValue });
      const installed = dirname(dirname(binding.entry));
      const checks = [
        ['executing hostname', executingHost, manifest.host],
        ['manifest set hostname', Array.isArray(set.manifests) ? set.host ?? null : manifest.host, manifest.host],
        ['snapshot sha256 = frozen live sha256', sha(snapshotBytes), settings.liveSha256],
        ['live hooks table = snapshot hooks table', sameTable, true],
        ['deployed package listing sha256', packageSha256(installed), deployed.packageSha256],
        ['deployed subscriber config sha256', sha(readFileSync(binding.config)), deployed.configSha256],
        ['relay line outer budget', binding.outerMs, deployed.outerMs],
      ];
      for (const [, got, want] of checks) if (got !== want) ok = false;
      reports.push({ file, host: manifest.host, event: manifest.event, version: manifest.version, mode: manifest.mode,
        info: `binding ${binding.event} matcher ${JSON.stringify(binding.matcher)} timeout ${JSON.stringify(binding.timeout)}; settings source recorded at ${source} commit ${settings.commit} blob ${settings.blob}`,
        checks });
    }
  }
  return { ok, reports };
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { hq: { type: 'string' }, 'settings-root': { type: 'string' }, snapshot: { type: 'string' } } });
  requireThat((values.hq || values['settings-root']) && values.snapshot && positionals.length > 0,
    'usage: node wiring.mjs [--hq HQ_CHECKOUT] [--settings-root REPO] --snapshot FROZEN_SETTINGS MANIFEST_SET...');
  const { ok, reports } = checkWiring({ hq: values.hq && resolve(values.hq), settingsRoot: values['settings-root'] && resolve(values['settings-root']), snapshot: resolve(values.snapshot), manifests: positionals.map((file) => resolve(file)) });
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
