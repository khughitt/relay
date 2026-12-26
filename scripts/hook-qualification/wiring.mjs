// @ts-check
// Read-only per-host check that a manifest set's recorded baseline is what its host has installed.
//   node wiring.mjs --settings-root REPO --snapshot FROZEN_SETTINGS MANIFEST_SET...
// The baseline is the composition being replaced, so its settings are read from the commit each manifest records
// (`settings`: repository `hq-local`, commit, path and blob) in the Git repository that tracks hq's harness settings
// files (hq's `local`, named by --settings-root), never from the live file: a composition that has already been
// replaced can still be measured. The runtime package and subscriber file its relay line names are hashed on disk,
// because the measurement runs them.
// A manifest's event is its relay route key: `Notification:idle_prompt` binds the relay command under the
// native Notification event whose group matcher selects idle_prompt and whose last argument is that key.
// Wiring is what the harness reads for hooks: the settings file's hooks table (for agy, its one group's event
// tables), the deployed relay artifact and the subscriber config. Other settings, such as a model's effort
// level, are not compared. The harness settings link is deliberately not an argument: callers may run this
// over SSH where that protected link cannot be named.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { agyGroup, deployedAgyRelayBinding } from './agy-hooks.mjs';
import { packageSha256 } from './deployment.mjs';
import { deployedRelayBinding, sameHooksTable } from './hook-settings.mjs';
import { recordedSettings } from './settings-root.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function requireThat(ok, message) { if (!ok) throw new Error(message); }

/**
 * The recorded wiring of one route: its relay line in the settings file at the manifest's commit, and whether that
 * file's hooks table is the snapshot's. agy's is read and compared through its one group's event tables.
 * @param {any} manifest @param {string} file @param {{settingsRoot: string, snapshotValue: any}} sources
 */
function recordedWiring(manifest, file, { settingsRoot, snapshotValue }) {
  requireThat(manifest.settings?.repository === 'hq-local' && manifest.deployed, `${file}: the ${manifest.event} route needs hq-local settings and a deployed baseline`);
  const text = recordedSettings(settingsRoot, manifest.settings);
  if (manifest.harness === 'agy') {
    const { table } = agyGroup(text);
    return { binding: { ...deployedAgyRelayBinding(table, manifest.event), matcher: null, event: manifest.event },
      sameTable: isDeepStrictEqual(table, agyGroup(JSON.stringify(snapshotValue)).table) };
  }
  const value = JSON.parse(text);
  return { binding: deployedRelayBinding(value.hooks, manifest.event, manifest.harness), sameTable: sameHooksTable(value, snapshotValue) };
}

/** @param {{settingsRoot: string, snapshot: string, manifests: string[]}} options */
export function checkWiring({ settingsRoot, snapshot, manifests }) {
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
      const { binding, sameTable } = recordedWiring(manifest, file, { settingsRoot, snapshotValue });
      const installed = dirname(dirname(binding.entry));
      const checks = [
        ['executing hostname', executingHost, manifest.host],
        ['manifest set hostname', Array.isArray(set.manifests) ? set.host ?? null : manifest.host, manifest.host],
        ['snapshot sha256 = frozen settings sha256', sha(snapshotBytes), settings.liveSha256],
        ['recorded hooks table = snapshot hooks table', sameTable, true],
        ['deployed package listing sha256', packageSha256(installed), deployed.packageSha256],
        ['deployed subscriber config sha256', sha(readFileSync(binding.config)), deployed.configSha256],
        ['relay line outer budget', binding.outerMs, deployed.outerMs],
      ];
      for (const [, got, want] of checks) if (got !== want) ok = false;
      reports.push({ file, host: manifest.host, event: manifest.event, version: manifest.version, mode: manifest.mode,
        info: `binding ${binding.event} matcher ${JSON.stringify(binding.matcher)} timeout ${JSON.stringify(binding.timeout)}; settings read at hq-local commit ${settings.commit} blob ${settings.blob}`,
        checks });
    }
  }
  return { ok, reports };
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'settings-root': { type: 'string' }, snapshot: { type: 'string' } } });
  requireThat(values['settings-root'] && values.snapshot && positionals.length > 0,
    'usage: node wiring.mjs --settings-root REPO --snapshot FROZEN_SETTINGS MANIFEST_SET...');
  const { ok, reports } = checkWiring({ settingsRoot: resolve(values['settings-root']), snapshot: resolve(values.snapshot), manifests: positionals.map((file) => resolve(file)) });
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
