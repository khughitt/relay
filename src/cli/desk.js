// @ts-check
import { relayError } from '../protocol.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readCliInput, unwrapReply, withSocket } from './session.js';
import { paths } from '../bus/paths.js';
import { presentRows } from './pretty.js';
import { servePaths } from '../serve/socket-path.js';
import { validateMessage } from '../interaction/message.js';
import { replyMessage } from '../interaction/reply.js';

/** @param {string} message */
const usage = (message) => relayError('USAGE', message);
/** @param {import("../types.js").QuestionEntry} entry @param {string[]} tokens @returns {Record<string, import("../types.js").Value>} */
export function parseValues(entry, tokens) {
  const items = entry.question.body.items, values = /** @type {Record<string, import("../types.js").Value>} */ ({});
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq < 1) throw usage(`expected <item>=<value>, got ${JSON.stringify(token)}`);
    const id = token.slice(0, eq), raw = token.slice(eq + 1), item = items.find((i) => i.id === id);
    if (!item) throw usage(`no item ${JSON.stringify(id)} in this question`);
    if (Object.hasOwn(values, id)) throw usage(`item ${id} given twice`);
    if (item.type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') throw usage(`${id} takes true or false`);
      values[id] = { type: 'boolean', value: raw === 'true' };
    } else if (item.type === 'text') {
      if (!raw.startsWith('text:')) throw usage(`${id} takes text:<text>`);
      values[id] = { type: 'text', text: raw.slice(5) };
    } else if (raw.startsWith('other:')) {
      if (!item.allowOther) throw usage(`${id} allows no other`);
      values[id] = { type: 'other', text: raw.slice(6) };
    } else {
      if (raw.startsWith('text:')) throw usage(`${id} takes option ids`);
      values[id] = { type: 'choice', optionIds: raw.split(',') };
    }
  }
  const missing = items.filter((i) => !Object.hasOwn(values, i.id)).map((i) => i.id);
  if (missing.length) throw usage(`missing a value for ${missing.join(', ')}`);
  return values;
}

/** @type {Record<string, string>} */
const answerLabels = { answered: 'answer saved', handed: 'handed to the agent', consumed: 'the agent received it', unconfirmed: 'handed, receipt not confirmed' };
/** @param {import("../types.js").Entry} entry */
function humanState(entry) {
  if (entry.state !== 'undeliverable') return answerLabels[entry.state] ?? entry.state;
  const cause = entry.log.at(-1)?.cause;
  if (!entry.answer || typeof cause !== 'string') throw relayError('INVALID_ENTRY', 'undeliverable entry is missing its saved answer or recorded cause');
  return `saved answer ${JSON.stringify(entry.answer)}; reason: ${cause}`;
}
/** @param {import("../types.js").QuestionEntry} entry @param {string} kind @param {unknown} body @param {() => number} clock @param {() => string} newId */
const reply = (entry, kind, body, clock, newId) => ({ schema: 1, id: newId(), kind, correlationId: entry.id, from: { kind: 'user' }, to: entry.question.from,
  createdAt: clock(), context: entry.question.context, body });

/** @param {{action: string, args?: string[], decline?: boolean, since?: number, file?: string, surface?: 'cli'|'terminal', reason?: 'user'|'asker', socketPath: string, clock?: () => number, newId?: () => string}} options */
export async function runInbox({ action, args = [], decline = false, since, file, surface = 'cli', reason = 'user', socketPath, clock = Date.now, newId = randomUUID }) {
  /** @type {import('../types.js').QuestionMessage|undefined} */
  let question;
  if (action === 'ask') {
    if (!file || args.length) throw usage('inbox ask requires only --file PATH');
    const text = await readCliInput(file, 'question');
    let raw;
    try { raw = JSON.parse(text); } catch { throw relayError('INVALID_MESSAGE', 'question file is not valid JSON'); }
    const message = validateMessage(raw);
    if (message.kind !== 'question' || !isDeepStrictEqual(message, raw)) throw relayError('INVALID_MESSAGE', 'question file must contain a question with only recognized fields');
    if (message.body.native !== null) throw relayError('UNSUPPORTED_ROUTE', 'inbox ask accepts only detached questions');
    question = message;
  }
  return withSocket(socketPath, async (conn) => {
    if (question) {
      const r = unwrapReply(await conn.request('ask', { message: question, waiter: null, handback: false }));
      if (r.passthrough) throw relayError('UNEXPECTED_STATE', 'detached question was passed through');
      return { json: { entry: r.entry }, text: `${r.entry.id} ${humanState(r.entry)}\n` };
    }
    if (action === 'list') {
      if (args.length) throw usage('inbox list takes no arguments');
      const r = unwrapReply(await conn.request('list', since === undefined ? {} : { since }));
      const records = r.entries.map((/** @type {import("../types.js").PublicEntry} */ entry) => {
        const status = humanState(entry) + (entry.kind === 'question' && entry.presentation === 'desktop' ? ' (desktop)' : '');
        const actor = entry.kind === 'notice' ? 'notice' : entry.question.from.agentId ?? 'user';
        const title = entry.kind === 'notice' ? entry.notice.body.title : entry.question.body.items[0].prompt;
        return [
          { label: 'entry', text: entry.id },
          { label: 'state', text: status },
          { label: 'from', text: actor, harness: actor.split(':', 1)[0] },
          { label: 'subject', text: title.replace(/\s+/g, ' ') },
        ];
      });
      return { json: { seq: r.seq, entries: r.entries }, rows: records };
    }
    const [id, ...rest] = args;
    if (!id) throw usage(`inbox ${action} needs an id`);
    if (action === 'take') {
      if (rest.length) throw usage('inbox take takes only an id');
      const r = unwrapReply(await conn.request('take', { id }));
      return { json: { entry: r.entry }, text: `${r.entry.id} ${humanState(r.entry)}\n` };
    }
    const entry = unwrapReply(await conn.request('get', { id })).entry;
    if (action === 'show') {
      if (rest.length) throw usage('inbox show takes only an id');
      return { json: { entry }, text: `${entry.id} ${humanState(entry)}\n${JSON.stringify(entry, null, 2)}\n` };
    }
    if (entry.kind !== 'question') throw usage(`${id} is not a question`);
    let r;
    if (action === 'answer') {
      if (decline && rest.length) throw usage('--decline takes no values');
      const values = decline ? {} : parseValues(entry, rest);
      r = unwrapReply(await conn.request('answer', { message: replyMessage(entry, 'answer', surface, { answerId: newId(), outcome: decline ? 'declined' : 'answered',
        artifactRevision: entry.question.body.artifact?.revision ?? null, values }, { id: newId(), now: clock() }) }));
    } else if (action === 'defer') {
      if (rest.length) throw usage('inbox defer takes only an id');
      r = unwrapReply(await conn.request('defer', { message: replyMessage(entry, 'defer', 'cli', {}, { id: newId(), now: clock() }) }));
    } else if (action === 'withdraw') {
      if (rest.length) throw usage('inbox withdraw takes only an id');
      const message = reply(entry, 'withdrawal', { reason }, clock, newId);
      if (reason === 'asker') { message.from = entry.question.from; message.to = { kind: 'user' }; }
      r = unwrapReply(await conn.request('withdraw', { message }));
    } else throw usage(`unknown inbox action ${JSON.stringify(action)}`);
    return { json: { entry: r.entry }, text: `${r.entry.id} ${humanState(r.entry)}\n` };
  });
}

/** @param {{mode?: string, socketPath: string}} options */
export function runPresence({ mode, socketPath }) {
  return withSocket(socketPath, async (conn) => {
    const r = unwrapReply(mode ? await conn.request('presence.set', { mode }) : await conn.request('presence.get'));
    return { json: { presence: r.presence }, text: `${r.presence.mode}\n` };
  });
}

/** @param {string} action @param {string[]} args @param {import('./output.js').Flags} f
 * @param {import("./output.js").CliOutput} output @param {NodeJS.ProcessEnv} env */
export async function cliInbox(action, args, f, { mode, out, width, color }, env) {
  if (action === 'list') { if (args.length) throw usage('inbox list takes no arguments'); }
  else if (action === 'ask') { if (!f['--file'] || args.length) throw usage('inbox ask requires only --file PATH'); }
  else {
    if (!args[0]) throw usage(`inbox ${action} needs an id`);
    if (action !== 'answer' && args.length !== 1) throw usage(`inbox ${action} takes only an id`);
    if (f['--decline'] && args.length !== 1) throw usage('--decline takes no values');
  }
  let since;
  if (f['--since'] !== undefined) {
    if (!/^[0-9]+$/.test(f['--since']) || !Number.isSafeInteger(Number(f['--since']))) throw usage('--since must be a nonnegative safe integer');
    since = Number(f['--since']);
  }
  const r = await runInbox({ action, args, decline: f['--decline'] === true, since, file: f['--file'],
    surface: /** @type {'cli'|'terminal'|undefined} */ (f['--surface']), reason: /** @type {'user'|'asker'|undefined} */ (f['--reason']),
    socketPath: servePaths(paths(env).stateDir).socketPath });
  if (mode === 'json') await out(`${JSON.stringify(r.json)}\n`);
  else if (r.rows) {
    await out(presentRows(r.rows, { width, color }));
  } else await out(r.text);
  return 0;
}

/** @param {string[]} rest
 * @param {import("./output.js").CliOutput} output @param {NodeJS.ProcessEnv} env */
export async function cliPresence(rest, { mode, out }, env) {
  if (rest.length > 1 || (rest.length && !['here', 'away'].includes(rest[0]))) throw usage('presence takes only here or away');
  const r = await runPresence({ mode: rest[0], socketPath: servePaths(paths(env).stateDir).socketPath });
  await out(mode === 'json' ? `${JSON.stringify(r.json)}\n` : r.text);
  return 0;
}
