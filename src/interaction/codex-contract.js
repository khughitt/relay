// @ts-check
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';
import {isDeepStrictEqual} from 'node:util';
import {checkAnswer} from './message.js';
import {isAbsolute} from 'node:path';
/** @param {unknown} v @returns {v is Record<string,any>} */
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
/** @param {Record<string,any>} v @param {string[]} names */
const exact=(v,names)=>Object.keys(v).length===names.length&&names.every(k=>Object.hasOwn(v,k));
/** @param {unknown} value @param {import('../types.js').QuestionMessage} question @returns {import('../types.js').CodexOwner} */
export function validateOwner(value,question) {
  const invalid=()=>{throw relayError('INVALID_OWNER','invalid Codex owner');};
  if(!object(value)||!['kind','tuple','generationBinding','items'].every(k=>Object.hasOwn(value,k))||Object.keys(value).some(k=>!['kind','tuple','generationBinding','items','rolloutPath'].includes(k))||value.kind!=='codex'||!object(value.tuple)||!exact(value.tuple,['threadId','turnId','itemId']))return invalid();
  if(Object.hasOwn(value,'rolloutPath')&&(typeof value.rolloutPath!=='string'||value.rolloutPath.length>4096||value.rolloutPath.includes('\0')||!isAbsolute(value.rolloutPath)||!value.rolloutPath.endsWith('.jsonl')))return invalid();
  if(Object.values(value.tuple).some(v=>typeof v!=='string'||v.length<1||v.length>256))return invalid();
  const handle=validateHandle(value.generationBinding);
  if(!isDeepStrictEqual(handle,value.generationBinding)||handle.platform==='linux'&&handle.bootId===null)return invalid();
  if(question.body.native?.harness!=='codex'||question.body.native.sessionId!==value.tuple.threadId||question.body.native.callId!==callId(/** @type {import('../types.js').CodexTuple} */ (value.tuple)))return invalid();
  if(!Array.isArray(value.items)||value.items.length!==question.body.items.length||value.items.some((m,i)=>!object(m)||!exact(m,['relayId','nativeId'])||m.relayId!==question.body.items[i].id||typeof m.nativeId!=='string'||!m.nativeId||m.nativeId.length>256)||new Set(value.items.map(m=>m.nativeId)).size!==value.items.length)return invalid();
  return /** @type {import('../types.js').CodexOwner} */ (structuredClone(value));
}

/** @param {import('../types.js').CodexTuple} tuple */
export const callId=({threadId,turnId,itemId})=>JSON.stringify([threadId,turnId,itemId]);

/** @param {import('../types.js').QuestionMessage} question @param {import('../types.js').Answer} answer @param {import('../types.js').CodexOwner['items']} items @returns {import('../types.js').CodexAnswers} */
export function nativeAnswers(question,answer,items) {
  checkAnswer(question.body,answer);
  if(items.length!==question.body.items.length||items.some((m,i)=>m.relayId!==question.body.items[i].id||typeof m.nativeId!=='string'||!m.nativeId)||new Set(items.map(m=>m.nativeId)).size!==items.length)throw relayError('INVALID_INPUT','invalid Codex question mapping');
  if(answer.outcome==='declined')return {answers:{}};
  return {answers:Object.fromEntries(items.map((m,i)=>{
    const item=question.body.items[i],v=answer.values[m.relayId];
    const text=v.type==='choice'?item.options.find(o=>o.id===v.optionIds[0])?.label:v.type==='other'?v.text:null;
     if (typeof text !== 'string') throw relayError('INVALID_ANSWER', 'unsupported Codex response');
    return [m.nativeId, { answers: [text] }];
  }))};
}

/** @param {unknown} text */
export function parseAnswers(text) {
  if (typeof text !== 'string') return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!object(value) || !exact(value, ['answers']) || !object(value.answers)) return null;
  for (const item of Object.values(value.answers)) {
    if (!object(item) || !exact(item, ['answers']) || !Array.isArray(item.answers)
        || item.answers.some((/** @type {unknown} */ answer) => typeof answer !== 'string')) return null;
  }
  return value;
}
