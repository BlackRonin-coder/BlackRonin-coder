import { expect, test, vi } from 'vitest';
import { Agent, Runner, tool as functionTool } from '@openai/agents';
import { z } from 'zod';
import { aisdk } from '../../src/ai-sdk';
import { stubModel } from '../ai-sdk/fixtures';
import { readUIMessageStream } from 'ai';
import { RunRawModelStreamEvent, RunItemStreamEvent, RunReasoningItem } from '@openai/agents';
import {createAiSdkUiMessageStream} from '../../src/ai-sdk-ui';
const start=()=>new RunRawModelStreamEvent({type:'response_started'} as any);
const end=()=>new RunRawModelStreamEvent({type:'response_done'} as any);
const raw=(event:unknown, toolInput?:unknown)=>new RunRawModelStreamEvent(
 {type:'model', event, ...(toolInput?{toolInput}:{})} as any);
const tool=(id='c1')=>raw({type:'tool-input-start'}, {type:'start',callId:id,name:'weather'});
const complete=(text:string)=>new RunItemStreamEvent('reasoning_item_created',
 new RunReasoningItem({type:'reasoning',content:[{type:'input_text',text}]} as any,{} as any));
async function collect(events: any[]) {
 async function* source(){for(const e of events)yield e;}
 const out:any[]=[];for await(const c of createAiSdkUiMessageStream(source() as any)) out.push(c);return out;
}
test('streamed exact completion is not duplicated',async()=>{
 const o=await collect([start(),raw({type:'reasoning-delta',delta:'Hello'}),tool(),end(),complete('Hello')]);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['Hello']);
});
test('missing completed suffix is retained without duplicating prefix',async()=>{
 const o=await collect([start(),raw({type:'reasoning-delta',delta:'Hello'}),tool(),end(),complete('Hello world')]);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['Hello',' world']);
});
test('divergent completed summary not lost',async()=>{
 const o=await collect([start(),raw({type:'reasoning-delta',delta:'Partial'}),tool(),end(),complete('Corrected')]);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['Partial','Corrected']);
});
test('distinct OpenAI summary items are not folded',async()=>{
 const o=await collect([
 start(),
 raw({type:'response.reasoning_summary_text.delta',item_id:'a',summary_index:0,delta:'A'}),
 raw({type:'response.reasoning_summary_text.delta',item_id:'b',summary_index:0,delta:'B'}),
 tool(),end(),complete('AB')]);
 expect(o.filter(x=>x.type==='reasoning-start')).toHaveLength(2);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['A','B']);
});
async function collectStrict(events:any[], options:Record<string,any>={}){
 async function* source(){for(const e of events)yield e;}
 const out:any[]=[];
 for await(const c of createAiSdkUiMessageStream(source() as any,{strictReasoningOrder:true,...options})) out.push(c);
 return out;
}
test('strict gate puts late-only reasoning before held tool preview',async()=>{
 const o=await collectStrict([start(),tool(),end(),complete('Late-only summary')]);
 const r=o.findIndex(x=>x.type==='reasoning-start');
 const t=o.findIndex(x=>x.type==='tool-input-start');
 expect(r).toBeGreaterThanOrEqual(0);
 expect(t).toBeGreaterThan(r);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['Late-only summary']);
});
test('strict gate retains incomplete summary suffix before tool',async()=>{
 const o=await collectStrict([start(),raw({type:'reasoning-delta',delta:'Hello'}),tool(),end(),complete('Hello world')]);
 const r=o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta);
 const t=o.findIndex(x=>x.type==='tool-input-start');
 const suffix=o.findIndex(x=>x.type==='reasoning-delta' && x.delta==='Hello world');
 expect(r).toEqual(['Hello world']);
 expect(suffix).toBeLessThan(t);
});
test('strict gate releases tool when no reasoning summary exists',async()=>{
 const o=await collectStrict([start(),tool(),end()]);
 expect(o.filter(x=>x.type==='tool-input-start')).toHaveLength(1);
 expect(o.at(-1).type).toBe('finish');
});
test('strict gate fails closed at count limit',async()=>{
 await expect(collectStrict([start(),tool(),raw({type:'tool-input-delta'}, {type:'delta',callId:'c1',delta:'X'}),end()],{maxBufferedEvents:1})).rejects.toThrow('UI_REASONING_GATE_CAPACITY_EXCEEDED');
});
test('strict gate does not pass hidden thought events',async()=>{
 const o=await collectStrict([start(),raw({type:'internal_thought_delta',delta:'private'}),tool(),end(),complete('Public')]);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta)).toEqual(['Public']);
});
test('strict gate never delays actual function execution',async()=>{
 // The gate reorders only the event stream; the test observes one tool lifecycle.
 const o=await collectStrict([start(),tool(),end(),complete('Visible summary')]);
 expect(o.filter(x=>x.type==='tool-input-start')).toHaveLength(1);
 expect(o.filter(x=>x.type==='reasoning-start')).toHaveLength(1);
});

test('strict gate isolates sequential model turns',async()=>{
 const o=await collectStrict([
  start(),tool(),end(),complete('First decision'),
  start(),raw({type:'model-signal'}),tool('c2'),end(),complete('Second decision'),
 ]);
 const delta=o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta);
 expect(delta).toEqual(['First decision','Second decision']);
 const t=o.map((x,i)=>x.type==='tool-input-start'?i:-1).filter(i=>i>=0);
 const r=o.map((x,i)=>x.type==='reasoning-start'?i:-1).filter(i=>i>=0);
 expect(t).toHaveLength(2);
 expect(r).toHaveLength(2);
 expect(r[0]).toBeLessThan(t[0]);
 expect(t[0]).toBeLessThan(r[1]);
 expect(r[1]).toBeLessThan(t[1]);
});
test('strict gate fails closed at byte limit',async()=>{
 await expect(collectStrict([start(),tool(),end()],{maxBufferedBytes:20})).rejects.toThrow('UI_REASONING_GATE_CAPACITY_EXCEEDED');
});
test('strict gate rejects invalid buffer config',async()=>{
 await expect(collectStrict([start(),tool(),end()],{maxBufferedEvents:0})).rejects.toThrow('UI_REASONING_GATE_INVALID_LIMITS');
});
test('strict gate fails closed on a stalled underlying stream and cancels it',async()=>{
 let controller!:ReadableStreamDefaultController<any>;
 const cancelled=vi.fn();
 const source=new ReadableStream<any>({
   start(c){controller=c;},
   cancel(reason){cancelled(reason);}
 });
 const reader=createAiSdkUiMessageStream(source as any,{
   strictReasoningOrder:true,maxPendingMs:35,
 }).getReader();
 controller.enqueue(start());
 controller.enqueue(tool());
 await expect((async()=>{
   while(true){const x=await reader.read();if(x.done)break;}
 })()).rejects.toThrow('UI_REASONING_GATE_WAIT_TIMEOUT');
 expect(cancelled).toHaveBeenCalledTimes(1);
});
test('AI SDK runner and real function tool maintain event order in strict mode',async()=>{
 let provider!:ReadableStreamDefaultController<any>;
 const wire=new ReadableStream<any>({start(c){provider=c;}});
 const executed=vi.fn(({city}:{city:string})=>'Forecast '+city);
 const agent=new Agent({
   name:'Weather',
   model:aisdk(stubModel({doStream:async()=>({stream:wire})})),
   tools:[functionTool({
     name:'weather',description:'Forecast city',
     parameters:z.object({city:z.string()}),
     execute:executed,
   })],
   toolUseBehavior:'stop_on_first_tool',
 });
 const result=await new Runner({tracingDisabled:true}).run(agent,'Weather in London?',{stream:true});
 const [first,second]=createAiSdkUiMessageStream(result,{strictReasoningOrder:true}).tee();
 const chunksPromise=(async()=>{const x:any[]=[];for await(const p of first)x.push(p);return x;})();
 const displayPromise=(async()=>{let v:any;for await(const m of readUIMessageStream({stream:second,terminateOnError:true}))v=m;return v;})();
 provider.enqueue({type:'reasoning-start',id:'r1'});
 provider.enqueue({type:'reasoning-delta',id:'r1',delta:'Look up London.'});
 provider.enqueue({type:'reasoning-end',id:'r1'});
 provider.enqueue({type:'tool-input-start',id:'call-1',toolName:'weather'});
 provider.enqueue({type:'tool-input-delta',id:'call-1',delta:'{"city":"London"}'});
 provider.enqueue({type:'tool-input-end',id:'call-1'});
 provider.enqueue({type:'tool-call',toolCallId:'call-1',toolName:'weather',input:'{"city":"London"}'});
 provider.enqueue({type:'finish',finishReason:'tool-calls',usage:{inputTokens:1,outputTokens:2,totalTokens:3}});
 provider.close();
 const [chunks,message]=await Promise.all([chunksPromise,displayPromise]);
 await result.completed;
 expect(executed).toHaveBeenCalledTimes(1);
 const types=chunks.map(c=>c.type);
 expect(types.indexOf('reasoning-delta')).toBeGreaterThanOrEqual(0);
 expect(types.indexOf('tool-input-start')).toBeGreaterThan(types.indexOf('reasoning-delta'));
 const kinds=message.parts.map((x:any)=>x.type==='dynamic-tool'?'tool':x.type);
 expect(kinds.indexOf('tool')).toBeGreaterThan(kinds.indexOf('reasoning'));
});

test('multiple provider reasoning blocks match two completed reasoning items without duplicate',async()=>{
 const events=[
  start(),
  raw({type:'reasoning-delta',id:'part-a',delta:'Alpha'}),
  raw({type:'reasoning-end',id:'part-a'}),
  raw({type:'reasoning-delta',id:'part-b',delta:'Beta'}),
  tool(),end(),
  complete('Alpha'), complete('Beta'),
 ];
 const o=await collect(events);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta))
   .toEqual(['Alpha','Beta']);
});
test('separate complete OpenAI reasoning items match their provider item ids',async()=>{
 const first=new RunItemStreamEvent('reasoning_item_created',new RunReasoningItem(
  {type:'reasoning',id:'item-a',content:[{type:'input_text',text:'Alpha'}]} as any,{} as any
 ));
 const second=new RunItemStreamEvent('reasoning_item_created',new RunReasoningItem(
  {type:'reasoning',id:'item-b',content:[{type:'input_text',text:'Beta'}]} as any,{} as any
 ));
 const o=await collect([
  start(),
  raw({type:'response.reasoning_summary_text.delta',item_id:'item-a',summary_index:0,delta:'Alpha'}),
  raw({type:'response.reasoning_summary_text.delta',item_id:'item-b',summary_index:0,delta:'Beta'}),
  tool(),end(),first,second,
 ]);
 expect(o.filter(x=>x.type==='reasoning-delta').map(x=>x.delta))
   .toEqual(['Alpha','Beta']);
});

test('approval requests are not withheld behind strict presentation buffering',async()=>{
 const approval:any={type:'run_item_stream_event',name:'tool_approval_requested',
   item:{toolName:'weather',rawItem:{type:'function_call',id:'c1',callId:'c1'}}};
 const o=await collectStrict([start(),tool(),approval,end()]);
 expect(o.filter(x=>x.type==='tool-input-start')).toHaveLength(1);
 expect(o.filter(x=>x.type==='tool-approval-request')).toHaveLength(1);
 expect(o.findIndex(x=>x.type==='tool-approval-request')).toBeGreaterThan(
   o.findIndex(x=>x.type==='tool-input-start'));
});
