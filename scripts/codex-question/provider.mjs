import http from 'node:http';
export const responseCreated = id => ({type:'response.created',response:{id}});
export const functionCall = (callId,name,args,namespace) => ({type:'response.output_item.done',item:{type:'function_call',call_id:callId,name,arguments:typeof args==='string'?args:JSON.stringify(args),...(namespace===undefined?{}:{namespace})}});
export const customToolCall = (callId,name,input,namespace) => ({type:'response.output_item.done',item:{type:'custom_tool_call',call_id:callId,name,input,...(namespace===undefined?{}:{namespace})}});
export const assistantMessage = (id,text) => ({type:'response.output_item.done',item:{type:'message',role:'assistant',id,content:[{type:'output_text',text}]}});
export const completed = id => ({type:'response.completed',response:{id,usage:{input_tokens:0,input_tokens_details:null,output_tokens:0,output_tokens_details:null,total_tokens:0}}});

// `onBody(index, body)` (optional) receives each parsed request body before its step runs, for probes
// that check what reached the model (hook context, refusal reasons) beyond the summarized request.
export async function startScriptedProvider({script,signal,maxBodyBytes=8*1024*1024,onBody}) {
 const requests=[],delays=new Set(); let step=0, failure, closing;
 const server=http.createServer(async(req,res)=>{
  // A request is numbered when it is recorded, so concurrent requests (a parent and a subagent) never share one.
  const path=req.url;
  const refuse=(status,code)=>{requests.push({index:requests.length,path,refused:code});req.resume();res.writeHead(status).end(code)};
  if(req.method!=='POST'||path!=='/v1/responses')return refuse(404,'path');
  if(req.headers['content-encoding']&&req.headers['content-encoding']!=='identity')return refuse(415,'content-encoding');
  const chunks=[];let size=0;
  try {
   for await(const chunk of req) {size+=chunk.length;if(size>maxBodyBytes){refuse(413,'body-limit');return}chunks.push(chunk)}
   let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return refuse(400,'json')}
   if(!body||!Array.isArray(body.tools??[])||!Array.isArray(body.input??[]))return refuse(400,'shape');
   if((body.tools??[]).some(t=>t?.namespace!=null&&typeof t.namespace!=='string'))return refuse(400,'shape');
   if((body.tools??[]).some(t=>t?.type==='namespace'&&(typeof t.name!=='string'||!Array.isArray(t.tools)||t.tools.some(c=>typeof c?.name!=='string'))))return refuse(400,'shape');
   const toolNames=(body.tools??[]).flatMap(t=>t?.type==='namespace'?t.tools.map(c=>({name:c.name,namespace:t.name})):typeof t?.name==='string'?[{name:t.name,namespace:t.namespace??null}]:[]);
   const index=requests.length;
   const r={index,path,toolNames,inputTypes:(body.input??[]).map(i=>i?.type).filter(t=>typeof t==='string'),functionCallOutputs:(body.input??[]).filter(i=>['function_call_output','custom_tool_call_output'].includes(i?.type)&&typeof i.call_id==='string'&&i.output!==undefined).map(i=>({callId:i.call_id,output:typeof i.output==='string'?i.output:JSON.stringify(i.output)})),
   // Catalog models in code mode receive their tools as an input item, not in `tools`.
   additionalTools:(body.input??[]).filter(i=>i?.type==='additional_tools'&&Array.isArray(i.tools)).flatMap(i=>i.tools.flatMap(t=>t?.type==='namespace'&&Array.isArray(t.tools)?t.tools.map(c=>({name:c?.name,type:c?.type,namespace:t.name})):[{name:t?.name,type:t?.type,namespace:null}])),model:typeof body.model==='string'?body.model:null,toolTypes:(body.tools??[]).map(t=>[t?.type??null,t?.name??t?.function?.name??null]),userTexts:(body.input??[]).filter(i=>i?.type==='message'&&i.role==='user').map(i=>typeof i.content==='string'?i.content:Array.isArray(i.content)?i.content.map(c=>typeof c?.text==='string'?c.text:'').join(''):'')};
   requests.push(r);
   onBody?.(index,body);
   if(step>=script.length){failure=new Error('script-exhausted');res.writeHead(500).end('script-exhausted');return}
   // A step returns its events, or {delayMs, events} to hold the response (abortable by close).
   const reply=await script[step++](r),events=Array.isArray(reply)?reply:reply.events;
   if(!Array.isArray(reply)&&reply.delayMs>0)await new Promise(resolve=>{const d={resolve};d.timer=setTimeout(()=>{delays.delete(d);resolve()},reply.delayMs);delays.add(d);});
   if(closing){res.writeHead(503).end('closing');return}
   res.writeHead(200,{'content-type':'text/event-stream'});
   for(const event of events)res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
   res.end();
  }catch {failure??=new Error('provider-error');if(!res.headersSent)res.writeHead(500);res.end('provider-error')}
 });
 const stop=()=>closing??=new Promise(resolve=>{for(const d of delays){clearTimeout(d.timer);d.resolve()}server.close(resolve);server.closeAllConnections()});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
 signal?.addEventListener('abort',stop,{once:true});
 const port=server.address().port;
 if(signal?.aborted)await stop();
 return {baseUrl:`http://127.0.0.1:${port}/v1`,requests,async close(){signal?.removeEventListener('abort',stop);await stop();if(failure)throw failure}};
}
