import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const test=require('node:test'), assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),{randomUUID}=require('node:crypto');
const src=m=>require('../src/'+m+'.cjs');
const {WorkspaceMemory}=src('workspace-memory'), {AiTransfer}=src('ai-transfer'),{BackgroundAgents}=src('background-agents');
const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'synthetic-'));
const memory=new WorkspaceMemory({root}),scope={userId:randomUUID(),spaceId:randomUUID()};
const key=memory.observe(scope);
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('calendar approval, cancellation, create, read, deduplicate and update in memory',async()=>{
 let event=null,writes=0,allowed=false;
 const {CalendarWrites}=src('calendar-writes');
 const connection={connecting:new Set(),request:async(s,action,body)=>{
   const accountId='qa-account',calendarId='test-calendar',response=()=>({event,accountId,calendarId});
   if(action==='getUser')return {notionUserId:scope.userId,accounts:[{id:accountId,providerName:'google'}]};
   if(action==='getCalendars')return [{accountId,calendars:[{id:calendarId,provider:'google',accountId,timeZone:'Asia/Shanghai',accessRole:'owner'}]}];
   if(action==='getEvent')return response();
   const m=body.mutation||body.mutations[0];assert.equal(m.sendUpdates,'none');event=m.eventData;writes++;
   return action==='createEvent'?response():[response()];
 }};
 const api=new CalendarWrites({root,connection,approve:async()=>allowed});
 const open=async()=>{const {execute}=api.open({...scope,signal:AbortSignal.timeout(10000),operationScope:randomUUID()});
 const {calendars}=await execute('list_calendar_sources',{});
 return {execute,source_key:calendars[0].source_key}};
 const first=await open(),args={source_key:first.source_key,title:'合成事件',time_zone:'Asia/Shanghai',start:'2026-12-18',end:'2026-12-19'};
 await assert.rejects(first.execute('create_calendar_event',args),/取消/);assert.equal(writes,0);
 allowed=true;const {execute,source_key}=await open();
 const created=await execute('create_calendar_event',args);
 assert.equal(created.verified,true);assert.equal((await execute('create_calendar_event',args)).duplicate,true);
 const read=await execute('get_calendar_event',{source_key,event_id:event.id});
 const edit=await execute('update_calendar_event',{source_key,event_id:event.id,event_revision:read.event_revision,title:'更新事件'});
 assert.equal(edit.verified,true);assert.equal(writes,2);assert.equal(event.summary,'更新事件');
});

test('calendar Shanghai busy intervals and invalid ranges',()=>{
 const {availabilityOptions,findAvailability}=src('native-calendar-availability');
 const min=Date.parse('2026-12-18T09:00:00+08:00'),max=min+7200000;
 const slots=findAvailability({min,max,zone:'Asia/Shanghai'},availabilityOptions({duration_minutes:30}),[[min,min+3000000],[min+1800000,min+3600000]],min);
 assert.equal(slots.matched,2);assert.equal(slots.slots[0].start,new Date(min+3600000).toISOString());
 const {dates}=src('calendar-writes');assert.throws(()=>dates('2026-12-19','2026-12-18','Asia/Shanghai'));
 assert.equal(dates('2026-12-18','2026-12-19','Asia/Shanghai').end.date,'2026-12-19');
});
