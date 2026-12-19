// @ts-check
export const IDENTITY_HARNESSES = Object.freeze(/** @type {const} */ (['claude-code', 'codex', 'opencode', 'agy', 'pi']));

export const HARNESSES = Object.freeze(IDENTITY_HARNESSES.filter(name => name !== 'opencode'));

/** @param {unknown} value @returns {value is (typeof IDENTITY_HARNESSES)[number]} */
export const isIdentityHarness = (value) => IDENTITY_HARNESSES.some(name => name === value);

/** @param {unknown} value @returns {value is (typeof HARNESSES)[number]} */
export const isHarnessName = (value) => HARNESSES.some((harness) => harness === value);
