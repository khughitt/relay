// @ts-check
// Shared adapter behavior. Each harness supplies its native event and process rules.
import { createProcessOps } from '../bus/proc.js';
import { relayError } from '../protocol.js';
import { nearestSessionPid, nearestTerminalPid } from './ancestry.js';
import { readFields, standardHookPayload } from './hook-fields.js';

/** @typedef {import("../types.js").Adapter} Adapter */
/** @typedef {import("../types.js").ProcessRow} ProcessRow */
/** @typedef {import("./hook-fields.js").HookFields} HookFields */
/** @typedef {import("./hook-fields.js").HookPayload} HookPayload */
/** @typedef {Pick<import("../types.js").ProcessOps, "executableOf" | "argvOf">} ProcessReaders */
/** @typedef {import("../types.js").HookEvent["facts"]} HookFacts */
/** @typedef {import("../types.js").Fact<boolean>} StopFlag */

/**
 * @template {import("../types.js").Harness} Name
 * @param {Name} harness
 * @param {Omit<Adapter, "stateForEvent" | "resolveSessionPid" | "resolveTerminalPid" | "reduceState"> & {
 *   reduceState?: Adapter["reduceState"],
 *   roleOf?: (pid: number, argvOf: ProcessReaders["argvOf"]) => import("../types.js").HarnessBoundary["role"],
 *   isTerminal?: (row: ProcessRow, parent: ProcessRow|undefined, readers: ProcessReaders) => boolean,
 *   hookFields?: Readonly<Record<string, HookFields>>,
 *   hookPayload?: (nativeEvent: string, data: Record<string, any>, hasTool: boolean) => HookPayload,
 *   stopFlagOf?: (facts: HookFacts) => StopFlag|undefined,
 *   backgroundForHook?: (tasks: import("../types.js").Fact<any>|undefined) => import("../types.js").Background|null|undefined,
 * }} definition
 */
export function createAdapter(harness, {
  reduceState = (level) => level, roleOf = () => 'session', isTerminal,
  hookFields = {}, hookPayload, stopFlagOf = (facts) => facts.stopHookActive, backgroundForHook, ...adapter
}) {
  const { events, isHarness, workerIdOf } = adapter;
  const readPayload = hookPayload ?? ((nativeEvent, data, hasTool) => standardHookPayload(harness, nativeEvent, data, hasTool, workerIdOf));
  return Object.freeze({
    ...adapter, harness, reduceState, roleOf, stopFlagOf, ...(backgroundForHook ? { backgroundForHook } : {}),
    /** @param {string} event */
    stateForEvent(event) {
      if (!Object.hasOwn(events, event)) throw relayError('UNSUPPORTED_EVENT', 'unsupported harness event');
      return events[event].level;
    },
    /** @param {import("../types.js").AncestryOptions} [options] */
    resolveSessionPid({ startPid = process.pid, ancestors = (pid) => createProcessOps().ancestors(pid),
      executableOf = (pid) => createProcessOps().executableOf(pid), argvOf = (pid) => createProcessOps().argvOf(pid) } = {}) {
      const pid = nearestSessionPid(ancestors(startPid), (row) => isHarness(row, { executableOf }));
      return pid !== null && roleOf(pid, argvOf) === 'session' ? pid : null;
    },
    /** @param {import("../types.js").AncestryOptions} [options] */
    resolveTerminalPid({ startPid = process.pid, ancestors = (pid) => createProcessOps().ancestors(pid),
      executableOf = (pid) => createProcessOps().executableOf(pid), argvOf = (pid) => createProcessOps().argvOf(pid) } = {}) {
      const chain = ancestors(startPid);
      return nearestTerminalPid(chain, isTerminal
        ? (row, index) => isTerminal(row, chain[index + 1], { executableOf, argvOf })
        : (row) => isHarness(row, { executableOf }));
    },
    /** @param {string} nativeEvent */
    privateFieldsFor(nativeEvent) {
      const fields = hookFields[nativeEvent];
      const keys = Object.keys(fields?.private ?? {});
      return fields?.tool ? ['toolInput', 'command', ...keys] : keys;
    },
    /** @param {string} nativeEvent @param {Record<string, any>} data */
    projectHook(nativeEvent, data) {
      const fields = hookFields[nativeEvent];
      const { identity, nativeCwd, tool } = readPayload(nativeEvent, data, fields?.tool === true);
      return {
        identity, nativeCwd, tool: tool?.display ?? null, rawInput: tool?.rawInput,
        facts: readFields(fields?.facts, data),
        private: { ...tool?.private, ...readFields(fields?.private, data) },
      };
    },
  });
}
