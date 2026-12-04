// @ts-check
import { parentPort, workerData } from 'node:worker_threads';
import { createProcessOps } from '../bus/proc.js';
import { readSnapshot } from '../bus/transaction.js';
import { checkBindings } from './binding-check.js';

const probe = checkBindings(async timing => (await readSnapshot({ paths: workerData, ...timing }))?.agents ?? null,
  createProcessOps());
parentPort?.on('message', async ({ id, members, deadline }) => {
  parentPort?.postMessage({ id, states: await probe(members, deadline) });
});
