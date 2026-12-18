import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const test=require('node:test'), assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),{randomUUID}=require('node:crypto');
const src=m=>require('../src/'+m+'.cjs');
const {WorkspaceMemory}=src('workspace-memory'), {AiTransfer}=src('ai-transfer'),{BackgroundAgents}=src('background-agents');
const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'synthetic-'));
const memory=new WorkspaceMemory({root}),scope={userId:randomUUID(),spaceId:randomUUID()};
const key=memory.observe(scope);
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('workspace isolation, stale writes, skill transfer and removal',()=>{
 const other=memory.observe({...scope,spaceId:randomUUID()});
 const a=memory.save(key,0,{content:'sample-748'});
 assert.throws(()=>memory.save(key,0,{content:'stale'}));
 assert.equal(memory.state(other).memories.length,0);
 const b=memory.saveSkill(key,a.revision,{name:'sample',description:'synthetic',content:'uppercase'});
 new AiTransfer({memory}).importMemory(other,{memory:b});
 assert.equal(memory.state(other).skills.length,1);
 assert.equal(memory.state(other).memories[0].content,'sample-748');
 assert.notEqual(memory.state(other).memories[0].id,b.memories[0].id);
 assert.equal(memory.remove(key,b.revision,b.memories[0].id).memories.length,0);
});

test('share source exclusion, HTML escaping and encrypted export',async()=>{
 const {renderChatShare}=src('chat-share');
 const sample={title:'QA748',messages:[{role:'user',text:'<script>QA748-body</script>',sourceData:'private-source'}]};
 const html=await renderChatShare(sample);
 assert.ok(html.includes('&lt;script&gt;QA748-body')&&!html.includes('private-source'));
 const encrypted=await renderChatShare(sample,{password:randomUUID()});
 assert.ok(!encrypted.includes('QA748')&&encrypted.includes('unlock'));
});
