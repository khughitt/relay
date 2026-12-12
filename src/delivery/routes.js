// @ts-check
// The single route table for addressed notices (records relay/docs/specs/addressed-session-notices.md, "Status"):
// each row binds a harness and session mode to the native event, boundary, guard argv and reply encoder that present
// a notice there. Subscriber validation, dispatch gating, slot route names and status disposition read it.
// No row reports readiness here: "waiting for boundary" needs installation identity matched against a qualification
// record, which relay-6ec765 owns (R6).

/** @typedef {'mid-turn'|'turn-end'} NoticeBoundary */
/** @typedef {{harness: string, mode: 'interactive', nativeEvent: string, boundary: NoticeBoundary, role: 'guard',
 *  argv: readonly string[], encoder: 'stop-reason'|'context'}} NoticeRoute */

/** @param {NoticeRoute} row @returns {Readonly<NoticeRoute>} */
const row = (row) => Object.freeze({ ...row, argv: Object.freeze([...row.argv]) });

/** The Stop row may also carry --include-broadcasts; the subscriber allowlist admits either order. */
export const NOTICE_ROUTES = Object.freeze([
  row({ harness: 'claude-code', mode: 'interactive', nativeEvent: 'Stop', boundary: 'turn-end', role: 'guard',
    argv: ['relay', 'addressed', 'stop', '--include-notices'], encoder: 'stop-reason' }),
  row({ harness: 'claude-code', mode: 'interactive', nativeEvent: 'PreToolUse', boundary: 'mid-turn', role: 'guard',
    argv: ['relay', 'addressed', 'context'], encoder: 'context' }),
  row({ harness: 'codex', mode: 'interactive', nativeEvent: 'PreToolUse', boundary: 'mid-turn', role: 'guard',
    argv: ['relay', 'addressed', 'context'], encoder: 'context' }),
]);

const BOUNDARIES = /** @type {const} */ (['mid-turn', 'turn-end']);

/** @param {string} harness @param {NoticeBoundary} boundary @returns {Readonly<NoticeRoute>|null} */
export function noticeRoute(harness, boundary) {
  return NOTICE_ROUTES.find((r) => r.harness === harness && r.boundary === boundary) ?? null;
}

/** The slot route name a reservation records. @param {Readonly<NoticeRoute>} route */
export const routeName = (route) => `${route.harness}:${route.nativeEvent}`;

/** Per-boundary route evidence for a recipient harness. A row is at most `route unconfirmed`; a missing row is
 * `unsupported`. Codex also names its uncovered blocked waits and turn end (R3).
 * @param {string} harness */
export function routeDisposition(harness) {
  const boundaries = /** @type {Record<NoticeBoundary, string>} */ (Object.fromEntries(BOUNDARIES.map((boundary) =>
    [boundary, noticeRoute(harness, boundary) ? 'route unconfirmed' : 'unsupported'])));
  const covered = BOUNDARIES.some((boundary) => boundaries[boundary] !== 'unsupported');
  const gaps = harness === 'codex' ? ['blocked wait unsupported', 'turn-end unsupported'] : [];
  return { disposition: covered ? ['route unconfirmed', ...gaps].join('; ') : 'unsupported', boundaries };
}
