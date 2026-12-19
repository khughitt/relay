import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { relayError } from '../../src/protocol.js';

export function hookSettings(options) {
  const settings = Object.create(null);
  for (const key of ['bin', 'subscribersPath', 'node']) {
    if (key === 'node' && !Object.hasOwn(options, key)) break;
    const value = options?.[key];
    if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
      throw relayError('INVALID_CONFIG', `${key} must be an absolute path without NUL`);
    }
    settings[key] = value;
  }
  return settings;
}

export async function spawnHook(harness, event, payload, options, { spawnFn = spawn, timeoutMs = 5000 } = {}) {
  const { bin, subscribersPath, node } = hookSettings(options);
  const argv = ['hook', '--harness', harness, '--subscribers', subscribersPath, event];
  if (node) argv.unshift(bin);
  return new Promise((resolve,reject) => {
    let child;
    try { child = spawnFn(node ?? bin,argv,{shell:false,stdio:['pipe','ignore','pipe']}); }
    catch(cause) { reject(relayError('PROCESS_UNAVAILABLE',`cannot spawn ${harness} hook`,cause)); return; }
    let settled=false, bytes=0;
    const fail = (error) => {
      if (settled) return;
      settled=true; clearTimeout(timer);
      child.kill('SIGKILL'); child.stdin.destroy(); child.stderr.destroy();
      reject(error);
    };
    const timer=setTimeout(()=>fail(relayError('INPUT_TIMEOUT',`${harness} hook timed out`)),Math.min(5000,timeoutMs));
    child.stderr.on('data',chunk=>{
      bytes+=chunk.length;
      if(bytes>64*1024)fail(relayError('INPUT_TOO_LARGE',`${harness} hook stderr exceeds byte limit`));
    });
    child.once('error',cause=>fail(relayError('PROCESS_UNAVAILABLE',`cannot run ${harness} hook`,cause)));
    child.once('close',code=>{
      if(settled)return; settled=true; clearTimeout(timer);
      if(code!==0)reject(relayError('PROCESS_UNAVAILABLE',`${harness} hook exited ${code}`));
      else resolve();
    });
    child.stdin.on('error',cause=>{
      // Early exit commonly closes stdin; the exit status is the useful error.
      if(cause.code!=='EPIPE')fail(relayError('PROCESS_UNAVAILABLE',`cannot send ${harness} input`,cause));
    });
    try { child.stdin.end(JSON.stringify(payload)); }
    catch(cause) { fail(relayError('INVALID_INPUT',`cannot encode ${harness} input`,cause)); }
  });
}
