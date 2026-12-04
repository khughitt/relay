// @ts-check
export const HARNESSES = Object.freeze(/** @type {const} */ (['claude-code', 'codex', 'opencode', 'agy', 'pi']));

/** @param {unknown} value @returns {value is (typeof HARNESSES)[number]} */
export const isHarnessName = (value) => HARNESSES.some((harness) => harness === value);
