import test from 'node:test';
import assert from 'node:assert/strict';
import { AGY_BINDINGS, bindingsOf, commandWords, parseRelayHookCommand, routeOf } from '../../../scripts/hook-qualification/hook-settings.mjs';
import { agyGroup, agyHooksFile, bridgeLine, relayLines } from '../../../scripts/hook-qualification/agy-hooks.mjs';
import { planHooks } from '../../../src/install/hooks.js';

const node = '/opt/node/bin/node', relayBin = '/opt/relay/bin/relay.js', subscribersPath = '/c/relay/subscribers.json';
const base = { planHooks, node, relayBin, subscribersPath };
const planned = (event) => JSON.parse(planHooks({ text: '{}', harness: 'agy', relayBin, nodeBin: node, subscribersPath, bindings: AGY_BINDINGS }))
  .hooks[event][0].hooks[0];

// hq's rendered agy file with the host paths replaced.
const relayCommand = (event) => `'${node}' '${relayBin}' hook --harness agy --outer-ms 60000 --subscribers '${subscribersPath}' ${event}`;
const hqFile = JSON.stringify({ hq: { enabled: true,
  SessionStart: [
    { type: 'command', command: "~/.local/bin/agy-hook SessionStart --runtime /r/v0.6.0/node_modules/relay --delegate 'lore hook profile-notice' --delegate 'mindful notice session-start'" },
    { type: 'command', command: relayCommand('SessionStart'), timeout: 60 }],
  PreToolUse: [
    { matcher: 'run_command', hooks: [{ type: 'command', command: '~/.local/bin/agy-hook PreToolUse' }] },
    { matcher: '*', hooks: [{ type: 'command', command: relayCommand('PreToolUse'), timeout: 60 }] }],
  Stop: [
    { type: 'command', command: "~/.local/bin/agy-hook Stop --runtime /r/v0.5.0/node_modules/relay --guard 'tasks hook claim-guard'" },
    { type: 'command', command: '~/.local/bin/harness-state-refresh' },
    { type: 'command', command: relayCommand('Stop'), timeout: 60 }] } });

test('the relay command is the one planHooks writes for the binding, moved into the agy shape', () => {
  // Break caught: a hand-built command string drifts from the live hook relay installs.
  const { 'relay-probe': group } = JSON.parse(agyHooksFile(base));
  assert.equal(group.enabled, true);
  for (const event of ['SessionStart', 'Stop']) {
    assert.deepEqual(group[event], [{ type: 'command', command: planned(event).command, timeout: 60 }]);
  }
  assert.deepEqual(Object.keys(group), ['enabled', 'SessionStart', 'Stop']);
});

test('timeoutSeconds and natives follow the relay entries', () => {
  const natives = { Stop: [{ command: '/bin/guard', timeout: 3 }, { command: '/bin/other' }] };
  const { 'relay-probe': group } = JSON.parse(agyHooksFile({ ...base, timeoutSeconds: 5, natives }));
  assert.deepEqual(group.Stop.map((entry) => [entry.command, entry.timeout]), [[planned('Stop').command, 5], ['/bin/guard', 3], ['/bin/other', undefined]]);
  assert.throws(() => agyHooksFile({ ...base, natives: { Stop: [{ matcher: '*', command: '/bin/x' }] } }), /matcher/);
});

test('with capture, the words after -- are exactly the planHooks command', () => {
  const text = agyHooksFile({ ...base, capture: { program: '/opt/capture.mjs', logDir: '/logs/run 1' } });
  const { 'relay-probe': group } = JSON.parse(text);
  for (const event of ['SessionStart', 'Stop']) {
    const { command } = group[event][0];
    assert.equal(command.slice(command.indexOf(' -- ') + 4), planned(event).command);
    const words = commandWords(command);
    assert.deepEqual(words.slice(0, 3), ['/opt/capture.mjs', '/logs/run 1', event]);
    assert.deepEqual(words.slice(4), commandWords(planned(event).command));
    assert.equal(parseRelayHookCommand(words.slice(4), { strict: true }).event, event);
  }
});

test('a zero-group, two-group, non-object-group or disabled file is refused', () => {
  // Break caught: a comparison over no group, or over the wrong one, passes vacuously.
  assert.throws(() => agyGroup('{}'), /exactly one group, found 0/);
  assert.throws(() => agyGroup(JSON.stringify({ a: { enabled: true }, b: { enabled: true } })), /exactly one group, found 2/);
  assert.throws(() => agyGroup(JSON.stringify({ a: [] })), /not an object/);
  assert.throws(() => agyGroup(JSON.stringify({ a: 1 })), /not an object/);
  assert.throws(() => agyGroup(JSON.stringify({ a: { enabled: 'yes' } })), /not enabled/);
  assert.throws(() => agyGroup(JSON.stringify({ a: { SessionStart: [] } })), /not enabled/);
  assert.throws(() => agyGroup('[]'), /object of groups/);
});

test("hq's file shape parses into relay lines and bridge lines", () => {
  const { name, table } = agyGroup(hqFile);
  assert.equal(name, 'hq');
  assert.equal('enabled' in table, false);
  assert.deepEqual(relayLines(table, 'SessionStart'), [{ program: node, harness: 'agy', event: 'SessionStart', command: relayCommand('SessionStart') }]);
  assert.deepEqual(relayLines(table, 'Stop').map((line) => line.event), ['Stop']);
  assert.deepEqual(relayLines(table, 'PreToolUse').map((line) => line.event), ['PreToolUse']);
  const start = bridgeLine(table, 'SessionStart');
  assert.deepEqual({ ...start, command: undefined }, { program: '~/.local/bin/agy-hook', event: 'SessionStart', command: undefined,
    delegates: ['lore hook profile-notice', 'mindful notice session-start'], guard: null, runtime: '/r/v0.6.0/node_modules/relay',
    interpreter: null, searchPath: null });
  const stop = bridgeLine(table, 'Stop');
  assert.deepEqual([stop.delegates, stop.guard, stop.runtime], [[], 'tasks hook claim-guard', '/r/v0.5.0/node_modules/relay']);
  assert.deepEqual(bridgeLine(table, 'PreToolUse').delegates, []);
  assert.equal(bridgeLine({ Stop: [{ command: '/bin/x' }] }, 'Stop'), null);
  assert.throws(() => bridgeLine({ Stop: [{ command: 'agy-hook Stop' }, { command: 'agy-hook Stop' }] }, 'Stop'), /2 bridge lines/);
});

test('the bridge line hq starts by interpreter path, with its search path, is read whole', () => {
  // Break caught: the interpreter hides the bridge, or the list is dropped, so the freezer measures an unread line.
  const list = '/home/u/.local/bin:/home/u/bin:/usr/bin:/bin';
  const table = {
    SessionStart: [{ command: `/usr/bin/python3 ~/.local/bin/agy-hook SessionStart --runtime /r/relay --search-path ${list} --delegate 'lore hook profile-notice' --delegate 'mindful notice session-start'` }],
    Stop: [{ command: '/x/harness-state-refresh' }, { command: `/usr/bin/python3 ~/.local/bin/agy-hook Stop --runtime /r/relay --search-path ${list} --guard 'tasks hook claim-guard'` }],
  };
  const read = { program: '~/.local/bin/agy-hook', runtime: '/r/relay', interpreter: '/usr/bin/python3', searchPath: list.split(':') };
  assert.deepEqual(bridgeLine(table, 'SessionStart'), { ...read, event: 'SessionStart', command: table.SessionStart[0].command,
    delegates: ['lore hook profile-notice', 'mindful notice session-start'], guard: null });
  assert.deepEqual(bridgeLine(table, 'Stop'), { ...read, event: 'Stop', command: table.Stop[1].command, delegates: [], guard: 'tasks hook claim-guard' });
});

test('a bridge line in neither of its two forms is refused', () => {
  const stop = (command) => () => bridgeLine({ Stop: [{ command }] }, 'Stop');
  // The inherited PATH would choose this interpreter, which the search path exists to prevent.
  assert.throws(stop('python3 /x/agy-hook Stop --search-path /usr/bin'), /unknown bridge interpreter python3/);
  assert.throws(stop('/opt/python3 /x/agy-hook Stop --search-path /usr/bin'), /bridge interpreter \/opt\/python3/);
  assert.throws(stop('/usr/bin/python3 /x/agy-hook Stop'), /interpreter and --search-path come together/);
  assert.throws(stop('/x/agy-hook Stop --search-path /usr/bin'), /interpreter and --search-path come together/);
  assert.throws(stop('/usr/bin/python3 /x/agy-hook Stop --search-path bin:/usr/bin'), /absolute directories/);
  assert.throws(stop('/usr/bin/python3 /x/agy-hook Stop --search-path /usr/bin:'), /absolute directories/);
  assert.throws(stop('/x/agy-hook Stop --other x'), /unknown bridge flag/);
  assert.equal(bridgeLine({ Stop: [{ command: '/usr/bin/python3 /x/other Stop' }] }, 'Stop'), null);
});

test('a generated file reads back through the same parsers, captured or not', () => {
  for (const capture of [null, { program: '/c/capture.mjs', logDir: '/logs' }]) {
    const { table } = agyGroup(agyHooksFile({ ...base, capture }));
    assert.deepEqual(relayLines(table, 'Stop').map((line) => [line.program, line.event]), [[node, 'Stop']]);
  }
});

test('routeOf gives agy route keys, keeps its argument order, and leaves the other harnesses unchanged', () => {
  assert.deepEqual(routeOf('Stop', 'agy'), { route: 'Stop', event: 'Stop', matcher: null, field: null });
  assert.deepEqual(routeOf('SessionStart', 'agy'), { route: 'SessionStart', event: 'SessionStart', matcher: null, field: null });
  assert.throws(() => routeOf('agy', 'Stop'), /unsupported/);
  assert.throws(() => routeOf('SessionStart:startup', 'agy'), /no known matcher field/);
  assert.deepEqual(routeOf('SessionStart:startup'), { route: 'SessionStart:startup', event: 'SessionStart', matcher: 'startup', field: 'source' });
  assert.deepEqual(routeOf('SessionStart:startup', 'codex'), { route: 'SessionStart:startup', event: 'SessionStart', matcher: 'startup', field: 'source' });
  assert.throws(() => routeOf('Stop', 'gemini'), /unsupported hook settings harness/);
});

test("bindingsOf serves agy's own list and defers to the candidate for the rest", () => {
  const candidate = { selectBindings: (harness) => { if (harness === 'agy') throw new Error('unsupported'); return [{ event: harness }]; } };
  assert.equal(bindingsOf('agy', candidate), AGY_BINDINGS);
  assert.deepEqual(AGY_BINDINGS.map(({ event, matcher, outerMs }) => [event, matcher, outerMs]), [['SessionStart', undefined, 60000], ['Stop', undefined, 60000]]);
  assert.deepEqual(bindingsOf('codex', candidate), [{ event: 'codex' }]);
});

test('a native-only file holds the natives under the one group and no relay entry', () => {
  // Break caught: a relay: false probe (schedule) dispatching through relay after all.
  const natives = { SessionStart: [{ command: '/bin/a' }], Stop: [{ command: '/bin/b', timeout: 5 }] };
  const { name, table } = agyGroup(agyHooksFile({ ...base, relay: false, natives }));
  assert.equal(name, 'relay-probe');
  assert.deepEqual(table, { SessionStart: [{ type: 'command', command: '/bin/a' }], Stop: [{ type: 'command', command: '/bin/b', timeout: 5 }] });
  assert.deepEqual(relayLines(table, 'Stop'), []);
  assert.throws(() => agyHooksFile({ ...base, relay: false, capture: { program: '/p', logDir: '/l' } }), /capture/);
});
