// @ts-check
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { relayError } from '../protocol.js';

/**
 * Publish JSON through a sibling file, flushing the file before rename and its directory after.
 * @param {string} file @param {unknown} value @param {number} mode @param {string} description
 */
export async function writeDurableJson(file, value, mode, description) {
  const parent = dirname(file);
  const temp = join(parent, `.${basename(file)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    const handle = await fs.open(temp, 'wx', mode);
    try {
      try {
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, file);
    } catch (cause) {
      try {
        await fs.rm(temp, { force: true });
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], `cannot write or clean up ${temp}`);
      }
      throw cause;
    }
    const directory = await fs.open(parent, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (cause) {
    throw relayError('IO_ERROR', `cannot write ${description} ${file}`, cause);
  }
}
