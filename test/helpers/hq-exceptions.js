import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

const subset = JSON.parse(readFileSync(new URL('../fixtures/hq-exceptions.json', import.meta.url)));

export function exceptionCases(reader) {
  const cases = subset.cases.filter(c => c.reader === reader);
  assert.ok(cases.length, reader);
  return cases;
}

export function exceptionBytes(c) {
  const file = subset.files[c.path];
  const bytes = Buffer.from(file.base64, 'base64');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, c.path);
  return bytes;
}
