// @ts-check
// Quiet-host launch admission (docs/questions.md, "Quiet-host launches"). enter decides inside the
// inbox commit chain, the same chain that commits hold openings, so every enter and every open is
// ordered. Launcher probes run outside the chain; their results are applied only to unchanged entries.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../../protocol.js';
import { isUuid } from '../../interaction/message.js';
import { holdFields } from '../../interaction/hold.js';
import { LAUNCH_LIMITS, endLaunch, launchInput, makeLaunch, markLaunchLive } from '../../interaction/launch.js';
import { liveness } from './membership.js';

/** @typedef {import('../../types.js').LaunchEntry} Launch */
/** @typedef {{store:Pick<Awaited<ReturnType<typeof import('../../interaction/store.js').loadStore>>['store'],'get'|'activeHolds'|'openLaunches'>,
 * serial:<T>(fn:(now:number)=>T|Promise<T>)=>Promise<T>,
 * commit:(result:import('../../types.js').Result)=>Promise<{entry:import('../../types.js').Entry,error:import('../../types.js').Refusal|null}>,
 * processOps:Pick<import('../../types.js').ProcessOps,'probe'>,
 * touchHolds:(now:number)=>Promise<void>}} LaunchBoundary */

const timing = () => ({ deadline: performance.now() + 1000 });
/** @param {Launch} launch @param {import('../../types.js').LaunchInput} input */
const sameInputs = (launch, input) => isDeepStrictEqual(launch.launcher, input.launcher) && launch.label === input.label;
/** @param {Launch} launch */
const endOf = (launch) => /** @type {'left'|'launcher gone'} */ (launch.end);

/** @param {LaunchBoundary} boundary */
export function createLaunches({ store, serial, commit, processOps, touchHolds }) {
  /** @param {Launch} entry */
  const save = async (entry) => /** @type {Launch} */ ((await commit({ entry, changed: true, error: null })).entry);
  // Must run outside any serial step: it probes first, then applies in one step of its own.
  async function refresh() {
    const before = store.openLaunches();
    if (!before.length) return;
    const t = timing();
    const probed = before.map((launch) => ({ launch, live: liveness(launch.launcher, processOps, t) }));
    await serial(async (now) => {
      let changed = false;
      for (const { launch, live } of probed) {
        const current = store.get(launch.id);
        if (current?.kind !== 'launch' || current.state !== 'open' || current.seq !== launch.seq) continue;
        if (live === 'gone') await save(endLaunch(current, now, 'launcher gone'));
        else if (live !== current.live) await save(markLaunchLive(current, now, live));
        else continue;
        changed = true;
      }
      if (changed) await touchHolds(now);
    });
  }
  return {
    refresh,
    /** @param {unknown} value */
    async enter(value) {
      const input = launchInput(value);
      await refresh();
      if (liveness(input.launcher, processOps, timing()) !== 'alive') {
        throw relayError('BINDING_UNCONFIRMED', 'cannot confirm the launcher is alive');
      }
      return serial(async (now) => {
        const prior = store.get(input.id);
        if (prior) {
          if (prior.kind !== 'launch' || !sameInputs(prior, input)) throw relayError('ID_CONFLICT', 'launch ID already names different inputs');
          return prior.state === 'open'
            ? { outcome: /** @type {const} */ ('admitted'), id: prior.id }
            : { outcome: /** @type {const} */ ('ended'), id: prior.id, end: endOf(prior) };
        }
        // Launches are never exempt: any unexpired active hold withholds them (docs/questions.md, "Exemption").
        const holds = store.activeHolds().filter((hold) => hold.state === 'active' && hold.expiresAt > now)
          .sort((a, b) => a.expiresAt - b.expiresAt).map((hold) => ({ id: hold.id, expiresAt: hold.expiresAt }));
        if (holds.length) return { outcome: /** @type {const} */ ('held'), holds };
        if (store.openLaunches().length >= LAUNCH_LIMITS.open) throw relayError('CAPACITY', 'quiet-host cannot record another launch');
        await save(makeLaunch(input, now));
        return { outcome: /** @type {const} */ ('admitted'), id: input.id };
      });
    },
    /** @param {unknown} value */
    async leave(value) {
      if (!holdFields(value, 'id') || typeof value.id !== 'string' || !isUuid(value.id)) {
        throw relayError('INVALID_INPUT', 'leave needs a launch ID');
      }
      const id = value.id;
      return serial(async (now) => {
        const prior = store.get(id);
        if (prior?.kind !== 'launch') throw relayError('NOT_FOUND', 'no such quiet-host launch');
        const ended = prior.state === 'open' ? await save(endLaunch(prior, now, 'left')) : prior;
        // Replays touch too: they finish a re-save a failed write or restart interrupted.
        await touchHolds(now);
        return { id, state: /** @type {const} */ ('ended'), end: endOf(ended) };
      });
    },
  };
}
