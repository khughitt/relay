// @ts-check
// The smallest shape checks interaction data needs, apart from the validators that use them, so a presenter that only
// checks a reply does not load those (tests/startup.test.js).

// Lowercase only: ids are compared exactly and name entry files, so two spellings of one UUID
// would be two entries that overwrite each other on a case-insensitive filesystem.
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** @param {unknown} v */
export const isUuid = (v) => typeof v === 'string' && UUID.test(v);

/** Whether a value is a plain object with exactly these space-separated fields.
 * @param {unknown} value @param {string} fields @returns {value is Record<string, any>} */
export function holdFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const expected = fields.split(' ');
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
