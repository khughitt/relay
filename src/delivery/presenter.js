// @ts-check
// Which notice route a hook event offers an optional addressed presenter (records
// relay/docs/specs/addressed-session-notices.md, "Delivery and evidence").
import { NOTICE_ROUTES } from './routes.js';

/** Whether a subagent made this call: a Codex worker names its root, a Claude Code subagent carries its own ID beside
 * the root's identity. @param {import('../types.js').HookEvent} event @param {import('../types.js').HookIdentity} identity */
const fromSubagent = (event, identity) => identity.root !== undefined || (event.facts.childId ?? { status: 'missing' }).status !== 'missing';

/** The notice route row an event offers a presenter, or null when the event is not eligible: a valid root identity on
 * a routed harness and native event, and at Stop only the initial, non-retry turn end. A subagent's tool call is never
 * eligible, since its context reaches the subagent and would spend the root's slot.
 * @param {import('../types.js').HookEvent} event */
export function presenterRoute(event) {
  if (event.identity.status !== 'valid' || fromSubagent(event, event.identity.value)) return null;
  const route = NOTICE_ROUTES.find((row) => row.harness === event.harness && row.nativeEvent === event.nativeEvent) ?? null;
  if (route?.boundary === 'turn-end') {
    const retry = event.facts.stopHookActive;
    if (event.kind !== 'turn-end' || retry?.status !== 'valid' || retry.value !== false) return null;
  }
  return route;
}
