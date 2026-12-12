import test from 'node:test';
import assert from 'node:assert/strict';
import { inboxVisible, publicEntry, publicView } from '../../src/serve/public-entry.js';
import { createAddressedNotice } from '../../src/interaction/addressed-notice.js';
import { createNotice } from '../../src/interaction/lifecycle.js';
import { addressedNotice, noticeMessage, NOW } from '../fixtures/interaction.js';

test('addressed notices stay out of inbox, phone and HTTP views', () => {
  const { n, sender, recipient } = addressedNotice();
  const addressed = { ...createAddressedNotice(n, sender, recipient, NOW), seq: 1 };
  const inbox = { ...createNotice(noticeMessage(), { now: NOW }), seq: 2 };
  assert.equal(inboxVisible(addressed), false);
  assert.equal(publicEntry(addressed), null);
  assert.deepEqual(publicView({ entry: addressed, entries: [addressed, inbox] }), { entry: null, entries: [inbox] });
  assert.equal(inboxVisible(inbox), true);
});
