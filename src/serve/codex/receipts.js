// @ts-check
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {openRolloutRecord} from './record.js';
const unknown=()=>({state:'unknown',calls:new Map(),outputs:new Map(),turnEnds:new Map(),abortsWithoutTurn:0});
/** A service-wide budget also covers readers retained after unsubscribe.
 * @param {{home:string,maxBytes?:number,maxReaders?:number}} options */
export function createReceiptReaders({home,maxBytes=64*1024*1024,maxReaders=16}) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>64*1024*1024||!Number.isSafeInteger(maxReaders)||maxReaders<1||maxReaders>16)throw Error('CODEX_READER_BOUNDS');
  /** @type {Map<string,any>} */ const readers=new Map();
  const refused={read:async()=>unknown(),close:async()=>{},charge:0};
  /** @param {string} path */
  function get(path) {
    const cached=readers.get(path);if(cached)return cached;
    if(readers.size>=maxReaders)return refused;
    /** @type {ReturnType<typeof openRolloutRecord>|null} */ let raw=null;
    let charge=0;
    /** @type {Promise<void>|undefined} */ let closing;
    /** @param {number} size */
    function reserveSize(size) {
      const next=Math.max(charge,size);
      const total=[...readers.values()].reduce((sum,r)=>sum+r.charge,0);
      if(total-charge+next>maxBytes)return false;
      charge=next;return true;
    }
    const reader={get charge(){return charge;},async read(){
      if(!raw)return unknown();
      const snapshot=await raw.read();
      if(raw&&snapshot.state==='ok')return snapshot;
      await reader.close();return unknown();
    },async close(){if(raw){closing=raw.close();raw=null;}await closing;charge=0;}};
    readers.set(path,reader);
    try{
      if(reserveSize(lstatSync(path).size))raw=openRolloutRecord({path,sessionsDir:join(home,'sessions'),uid:/** @type {number} */ (process.getuid?.()),reserveSize});
    }catch{/* Missing or unsafe rollouts remain unknown for this reader. */}
    if(!raw)charge=0;
    return reader;
  }
  return {get,async prune(/** @type {Set<string>} */ paths){for(const [path,r] of readers)if(!paths.has(path)){await r.close();readers.delete(path);}},async close(){for(const r of readers.values())await r.close();readers.clear();}};
}
