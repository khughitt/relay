// The probe verdicts of one contract run and the readers of its block, shared by the contract suites.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as claude from '../../scripts/hook-qualification/probes/claude.mjs';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const CONTRACT = join(root, 'scripts/hook-qualification/contract.mjs');
export const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-contract-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
export const check = (name, status, detail = `${name} detail`) => ({ name, status, detail });
export const ok = [check('probe-record', 'passed'), check('relay-clean', 'passed'), check('cleanup', 'passed')];

/** One outer probe's findings: each named event exercised and contained unless its entry says otherwise. */
export function outerFindings(events, extra = {}) {
  return { behaviour: 'blocks: the guarded tool call did not run', reached: Object.keys(events), boundMs: 5000, unattributed: [], unrecorded: [],
    events: Object.fromEntries(Object.entries(events).map(([event, entry]) => [event, { exercised: true, longestMs: 1000, unmeasured: 0, survivors: 0, incidents: 0, ...entry }])), ...extra };
}

/** Probe verdicts of one print-mode run: some checks pass, some fail, one probe never finished. */
export function verdicts() {
  const kinds = Object.values(claude.KINDS).filter((kind) => !['needs-input', 'needs-approval'].includes(kind));
  return {
    delivery: { passed: false, findings: { SessionStartContext: { size: 10000, outcome: 'intact' }, UserPromptSubmitContext: { size: 10000, outcome: 'missing' }, PreToolUseContext: { size: 10000, outcome: 'intact' },
      observed: { seen: kinds.filter((kind) => kind !== 'turn-error'), missing: ['turn-error'] } },
    checks: [...ok, check('context SessionStart', 'passed'), check('context UserPromptSubmit', 'failed', 'no 10000-character context'), check('context PreToolUse', 'passed'), check('prompt blocked', 'passed'),
      check('tool allowed', 'passed'), check('tool denied', 'passed'), check('observers', 'failed', 'missing turn-error')] },
    'stop-retry': { passed: true, findings: {}, checks: [...ok, check('retry Stop', 'passed'), check('model requests', 'passed')] },
    'outer-timeout': { error: 'timed out waiting for turn done' },
    'outer-kill': { passed: true, findings: { outerFailure: outerFindings({ SessionStart: {}, UserPromptSubmit: {}, PreToolUse: {}, Stop: {}, StopFailure: {}, SessionEnd: {} }) },
      checks: [...ok, check('outer kill containment', 'passed'), check('outer kill delivered', 'passed')] },
  };
}

/** One cell of a contract block. */
export const cell = (block, event, role, name) => block.routes.find((route) => route.event === event && route.role === role)?.[name];
