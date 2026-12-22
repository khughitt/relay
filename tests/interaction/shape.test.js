import test from 'node:test';
import assert from 'node:assert/strict';
import { holdFields, isUuid } from '../../src/interaction/shape.js';

test('a UUID is a lowercase string in the canonical form', () => {
  const id = 'f6e0ce42-b883-4aa8-9bd2-4f7d3a4ac8e5';
  assert.equal(isUuid(id), true);
  for (const bad of [id.toUpperCase(), id.slice(1), `${id}\n`, `${id}0`, '', null, 7, [id]]) assert.equal(isUuid(bad), false, JSON.stringify(bad));
});

test('a value has exactly the named fields, no fewer and no more', () => {
  assert.equal(holdFields({ id: 1, sender: 2 }, 'id sender'), true);
  for (const bad of [{ id: 1 }, { id: 1, sender: 2, text: 3 }, { id: 1, other: 2 }, ['id', 'sender'], null, 'id sender',
    Object.create({ id: 1, sender: 2 })]) assert.equal(holdFields(bad, 'id sender'), false, JSON.stringify(bad));
});
