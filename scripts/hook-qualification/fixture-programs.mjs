// @ts-check
// The synthetic programs that stand in for subscriber and native hook commands during route
// qualification. Every program does the same work (read stdin, note its parent's pid and command
// line) and differs from the others only in the reply encoding its side's protocol needs; the
// addressed guard's stand-in also checks its exact arguments and marks its note.
import { createHash } from 'node:crypto';

const WORK = 'cat >/dev/null\nIFS= read -r parent < /proc/$PPID/cmdline\necho "$PPID $parent" >> "$RELAY_PILOT_PPID_FILE"\n';
/** The first word of the addressed stand-in's note, which no other program's note starts with. */
export const ADDRESSED_MARKER = 'addressed-delivery';
const ADDRESSED_WORK = `case "$#:$1:$2:$3" in 2:addressed:stop:|3:addressed:stop:--include-notices) ;; *) echo 'relay fixture: expected addressed stop' >&2; exit 64 ;; esac
cat >/dev/null\nIFS= read -r parent < /proc/$PPID/cmdline\necho "${ADDRESSED_MARKER} $PPID $parent" >> "$RELAY_PILOT_PPID_FILE"\n`;
const ALLOW = `printf '{"decision":"allow"}'\n`;

/** @param {string} text */
export const digestOf = (text) => createHash('sha256').update(text).digest('hex');

/** @param {number} contextChars @returns {Record<string, {work: string, reply: string}>} */
export const fixturePrograms = (contextChars) => ({
  'relay-fixture-guard': { work: WORK, reply: ALLOW },
  'relay-fixture-notice': { work: WORK, reply: `printf '{"context":"${'n'.repeat(contextChars)}"}'\n` },
  'relay-fixture-observer': { work: WORK, reply: '' },
  'relay-fixture-native': { work: WORK, reply: '' },
  // The timeout condition: a grandchild in the subscriber's own group, its pid noted for the survivor check.
  'relay-fixture-hang': { work: 'cat >/dev/null\nsleep 30 &\necho $! >> "$RELAY_QUAL_GRANDCHILD_FILE"\n', reply: 'sleep 30\n' },
  // The addressed Stop guard, found as `relay` through the candidate's search path.
  relay: { work: ADDRESSED_WORK, reply: ALLOW },
});

/** The work digest every stand-in but the addressed guard's runs, which a declared candidate notice must have run. */
export const FIXTURE_WORK_SHA256 = digestOf(WORK);

/** The work digest of the addressed guard's stand-in, which a declared addition must have run. */
export const ADDRESSED_WORK_SHA256 = digestOf(ADDRESSED_WORK);

/** @param {{work: string, reply: string}} program */
export const programText = ({ work, reply }) => `#!/bin/sh\n${work}${reply}`;
