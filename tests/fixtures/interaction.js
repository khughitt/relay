import { randomUUID } from 'node:crypto';

export const uuid = () => randomUUID();
export const HANDLE = Object.freeze({ platform: 'linux', host: 'h', bootId: null, pid: 4242, start: '100' });
export const OTHER_HANDLE = Object.freeze({ ...HANDLE, pid: 4343 });
export const NOW = 1_800_000_000_000;

export function questionMessage(patch = {}) {
  const id = patch.id ?? uuid();
  const base = { schema: 1, id, kind: 'question', correlationId: id,
    from: { kind: 'agent', agentId: 'claude-code:s1' }, to: { kind: 'user' }, createdAt: NOW,
    context: { project: null, taskId: null, cwd: '/w' },
    body: { class: 'clarification', expiresAt: NOW + 3_600_000, native: { harness: 'claude-code', sessionId: 's1', callId: 'toolu_1' },
      artifact: null, supersedes: null,
      items: [{ id: 'q1', header: 'Shape', prompt: 'Which shape?', type: 'single',
        options: [{ id: 'o1', label: 'Circle', description: null }, { id: 'o2', label: 'Square', description: 'Four sides' }],
        recommended: null, allowOther: true, maxLength: null }] } };
  return { ...base, ...patch, body: { ...base.body, ...(patch.body ?? {}) } };
}

const reply = (question, kind, body) => ({ schema: 1, id: uuid(), kind, correlationId: question.id, from: { kind: 'user' },
  to: question.from, createdAt: NOW + 1000, context: question.context, body });

export function answerMessage(question, patch = {}) {
  return reply(question, 'answer', { answerId: uuid(), surface: 'phone', outcome: 'answered', artifactRevision: null,
    values: { q1: { type: 'choice', optionIds: ['o2'] } }, ...patch });
}

export const deferMessage = (question, surface = 'phone') => reply(question, 'defer', { surface });
export const withdrawalMessage = (question, reason = 'user') => reply(question, 'withdrawal', { reason });

export function noticeMessage(patch = {}) {
  const id = uuid();
  return { schema: 1, id, kind: 'notice', correlationId: id, from: { kind: 'agent', agentId: 'claude-code:s1' }, to: { kind: 'user' },
    createdAt: NOW, context: { project: null, taskId: null, cwd: null },
    body: { expiresAt: NOW + 60_000, title: 'Build done', text: 'All green.', level: 'info' }, ...patch };
}

export function addressedQuestion(patch = {}) {
  const sender = { agentId: 'claude-code:s1', process: HANDLE };
  const recipient = { agentId: 'claude-code:s2', process: OTHER_HANDLE };
  const q = questionMessage({
    to: { kind: 'agent', agentId: recipient.agentId },
    ...patch,
    body: { native: null, class: 'artifact-review', artifact: { ref: 'a', revision: 'r1' }, ...patch.body },
  });
  return { q, sender, recipient };
}

export function addressedNotice(patch = {}) {
  const sender = { agentId: 'claude-code:s1', process: HANDLE };
  const recipient = { agentId: 'codex:s2', process: OTHER_HANDLE };
  const { body = {}, ...envelope } = patch;
  const n = noticeMessage({ to: { kind: 'agent', agentId: recipient.agentId }, ...envelope });
  return { n: { ...n, body: { ...n.body, title: 'Runaway test', text: 'pid 4242 is exhausting memory.', level: 'warn', ...body } }, sender, recipient };
}

export function addressedAnswer(q, patch = {}) {
  return { ...answerMessage(q, { surface: 'cli', artifactRevision: q.body.artifact.revision, ...patch }), from: q.to };
}

export function addressedRegistry(...members) {
  return Object.fromEntries(members.map(({ agentId, process }) => {
    const [harness, ...session] = agentId.split(':');
    return [agentId, { id: agentId, harness, sessionId: session.join(':'), scope: 'session', process }];
  }));
}
