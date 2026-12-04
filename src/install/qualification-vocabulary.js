// @ts-check
// Internal to relay: what the HookQualification record and the host contract store both check
// against. Not a package export; relay/qualification's namespace is the documented one.

/** The harnesses a qualification record, a contract store and a shared observations file are kept for. */
export const HARNESSES = Object.freeze(['claude-code', 'codex', 'agy']);
/** A UTC observation time: a date, or a date and time ending in Z. */
export const AT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;
