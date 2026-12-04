// @ts-check
import { relayError } from '../interaction/support.js';
import {validateMessage} from '../interaction/message.js';
import {callId} from '../interaction/codex-contract.js';
export const EXPIRY_MS=23*3600*1000;
/** @param {any} params @param {{id:string,now:number,agentId:string,cwd:string,project?:string|null}} options @returns {import('../types.js').QuestionMessage} */
export function toQuestion(params,{id,now,agentId,cwd,project=null}) {
  const qs=params?.questions;
  if(!params||['threadId','turnId','itemId'].some(k=>typeof params[k]!=='string'||!params[k])||params.isBlocking!==true||!Array.isArray(qs)||qs.length<1||qs.length>4||new Set(qs.map(q=>q?.id)).size!==qs.length)throw relayError('UNSUPPORTED_FORM','unsupported Codex question');
  const items=qs.map((q,i)=>{
    if(typeof q?.id!=='string'||!q.id||q.id.length>256||q.isSecret!==false||typeof q.isOther!=='boolean'||!Array.isArray(q.options)||new Set(q.options.map((/** @type {any} */ o)=>o?.label)).size!==q.options.length)throw relayError('UNSUPPORTED_FORM','unsupported Codex question');
    return {id:`q${i+1}`,header:q.header,prompt:q.question,type:'single',options:q.options.map((/** @type {any} */ o,/** @type {number} */ j)=>({id:`o${j+1}`,label:o?.label,description:o?.description??null})),recommended:null,allowOther:q.isOther,maxLength:null};
  });
  return /** @type {import('../types.js').QuestionMessage} */ (validateMessage({schema:1,id,kind:'question',correlationId:id,from:{kind:'agent',agentId},to:{kind:'user'},createdAt:now,context:{project,cwd,taskId:null},body:{class:'clarification',expiresAt:now+EXPIRY_MS,native:{harness:'codex',sessionId:params.threadId,callId:callId(params)},artifact:null,supersedes:null,items}}));
}
