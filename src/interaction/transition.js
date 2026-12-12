// @ts-check
// Results and log rows for pure entry transitions. Each transition returns { entry, changed, error };
// new log rows carry seq: null, which the store stamps when it persists the entry.

/** @template {import("../types.js").Entry} E @param {E} entry @returns {import("../types.js").Result<E>} */
export const keep = (entry) => ({ entry, changed: false, error: null });
/** @template {import("../types.js").Entry} E @param {E} entry @param {string} code @param {Partial<import("../types.js").Refusal>} [extra] @returns {import("../types.js").Result<E>} */
export const refuse = (entry, code, extra = {}) => ({ entry, changed: false, error: { code, ...extra } });
/** @param {import("../types.js").Entry} entry @param {number} now @param {string} state @param {string} cause */
const row = (entry, now, state, cause) => [...entry.log, { seq: null, at: now, state, cause }];
/** @template {import("../types.js").Entry} E @param {E} entry @param {number} now @param {E["state"]} state @param {string} cause @param {Partial<E>} [patch] @returns {import("../types.js").Result<E>} */
export const move = (entry, now, state, cause, patch = {}) => ({ entry: { ...entry, ...patch, state, updatedAt: now, log: row(entry, now, state, cause) }, changed: true, error: null });
/** @template {import("../types.js").Entry} E @param {E} entry @param {number} now @param {string} cause @param {Partial<E>} patch @returns {import("../types.js").Result<E>} */
export const annotate = (entry, now, cause, patch) => ({ entry: { ...entry, ...patch, updatedAt: now, log: row(entry, now, entry.state, cause) }, changed: true, error: null });
