// Representative inputs for the six other Claude routes, shaped like the frozen v0.5.0 manifests and the
// deployed settings they were frozen against: the relay hook per route, native turn-pause kept beside it
// on UserPromptSubmit, PreToolUse and SessionEnd, Notification's two routes under distinct matchers, and
// a separate AskUserQuestion ask hook on PreToolUse that the timed Bash case never selects.
const RELAY = '/opt/relay/v0.5.0/node_modules/relay/bin/relay.js';
export const relayHook = (route, outerMs = 600000) =>
  `'/usr/bin/node' '${RELAY}' hook --harness claude-code --outer-ms ${outerMs} --subscribers '/cfg/relay/subscribers.json' ${route}`;
const turnPause = (event) => ({ type: 'command', timeout: 5, command: `~/hq/tools/turn-pause --harness claude-code ${event}` });
const relay = (route, timeout = 600, outerMs = 600000) => ({ type: 'command', timeout, command: relayHook(route, outerMs) });

export const SIX_ROUTES = ['UserPromptSubmit', 'PreToolUse', 'Notification:idle_prompt', 'Notification:permission_prompt', 'StopFailure', 'SessionEnd'];

export function sixRouteSettings() {
  return { hooks: {
    SessionStart: [{ matcher: 'startup|resume', hooks: [relay('SessionStart')] }],
    UserPromptSubmit: [{ hooks: [relay('UserPromptSubmit')] }, { hooks: [turnPause('UserPromptSubmit')] }],
    PreToolUse: [
      { matcher: '*', hooks: [relay('PreToolUse')] },
      { matcher: '*', hooks: [turnPause('PreToolUse')] },
      { matcher: 'AskUserQuestion', hooks: [{ type: 'command', timeout: 86400,
        command: "'/usr/bin/node' '/opt/relay/v0.7.0/node_modules/relay/bin/relay.js' ask --harness claude-code --handback PreToolUse" }] },
    ],
    Notification: [
      { matcher: 'idle_prompt', hooks: [relay('Notification:idle_prompt')] },
      { matcher: 'permission_prompt', hooks: [relay('Notification:permission_prompt')] },
    ],
    Stop: [{ hooks: [relay('Stop')] }, { hooks: [turnPause('Stop')] }],
    StopFailure: [{ hooks: [relay('StopFailure')] }],
    SessionEnd: [{ hooks: [relay('SessionEnd', 60, 60000)] }, { hooks: [turnPause('SessionEnd')] }],
  } };
}

const PAYLOADS = {
  UserPromptSubmit: [{ session_id: 'qualification-UserPromptSubmit', hook_event_name: 'UserPromptSubmit', prompt: 'fix the failing test' }, ['prompt']],
  PreToolUse: [{ session_id: 'qualification-PreToolUse', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1',
    tool_input: { command: 'just test-one test/child.test.js', description: 'run one test' } }, ['tool_input', 'command']],
  'Notification:idle_prompt': [{ session_id: 'qualification-Notification-idle_prompt', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'waiting' }, ['message']],
  'Notification:permission_prompt': [{ session_id: 'qualification-Notification-permission_prompt', hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'approve?' }, ['message']],
  StopFailure: [{ session_id: 'qualification-StopFailure', hook_event_name: 'StopFailure', error: 'rate_limit' }, ['error']],
  SessionEnd: [{ session_id: 'qualification-SessionEnd', hook_event_name: 'SessionEnd', reason: 'exit' }, []],
};

/** The frozen six-route manifest set's shape (schema 1, one route per manifest). @param {string} host */
export function sixRouteManifestSet(host = 'host-a') {
  const retains = ['UserPromptSubmit', 'PreToolUse', 'SessionEnd'];
  return { schema: 1, host, manifests: SIX_ROUTES.map((event) => {
    const [payload, padField] = PAYLOADS[event];
    const slug = event.toLowerCase().replace(':', '-');
    return {
      schema: 1, harness: 'claude-code', version: '2.1.335', mode: 'interactive', event, baselineKind: 'deployed-relay-plus-native',
      schedule: { kind: 'parallel', evidence: 'https://code.claude.com/docs/en/hooks#hook-handler-fields' }, fixture: 'fixture',
      branches: [
        { name: 'deployed-relay', role: 'deployed-relay', argv: ['/bin/sh', '-c', '"$@"', 'relay', '@NODE@', '@DEPLOYED@', 'hook', '--harness', 'claude-code',
          '--outer-ms', event === 'SessionEnd' ? '60000' : '600000', '--subscribers', `@CONFIG@/deployed-${slug}.json`, event] },
        ...(retains.includes(event) ? [{ name: 'turn-pause', role: 'native', migrates: false, fixture: 'relay-fixture-native',
          argv: ['/bin/sh', '-c', "RELAY_PILOT_PPID_FILE=/dev/null '@FIXTURE@/bin/relay-fixture-native'"] }] : []),
      ],
      replacementMap: [{ invocation: event === 'SessionEnd' ? 'familiar-teardown' : 'familiar', baseline: `deployed-relay:${event === 'SessionEnd' ? 'familiar-teardown' : 'familiar'}`,
        candidate: `candidate:${event === 'SessionEnd' ? 'familiar-teardown' : 'familiar'}` }],
      candidate: { config: `candidate-${slug}.json`, configSha256: '0'.repeat(64), sourceConfigSha256: '1'.repeat(64) },
      padField, noSubscriber: { deployed: 'empty.json', candidate: 'empty.json' }, payload, host,
      ...(event === 'PreToolUse' ? { unselectedEntries: [{ matcher: 'AskUserQuestion', reason: 'the timed payload calls Bash; this matcher selects AskUserQuestion only' }] } : {}),
    };
  }) };
}

/** Native payloads a live probe would record for each shown case, keyed by case. @param {string} cwd */
export function livePayloads(cwd) {
  const common = { session_id: 'live-session', transcript_path: '/home/u/.claude/projects/p/live-session.jsonl', cwd };
  return {
    prompt: { ...common, hook_event_name: 'UserPromptSubmit', permission_mode: 'default', prompt: 'selection routes: run the command' },
    bash: { ...common, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'toolu_live_1',
      tool_input: { command: 'touch selection-probe-routes.txt', description: 'selection probe' } },
    ask: { ...common, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_live_2',
      tool_input: { questions: [{ question: 'Which selection option?', header: 'Selection', options: [{ label: 'First', description: 'the first option' }], multiSelect: false }] } },
    permission: { ...common, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' },
    idle: { ...common, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' },
    failure: { ...common, hook_event_name: 'StopFailure', error: 'invalid_request' },
    end: { ...common, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' },
  };
}
