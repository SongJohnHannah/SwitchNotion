import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const test=require('node:test'), assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),{randomUUID}=require('node:crypto');
const src=m=>require('../src/'+m+'.cjs');
const {WorkspaceMemory}=src('workspace-memory'), {AiTransfer}=src('ai-transfer'),{BackgroundAgents}=src('background-agents');
const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'synthetic-'));
const memory=new WorkspaceMemory({root}),scope={userId:randomUUID(),spaceId:randomUUID()};
const key=memory.observe(scope);
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('browser approval denial and changed page block dispatch',async()=>{
 const {AiBrowser}=src('ai-browser');let url='https://example.org/',calls=0,approved=false;
 const b=new AiBrowser({approve:async()=>{if(approved)url+='new';return approved}});
 b.window=async()=>({show(){},webContents:{getURL:()=>url,executeJavaScriptInIsolatedWorld:async()=>{calls++;return {label:'fixture'}}}});
 const browser=b.open(scope);await browser.execute('browser_read',{});
 await assert.rejects(browser.execute('browser_click',{element_id:1}),/取消/);
 approved=true;await assert.rejects(browser.execute('browser_fill',{element_id:1,text:'QA'}),/页面已改变/);
 assert.equal(calls,3);
});

test('manual and periodic background schedule persistence, disable and removal',async()=>{
 const a=new BackgroundAgents({root,memory});
 const res=await a.request('agents.save',{key,title:'748',prompt:'fixture',schedule:'interval',enabled:true,everyMinutes:10});
 assert.equal(res.ok,true,res.error);const id=a.list(key)[0].id;
 assert.ok(a.list(key)[0].nextAt>Date.now());
 assert.ok((await a.request('agents.stop',{key,id})).ok);
 assert.equal(new BackgroundAgents({root,memory}).list(key)[0].enabled,false);
 assert.ok((await a.request('agents.remove',{key,id})).ok);assert.equal(a.list(key).length,0);a.close();
});

test('MCP HTTP handshake, list, tool call and refusal of unsafe endpoint',async()=>{
 const {McpClient,endpoint}=src('mcp-client');
 assert.throws(()=>endpoint('http://remote.example/'));
 const calls=[];
 const client=new McpClient({name:'synthetic',transport:'http',enabled:true,url:'http://127.0.0.1:19876/'},{fetchImpl:async(url,{body})=>{
 const {method,id,params}=JSON.parse(body);calls.push(method);
 if(!id)return new Response(null,{status:202});
 const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}}}:method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:params.arguments.text}]};
 return Response.json({jsonrpc:'2.0',id,result})}});
 await client.start();assert.equal((await client.tools())[0].name,'echo');
 assert.equal((await client.request('tools/call',{name:'echo',arguments:{text:'748'}})).content[0].text,'748');
 assert.equal(calls.length,4);client.close();
});
