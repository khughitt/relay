import { randomUUID } from 'node:crypto';
import { HANDLE, NOW } from '../interaction.js';

export const member = { agentId: 'codex:writer', process: HANDLE };

export function writerRow(binding = member, source = 'issuance') {
  return { ...binding, source, route: null, received: null, decision: null, parked: null,
    quiescent: null, released: null, observation: null, invalidation: null, attemptedAt: null };
}

export function broadcast(purpose = 'shared-subsystem', overrides = {}) {
  return {
    schema: 1, kind: 'hold', id: randomUUID(), purpose, seq: null, updatedAt: NOW,
    log: [{ seq: null, at: NOW, state: 'active', cause: 'open' }],
    state: 'active', issuer: { kind: 'local-user' }, host: HANDLE.host, openedAt: NOW, deadline: NOW + 100,
    revision: 1, membershipRevision: 1, close: null, snapshot: 'registry:1', gaps: [],
    overflow: false, inventoryUnavailable: false, rows: [writerRow()],
    ...(purpose === 'information' ? { text: 'Save your work soon.' } : {
      scope: 'records', configuration: 'fixture:v1', exemption: null, acquisitionEnded: false, acquiredAt: null,
    }),
    ...overrides,
  };
}
