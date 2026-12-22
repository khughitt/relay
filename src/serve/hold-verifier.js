// @ts-check
// The service invokes one trusted executable, with a bound on time, pipes and children.
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { validBroadcastObservation, validStrongCoverage } from '../interaction/broadcast.js';
import { holdText, isStrongPurpose, validCoverage, validObservation } from '../interaction/hold.js';
import { holdFields } from '../interaction/shape.js';

const TIME_MS = 1000;
const IO_BYTES = 64 * 1024;
const MAX_CHILDREN = 4;

/** @typedef {Record<string, any> & {schema:1,call:'authorize'|'coverage'|'observe',id:string,revision:number,host:string,purpose:'quiet-host'|import('../types.js').StrongHoldPurpose}} Request */
/** @typedef {(request:Request) => Promise<Record<string,any>|null>} Verify */

/** @param {Request} request @param {unknown} reply */
function validateReply(request, reply) {
  if (isStrongPurpose(request.purpose)) {
    if (request.call === 'authorize') {
      return holdFields(reply, 'request authorized configuration') && isDeepStrictEqual(reply.request, request)
        && typeof reply.authorized === 'boolean' && (reply.authorized ? holdText(reply.configuration) : reply.configuration === null) ? reply : null;
    }
    if (request.call === 'coverage') {
      return holdFields(reply,'request coverage') && isDeepStrictEqual(reply.request,request)
        && validStrongCoverage(reply.coverage) ? reply : null;
    }
    return request.call === 'observe' && holdFields(reply, 'request observation') && isDeepStrictEqual(reply.request, request)
      && validBroadcastObservation(reply.observation) ? reply : null;
  }
  if (request.call === 'authorize') {
    return holdFields(reply, 'request authorized') && isDeepStrictEqual(reply.request, request)
      && typeof reply.authorized === 'boolean' ? reply : null;
  }
  if (request.call === 'coverage') {
    return holdFields(reply, 'request coverage') && isDeepStrictEqual(reply.request, request) && validCoverage(reply.coverage) ? reply : null;
  }
  return holdFields(reply, 'request observation') && isDeepStrictEqual(reply.request, request)
    && validObservation(reply.observation) ? reply : null;
}

/** @param {string|null} path @param {NodeJS.ProcessEnv} env @param {AbortSignal} [signal] @returns {Verify} */
export function holdVerifier(path, env, signal) {
  let children = 0;
  return async (request) => {
    if (path === null || signal?.aborted || children >= MAX_CHILDREN) return null;
    const input = JSON.stringify(request) + '\n';
    if (Buffer.byteLength(input) > IO_BYTES) return null;
    return new Promise((resolve) => {
      const child = spawn(path, [], { env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
      children++;
      let invalid = false, bytes = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      function abort() {
        if (invalid) return;
        invalid = true;
        if (child.pid !== undefined) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
        child.stdin.destroy();
        child.stdout.destroy();
      }
      const timer = setTimeout(abort, TIME_MS);
      signal?.addEventListener('abort', abort, { once: true });
      child.once('error', abort);
      child.stdin.on('error', abort);
      child.stdout.on('error', abort);
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > IO_BYTES) abort();
        else chunks.push(chunk);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        children--;
        if (invalid || code !== 0) return resolve(null);
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          resolve(validateReply(request, JSON.parse(text)));
        } catch { resolve(null); }
      });
      if (signal?.aborted) abort();
      else child.stdin.end(input);
    });
  };
}
