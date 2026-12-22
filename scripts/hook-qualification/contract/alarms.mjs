// @ts-check
// Contract probe alarms: drift and cannot-run alarms kept in the host contract store, the settings files whose
// hook tables wire a drifted route with the cutover that would roll it back, the desktop notices (one when an
// alarm is raised, then a daily summary while any stay active), and the recovered check that clears a drift alarm.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CONTRACT_CHECKS, mergeQualification } from '../../../src/install/qualification.js';
import { agyGroup, relayLines } from '../agy-hooks.mjs';
import { commandWords, routeOf } from '../hook-settings.mjs';

/**
 * @typedef {import("../../../src/types.js").ContractStore} ContractStore
 * @typedef {{file: string, wired: boolean|null, error?: string}} Wiring
 * @typedef {{id: string, kind: 'drift'|'cannot-run'|'promote-failed', harness: string, version: string, mode: string, raised: string, lastRaised: string,
 *   lastNotified?: string, cleared: {at: string, reason: string}|null, attempt: string, event?: string, role?: string, check?: string, evidence?: string[],
 *   files?: string[], outcome?: string, cause?: string|null, retry?: string, text: string}} Alarm
 * @typedef {{kind: Alarm['kind']|'summary', text: string}} Notice
 * @typedef {'settings'|'agy'|'none'} TableFormat the `hooks` table of a Claude Code or Codex settings file, an agy hooks file's one
 *   group, or, read for agy, the empty table of a hooks-less file that is no agy hooks file
 */

const slug = (/** @type {string} */ value) => value.replace(/[^A-Za-z0-9._-]+/g, '_');
const EVIDENCE = 400;
/** How long an active alarm goes without a desktop notice before a pass sends the summary. */
export const REMIND_MS = 24 * 3600 * 1000;

/** The words of a hook command: parsed when the generator's syntax allows, else split on whitespace with quotes dropped. @param {string} command */
function words(command) {
  try { return commandWords(command); } catch { return command.trim().split(/\s+/).map((word) => word.replace(/^['"]|['"]$/g, '')); }
}

/** Whether a value is a JSON object (not null, not a list). @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The hook table one settings file's text holds, read for a harness. A file with a `hooks` key (a Claude Code
 * settings file or a Codex hooks.json) is read by that key, whatever the harness. Read for agy, a file without
 * one is hq's agy hooks file when any of its values is an object carrying `enabled` (an agy group always does):
 * it goes through agy-hooks.mjs, agyGroup's one enabled group, whose event lists hold bare command entries. A
 * hooks-less object with no such value (an empty Codex hooks file, a Claude Code settings file without hooks) is
 * no agy hooks file and reads as an empty `none` table, wiring nothing. Throws when the text is not JSON or
 * agyGroup refuses the file (a disabled or malformed agy group, or a value that is not an object).
 * @param {string} text @param {string} harness @returns {{format: TableFormat, hooks: any}}
 */
export function hookTable(text, harness) {
  const value = JSON.parse(text);
  if (harness !== 'agy' || (isObject(value) && Object.hasOwn(value, 'hooks'))) return { format: 'settings', hooks: value.hooks };
  if (isObject(value) && !Object.values(value).some((group) => isObject(group) && Object.hasOwn(group, 'enabled'))) return { format: 'none', hooks: {} };
  return { format: 'agy', hooks: agyGroup(text).table };
}

/**
 * Whether a settings file's text wires any relay `hook` command for this harness. Read for agy, a file
 * agy-hooks.mjs cannot read as an agy hooks file wires none; any other failure throws.
 * @param {string} text @param {string} harness
 */
export function fileWiresHarness(text, harness) {
  let table;
  try { table = hookTable(text, harness); } catch (error) { if (harness === 'agy') return false; throw error; }
  return wiresHarness(table.hooks, harness, table.format);
}

/**
 * Whether a hooks table holds a relay `hook` command for this harness carrying this route key, under the
 * route's native event. A declared settings list may mix harnesses' files, so the command's `--harness`
 * must name the alarm's.
 * @param {any} hooks @param {string} routeKey @param {string} harness @param {TableFormat} [format]
 */
export function wiresRoute(hooks, routeKey, harness, format = 'settings') {
  const { event } = routeOf(routeKey);
  return relayHooks(hooks, event, format).some((hook) => hook.routeKey === routeKey && hook.harness === harness);
}

/**
 * Whether a hooks table holds any relay `hook` command for this harness, on any route.
 * @param {any} hooks @param {string} harness @param {TableFormat} [format]
 */
export const wiresHarness = (hooks, harness, format = 'settings') => Object.keys(hooks ?? {}).some((event) => relayHooks(hooks, event, format).some((hook) => hook.harness === harness));

/**
 * The relay `hook` commands under one native event of a hooks table, as their `--harness` value and route key.
 * An agy table's relay lines are agy-hooks.mjs's relayLines (bare or behind a capture program's `--`).
 * @param {any} hooks @param {string} event @param {TableFormat} [format] @returns {{harness: string|null, routeKey: string|undefined}[]}
 */
function relayHooks(hooks, event, format = 'settings') {
  if (format === 'agy') {
    return relayLines(hooks, event).map((line) => {
      const argv = commandWords(line.command), flag = argv.lastIndexOf('--harness');
      return { harness: flag >= 0 ? argv[flag + 1] ?? null : null, routeKey: line.event };
    });
  }
  const groups = hooks?.[event];
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) throw new Error(`hooks.${event} is not a list`);
  return groups.flatMap((group) => (group?.hooks ?? []).flatMap((/** @type {any} */ hook) => {
    if (typeof hook?.command !== 'string') return [];
    const argv = words(hook.command), at = argv.findIndex((word) => ['relay.js', 'relay'].includes(basename(word)));
    if (at < 0 || argv[at + 1] !== 'hook') return [];
    const flag = argv.indexOf('--harness', at);
    return [{ harness: flag >= 0 ? argv[flag + 1] : null, routeKey: argv.at(-1) }];
  }));
}

/**
 * Reads each settings file's hook table afresh (hookTable: an agy alarm reads hq's agy hooks file through
 * agy-hooks.mjs). A missing file wires nothing; a file that cannot be read or parsed is reported with
 * `wired: null`, which never counts as unwired.
 * @param {string} harness @param {string} routeKey @param {string[]} files @param {(file: string) => string} [read]
 * @returns {Wiring[]}
 */
export function wiringOf(harness, routeKey, files, read = (file) => readFileSync(file, 'utf8')) {
  return [...new Set(files)].map((file) => {
    if (!existsSync(file)) return { file, wired: false };
    try {
      const table = hookTable(read(file), harness);
      return { file, wired: wiresRoute(table.hooks, routeKey, harness, table.format) };
    }
    catch (error) { return { file, wired: null, error: error instanceof Error ? error.message : String(error) }; }
  });
}

/** The latest cutover that changed this file, with every file its artifact would restore. @param {import("../../../src/types.js").Cutover[]} cutovers @param {string} file */
export function cutoverFor(cutovers, file) {
  const entry = cutovers.filter((cutover) => cutover.target === file).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (!entry) return null;
  return { ...entry, restores: [...new Set(cutovers.filter((cutover) => cutover.artifact === entry.artifact).map((cutover) => cutover.target))] };
}

/** @param {{harness: string, version: string, mode: string, event: string, role: string, check: string}} alarm */
export const driftId = ({ harness, version, mode, event, role, check }) => slug(`drift-${harness}-${version}-${mode}-${event}-${role}-${check}`);
/** @param {{harness: string, version: string, mode: string}} alarm */
export const cannotRunId = ({ harness, version, mode }) => slug(`cannot-run-${harness}-${version}-${mode}`);

/**
 * The text of a drift alarm: the route, its role, the failed check and the version, each settings file whose
 * hook table wires the route with its cutover (artifact, frozen recovery command and the files a rollback
 * restores) or the hand edit when none is recorded, and how the alarm clears.
 * @param {Alarm} alarm @param {Wiring[]} wiring @param {import("../../../src/types.js").Cutover[]} cutovers
 */
export function driftText(alarm, wiring, cutovers) {
  const { harness, version, mode, event = '', role = '', check = '', evidence = [] } = alarm;
  const native = routeOf(event).event;
  const lines = [`relay contract drift: ${harness} ${version} ${mode}, route ${event} (${role}): ${check} drifted. ${evidence.join('; ').slice(0, EVIDENCE)}`];
  const wired = wiring.filter((entry) => entry.wired !== false);
  if (!wired.length) {
    lines.push(`No relay hook for ${event} was found in ${wiring.map((entry) => entry.file).join(', ') || 'any declared settings file'}.`
      + (alarm.files?.length ? '' : ' The alarm named no settings file when it was raised: the scan found no wiring, so it cannot show the route removed. Declare every settings file that may wire it with --settings.'));
  }
  for (const entry of wired) {
    const where = entry.wired === null ? `${entry.file} cannot be read (${entry.error}), so it may wire ${event}` : `${entry.file} wires ${event}`;
    const cutover = cutoverFor(cutovers, entry.file);
    lines.push(cutover
      ? `${where}: roll back cutover ${cutover.artifact} (${cutover.at}) with: ${cutover.recoveryCommand} (restores ${cutover.restores.join(', ')}; a file edited since the cutover refuses as TARGET_DRIFT and needs the hand edit)`
      : `${where}: no cutover is recorded for it; edit the relay hook command ending in ${event} out of ${harness === 'agy' ? `the ${native} list of its agy hooks group` : `hooks.${native}`} by hand, or plan a new cutover from the current file`);
  }
  if (role === 'observer') lines.push('An observer route cannot block the harness; leaving it wired is the operator\'s choice.');
  lines.push(`Clears when no relay hook for ${event} remains in the declared settings files, the cutover targets and the files this alarm named`
    + ` (once it has named one), when the installed ${harness} has ${check} observed, or when another installed ${harness} version's probe records ${check}`
    + ` passed or not-applicable (or drift under that version's own active alarm): contract.mjs recovered --alarm ${alarm.id} --settings FILE...`);
  return lines.join('\n');
}

/** @param {Alarm} alarm */
export const cannotRunText = (alarm) => `relay contract probe cannot run: ${alarm.harness} ${alarm.version} ${alarm.mode}: ${alarm.outcome}: ${alarm.cause}. ${alarm.retry}`;

/**
 * One drift alarm per drift cell of a contract block a completed attempt wrote.
 * @param {{harness: string, block: import("../../../src/types.js").ContractBlock, attempt: string, now: string}} options
 */
export function driftAlarms({ harness, block, attempt, now }) {
  return block.routes.flatMap((route) => CONTRACT_CHECKS.filter((check) => route[/** @type {keyof import("../../../src/types.js").ContractChecks} */ (check)].status === 'drift').map((check) => {
    const cell = route[/** @type {keyof import("../../../src/types.js").ContractChecks} */ (check)];
    const fields = { harness, version: block.version, mode: block.sessionMode, event: route.event, role: route.role, check };
    return /** @type {Alarm} */ ({ id: driftId(fields), kind: 'drift', ...fields, evidence: cell.evidence, attempt, files: [], raised: now, lastRaised: now, cleared: null, text: '' });
  }));
}

/** @param {ContractStore} store */
export const activeAlarms = (store) => /** @type {Alarm[]} */ (store.alarms).filter((alarm) => alarm.cleared === null);

/**
 * Adds the alarm when no active alarm has its id, else refreshes the active one's fields (keeping when it
 * was first raised, its last notice, which a raised alarm never carries, and every file it has named).
 * Returns whether it is new.
 * @param {ContractStore} store @param {Alarm} alarm
 */
export function upsertAlarm(store, alarm) {
  const current = activeAlarms(store).find((entry) => entry.id === alarm.id);
  if (current) {
    Object.assign(current, { ...alarm, raised: current.raised, ...(alarm.kind === 'drift' ? { files: namedFiles(current, alarm.files ?? []) } : {}) });
    return false;
  }
  store.alarms.push(alarm);
  return true;
}

/**
 * Whether an active alarm is owed a notice: it has never been shown (raised before notices were tracked, or
 * raised without one), or its last notice is a day old. @param {Alarm} alarm @param {Date} now
 */
export const reminderDue = (alarm, now) => !alarm.lastNotified || now.getTime() - Date.parse(alarm.lastNotified) >= REMIND_MS;

/**
 * The one notice that stands for every active alarm: how many, counted per harness, version, mode and kind,
 * and where their full text is.
 * @param {Alarm[]} alarms @returns {Notice}
 */
export function summaryNotice(alarms) {
  /** @type {Map<string, Map<string, number>>} */
  const groups = new Map();
  for (const alarm of alarms) {
    const key = `${alarm.harness} ${alarm.version} ${alarm.mode}`, kinds = groups.get(key) ?? new Map();
    kinds.set(alarm.kind, (kinds.get(alarm.kind) ?? 0) + 1);
    groups.set(key, kinds);
  }
  const counted = [...groups].map(([key, kinds]) => `${key}: ${[...kinds].map(([kind, n]) => `${n} ${kind}`).join(', ')}`).join('; ');
  const one = alarms.length === 1;
  return { kind: 'summary', text: `${alarms.length} relay contract alarm${one ? ' is' : 's are'} still active: ${counted}. `
    + `Each was shown when raised; the full text is in journalctl --user -u relay-contract-watch and node scripts/hook-qualification/contract.mjs alarms.` };
}

/** @param {ContractStore} store @param {string} id @param {string} at @param {string} reason */
export function clearAlarm(store, id, at, reason) {
  const current = activeAlarms(store).find((entry) => entry.id === id);
  if (!current) throw new Error(`no active alarm ${id}`);
  current.cleared = { at, reason };
}

/**
 * The files a drift alarm names: those it named before, then the ones a scan now finds wired (or
 * unreadable), in first-seen order. A file once named stays named.
 * @param {Alarm} alarm @param {string[]} found
 */
export const namedFiles = (alarm, found) => [...new Set([...(alarm.files ?? []), ...found])];

/**
 * Whether a drift alarm's route has recovered. An alarm for a version the host no longer runs is superseded
 * once the installed version's probe records the same check conclusively (passed or not-applicable, or drift
 * while the installed version's own drift alarm for the route is active: `carried`), whatever settings files it
 * names: it is this host's observation of a version it has left. A drift no active alarm carries (from the
 * committed record, or under an alarm since cleared) leaves it in place. Otherwise either the installed harness version has the check observed
 * (passed or not-applicable at exactly that version and mode, in the committed record merged with the host
 * store), or the alarm has named at least one settings file and a fresh read of every file scanned (the
 * declared settings files, the cutover targets and the files the alarm named) shows no relay hook carrying
 * the route key. An alarm that has named no file is never recovered by the scan: finding no wiring there
 * means the scan missed the route's hook table, not that it was removed.
 * Version-based recovery is skipped when the alarm names a settings file in `shared`, one lying outside this
 * host's home: other hosts read that file too, and the version installed here says nothing about theirs, so
 * such an alarm at the installed version clears only on the scan.
 * @param {{alarm: Alarm, wiring: Wiring[], installed: string|null, merged: import("../../../src/types.js").MergedQualification, platform: string, shared?: string[], carried: boolean}} options
 * @returns {{recovered: boolean, reason: string}}
 */
export function recoveredCheck({ alarm, wiring, installed, merged, platform, shared = [], carried }) {
  const cell = installed === null ? null : merged.cells.find((o) => o.version === installed && o.sessionMode === alarm.mode && o.platform === platform
    && o.event === alarm.event && o.role === alarm.role && o.check === alarm.check);
  const observed = cell && ['passed', 'not-applicable'].includes(cell.cell.status);
  if (observed && !shared.length) return { recovered: true, reason: `the installed ${alarm.harness} ${installed} has ${alarm.check} observed ${cell.cell.status} (${cell.cell.at})` };
  if (cell && installed !== alarm.version && (observed || (cell.cell.status === 'drift' && carried))) {
    return { recovered: true, reason: `${alarm.harness} ${alarm.version} is no longer installed: ${installed} has ${alarm.check} ${cell.cell.status} for ${alarm.event} (${alarm.role}) in ${alarm.mode} mode (${cell.cell.at})`
      + (cell.cell.status === 'drift' ? `, which ${installed}'s own active drift alarm carries` : '') };
  }
  const version = shared.length
    ? `the installed version does not clear it: ${shared.join(', ')} ${shared.length === 1 ? 'lies' : 'lie'} outside this host's home, so other hosts read ${shared.length === 1 ? 'it' : 'them'}; only removing the route, or another installed version's probe recording ${alarm.check} passed or not-applicable (or drift under its own active alarm), clears the alarm`
    : `the installed ${alarm.harness} ${installed ?? 'version is unknown'}${cell ? ` has ${alarm.check} ${cell.cell.status}` : ` has no ${alarm.check} observation in ${alarm.mode} mode`}`;
  const read = wiring.map((entry) => entry.file).join(', ') || 'no file';
  if (!alarm.files?.length) {
    return { recovered: false, reason: `the alarm named no settings file when it was raised: the scan found no wiring for ${alarm.event} (read ${read}), so it cannot show the route removed; ${version}` };
  }
  const wired = wiring.filter((entry) => entry.wired !== false);
  if (!wired.length) return { recovered: true, reason: `no relay hook for ${alarm.event} remains in ${read}` };
  return { recovered: false, reason: `${wired.map((entry) => entry.wired === null ? `${entry.file} cannot be read (${entry.error})` : `${entry.file} still wires ${alarm.event}`).join('; ')}; ${version}` };
}

/**
 * Whether a settings file lies outside this host's home: its real path (or, while it does not exist, its
 * absolute path) is not under the real path of `home`. A rendered home that resolves into a synced checkout
 * is such a file.
 * @param {string} file @param {string|undefined} home
 */
export function outsideHome(file, home) {
  if (!home) return true;
  const real = (/** @type {string} */ path) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const inside = relative(real(home), real(file));
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
}

/** The committed record and the host store's observations, merged as install merges them. @param {string} harness @param {any} committed @param {ContractStore} store */
export function mergedFor(harness, committed, store) {
  const record = committed ?? { schema: 2, harness, build: [], contract: [] };
  return mergeQualification(record, store.observations.map((entry) => entry.block));
}

/**
 * A desktop notice through notify-send, sent only when a session bus is available
 * (DBUS_SESSION_BUS_ADDRESS, or the user bus socket under XDG_RUNTIME_DIR). Returns whether it was sent.
 * @param {NodeJS.ProcessEnv} env @param {typeof spawnSync} [run]
 */
export function desktopNotifier(env, run = spawnSync) {
  const bus = env.DBUS_SESSION_BUS_ADDRESS ?? (env.XDG_RUNTIME_DIR && existsSync(join(env.XDG_RUNTIME_DIR, 'bus')) ? `unix:path=${join(env.XDG_RUNTIME_DIR, 'bus')}` : null);
  return (/** @type {Notice} */ notice) => {
    if (bus === null) return false;
    const result = run('notify-send', ['--app-name', 'relay', '--urgency', 'critical', `relay contract probe: ${notice.kind}`, notice.text],
      { env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? '/nonexistent', DBUS_SESSION_BUS_ADDRESS: bus, ...(env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR } : {}) },
        encoding: 'utf8', timeout: 10000 });
    return result.status === 0;
  };
}
