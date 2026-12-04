// @ts-check
// Output settings shared by the command groups.

/** @typedef {{mode: import('../commands.js').OutputMode, silent: boolean, out: (text: string) => Promise<void>,
 * err: (text: string) => Promise<void>, width: number, color: boolean}} CliOutput */

/** @typedef {Record<string, string> & {"--apply"?: true, "--decline"?: true}} Flags */

export {};
