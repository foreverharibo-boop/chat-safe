const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createProtection, targetFor} = require('../server-plugin/core.cjs');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function until(fn) { for(let i=0;i<200;i++){if(fn())return;await tick();}throw Error('condition not reached'); }
async function fixture(t, count=2799, metadata={integrity:'room-identity'}) {
  const {installStorageGuard}=await import('../storage-guard.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chat-safe-loading-'));
  const directories={chats:path.join(root,'chats'),groupChats:path.join(root,'groups'),backups:path.join(root,'backups')};
  Object.values(directories).forEach(p=>fs.mkdirSync(p));
  const user={directories,profile:{handle:'test'}};
  const body={avatar_url:'test.png',file_name:'room'};
  const original=[{chat_metadata:structuredClone(metadata)},...Array.from({length:count},(_,i)=>({mes:'message '+i,name:'character',is_user:false}))];
  const target=targetFor({body,user},'/save');fs.mkdirSync(path.dirname(target.filename));
  const bytes=original.map(m=>JSON.stringify(m)).join('\n');fs.writeFileSync(target.filename,bytes);
  let releaseRead, started=false, readFailure=null, writes=0, saveRequests=0, activeRoom='room';
  const ready=new Promise(resolve=>{releaseRead=resolve;});
  const protection=createProtection();
  const ctx={chat:[],characterId:0,characters:[{avatar:'test.png'}],getCurrentChatId:()=>activeRoom};
  const warnings=[];
  const previousWindow=global.window,previousLocation=global.location;
  const native=async request=>{
    const operation=request.url.endsWith('/get')?'/get':'/save';
    if(operation==='/get'){started=true;await ready;if(readFailure)return new Response(readFailure.body,{status:readFailure.status});}
    else saveRequests++;
    const req={user,body:await request.json(),headers:Object.fromEntries(request.headers)};
    const res={statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};
    await protection.wrap(operation,async(req,res)=>{writes++;fs.writeFileSync(target.filename,req.body.chat.map(m=>JSON.stringify(m)).join('\n'));res.json({ok:true});})(req,res);
    return new Response(JSON.stringify(res.body),{status:res.statusCode,headers:res.headers});
  };
  global.location={origin:'http://chat-safe.test'};
  global.window={fetch:native,SillyTavern:{getContext:()=>ctx},toastr:{warning:(...args)=>warnings.push(args)}};
  const api=installStorageGuard();
  t.after(()=>{api.dispose();global.window=previousWindow;global.location=previousLocation;fs.rmSync(root,{recursive:true,force:true});});
  const request=(operation,chat)=>window.fetch('http://chat-safe.test/api/chats/'+operation,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,...(chat?{chat}:{})})});
  const read=async()=>{const result=await request('get');if(!result.ok)return result;const data=await result.json();ctx.chatMetadata=data[0]?.chat_metadata;ctx.chat=data.slice(1);return result;};
  return {api,ctx,original,target,bytes,read,request,warnings,releaseRead,
    started:()=>started,events:()=>JSON.parse(api.diagnosticReport()).events,
    writes:()=>writes,saveRequests:()=>saveRequests,
    failRead:value=>{readFailure=value;},switchRoom:value=>{activeRoom=value;}};
}
const empty=()=>[{user_name:'unused',character_name:'unused',chat_metadata:{}}];

test('2799-message opening race discards only the empty snapshot, keeps file bytes, then saves normally',async t=>{
  const f=await fixture(t);const reading=f.read();await until(f.started);
  const saving=f.request('save',empty());
  await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
  f.releaseRead();await reading;
  const response=await saving;assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,saved:false,skipped:true,reason:'LOADING_EMPTY_SAVE_SKIPPED'});
  assert.equal(f.ctx.chat.length,2799);assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  assert.equal(f.warnings.length,0);
  assert.equal(f.events().filter(e=>e.event==='save-ok').length,0);
  assert.equal(f.events().at(-1).event,'loading-empty-save-skipped');
  const next=[...f.original,{mes:'new answer',is_user:false}];f.ctx.chat=next.slice(1);
  assert.equal((await f.request('save',next)).status,200);
  assert.equal(f.writes(),1);assert.equal(fs.readFileSync(f.target.filename,'utf8').split('\n').length,2801);
});
test('ordinary empty saves and actual metadata changes remain blocked',async t=>{
  const f=await fixture(t,3);
  assert.equal((await f.request('save',empty())).status,409);
  const reading=f.read();await until(f.started);
  assert.equal((await f.request('save',[{chat_metadata:{}},{mes:'actual new text'}])).status,409);
  const changed=f.request('save',[{chat_metadata:{note:'important edit'}}]);
  const wrong=f.request('save',[{chat_metadata:{integrity:'another-room'}}]);
  await until(()=>f.events().filter(e=>e.event==='empty-save-waiting-for-read').length===2);
  f.releaseRead();await reading;
  // A real edit still present on the hydrated screen must not be discarded.
  f.ctx.chatMetadata.note='important edit';
  assert.equal((await changed).status,409);assert.equal((await wrong).status,409);
  assert.equal(f.events().filter(e=>e.event==='loading-empty-save-skipped').length,0);
  assert.equal(f.writes(),0);assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
});
for(const failure of [{status:503,body:'{}'},{status:200,body:'invalid json'},{status:200,body:'[]'}]){
  test('failed, malformed or empty read never acknowledges a skipped save: '+JSON.stringify(failure),async t=>{
    const f=await fixture(t,3);f.failRead(failure);
    const reading=f.read().catch(()=>null);await until(f.started);
    const saving=f.request('save',empty());await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
    f.releaseRead();await reading;
    assert.equal((await saving).status,409);assert.equal(f.writes(),0);assert.equal(f.saveRequests(),0);
    assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
    assert.equal(f.events().filter(e=>e.event==='loading-empty-save-skipped').length,0);
  });
}
test('switching rooms while read is pending does not hide the blocked save',async t=>{
  const f=await fixture(t,3);const reading=f.read();await until(f.started);
  const saving=f.request('save',empty());await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  f.switchRoom('another-room');f.releaseRead();await reading;
  assert.equal((await saving).status,409);assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
});
test('disabling protection releases a deferred request without sending it',async t=>{
  const f=await fixture(t,3);const reading=f.read();await until(f.started);
  const saving=f.request('save',empty());await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  f.api.dispose();assert.equal((await saving).status,409);
  f.releaseRead();await reading;assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
});
test('a second concurrent read invalidates an empty-save acknowledgement tied to the first',async t=>{
  const f=await fixture(t,3);const first=f.read();await until(f.started);
  const saving=f.request('save',empty());await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  const second=f.read();await until(()=>f.events().filter(e=>e.event==='read-start').length===2);
  f.releaseRead();await Promise.all([first,second]);
  assert.equal((await saving).status,409);assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
});
test('a populated screen prevents a background read from hiding an intentional empty save',async t=>{
  const f=await fixture(t,3);f.ctx.chat=f.original.slice(1);
  const reading=f.read();await until(f.started);
  assert.equal((await f.request('save',empty())).status,409);
  assert.equal(f.events().filter(e=>e.event==='empty-save-waiting-for-read').length,0);
  f.releaseRead();await reading;assert.equal(f.writes(),0);
});

test('one metadata field already stored is safely skipped after loading 2801 messages',async t=>{
  const f=await fixture(t,2801,{integrity:'room-identity',scene:{enabled:true,counter:3},note:'retained'});
  const reading=f.read();await until(f.started);
  const saving=f.request('save',[{chat_metadata:{scene:{counter:3,enabled:true}}}]);
  await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  f.releaseRead();await reading;
  const response=await saving;assert.equal(response.status,200);assert.equal((await response.json()).saved,false);
  assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);assert.equal(f.warnings.length,0);
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  assert.equal(f.events().find(e=>e.event==='empty-save-metadata-checked').metadataComparedWithBaseline,'subset');
});

test('a late empty snapshot with all 26 stored metadata fields is skipped without writing',async t=>{
  const metadata={integrity:'room-identity',...Object.fromEntries(Array.from({length:25},(_,i)=>['setting'+i,{enabled:true,value:i}]))};
  const f=await fixture(t,2799,metadata);const reading=f.read();await until(f.started);f.releaseRead();await reading;await tick();
  const response=await f.request('save',[{chat_metadata:structuredClone(metadata)}]);
  assert.equal(response.status,200);assert.equal((await response.json()).reason,'STALE_EMPTY_SAVE_SKIPPED');
  assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);assert.equal(f.warnings.length,0);
  assert.equal(f.events().at(-1).event,'stale-empty-save-skipped');
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  const next=[f.original[0],...f.ctx.chat,{mes:'new reply'}];f.ctx.chat=next.slice(1);
  assert.equal((await f.request('save',next)).status,200);assert.equal(f.writes(),1);
});

test('live metadata mutation cannot change the saved comparison baseline or hide a real edit',async t=>{
  const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:1}});
  const reading=f.read();await until(f.started);f.releaseRead();await reading;await tick();
  f.ctx.chatMetadata.scene.counter=2;
  const response=await f.request('save',[{chat_metadata:f.ctx.chatMetadata}]);
  assert.equal(response.status,409);assert.equal(f.writes(),0);
  assert.equal(f.events().filter(e=>e.event==='save-start').at(-1).metadataComparedWithBaseline,'different');
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
});

test('intentional deletion with an empty screen and same metadata still requires approval',async t=>{
  const f=await fixture(t,3);const reading=f.read();await until(f.started);f.releaseRead();await reading;await tick();
  f.ctx.chat=[];
  const response=await f.request('save',[{chat_metadata:structuredClone(f.original[0].chat_metadata)}]);
  assert.equal(response.status,409);assert.equal((await response.json()).code,'CHAT_SHRANK');
  assert.equal(f.writes(),0);assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
});

test('2805-message loading conflict discards only superseded identity-less state, then saves normally',async t=>{
  const f=await fixture(t,2805,{integrity:'room-identity',scene:{counter:7}});
  const reading=f.read();await until(f.started);
  const saving=f.request('save',[{chat_metadata:{scene:{counter:0}}}]);
  await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  f.releaseRead();await reading;
  const response=await saving;
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,saved:false,skipped:true,reason:'LOADING_TRANSIENT_SAVE_SKIPPED'});
  assert.equal(f.warnings.length,0);assert.equal(f.saveRequests(),0);assert.equal(f.writes(),0);
  assert.equal(f.ctx.chat.length,2805);assert.equal(f.ctx.chatMetadata.scene.counter,7);
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  assert.equal(f.events().at(-1).event,'loading-transient-save-skipped');
  assert.equal(f.events().at(-1).transientMetadataDiscarded,true);
  assert.equal(f.events().filter(e=>e.event==='save-ok').length,0);
  const next=[{chat_metadata:f.ctx.chatMetadata},...f.ctx.chat,{mes:'next message'}];
  f.ctx.chat=next.slice(1);
  assert.equal((await f.request('save',next)).status,200);assert.equal(f.writes(),1);
});

for(const identity of ['room-identity','wrong-room',null]) {
  test('loading metadata change with supplied identity remains blocked: '+identity,async t=>{
    const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:7}});
    const reading=f.read();await until(f.started);
    const saving=f.request('save',[{chat_metadata:{integrity:identity,scene:{counter:0}}}]);
    await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
    f.releaseRead();await reading;
    assert.equal((await saving).status,409);assert.equal(f.writes(),0);
    assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  });
}

test('an identity-less empty request made after loading still cannot discard changed metadata',async t=>{
  const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:7}});
  const reading=f.read();await until(f.started);f.releaseRead();await reading;await tick();
  const response=await f.request('save',[{chat_metadata:{scene:{counter:0}}}]);
  assert.equal(response.status,409);assert.equal(f.writes(),0);
  assert.equal(f.events().filter(e=>e.event==='loading-transient-save-skipped').length,0);
});

test('missing live metadata cannot acknowledge a discarded initialization snapshot',async t=>{
  const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:7}});
  const reading=f.read();await until(f.started);
  const saving=f.request('save',[{chat_metadata:{scene:{counter:0}}}]);
  await until(()=>f.events().some(e=>e.event==='empty-save-waiting-for-read'));
  f.releaseRead();await reading;delete f.ctx.chatMetadata;
  assert.equal((await saving).status,409);assert.equal(f.writes(),0);
});

test('a streamed request inspected after hydration stays bound to its dispatch-time read',async t=>{
  const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:7}});
  const reading=f.read();await until(f.started);
  let finishBody;
  const stream=new ReadableStream({start(controller){finishBody=()=>{
    controller.enqueue(new TextEncoder().encode(JSON.stringify({avatar_url:'test.png',file_name:'room',chat:[{chat_metadata:{scene:{counter:0}}}]})));
    controller.close();
  };}});
  const saving=window.fetch(new Request('http://chat-safe.test/api/chats/save',{method:'POST',body:stream,duplex:'half'}));
  f.releaseRead();await reading;await tick();finishBody();
  const response=await saving;
  assert.equal((await response.json()).reason,'LOADING_TRANSIENT_SAVE_SKIPPED');
  assert.equal(f.writes(),0);assert.equal(f.saveRequests(),0);
  const start=f.events().find(e=>e.event==='save-start');
  assert.equal(start.dispatchMessageCount,0);assert.equal(start.currentMessageCount,3);
});

test('a newer read cannot authorize an older streamed empty snapshot',async t=>{
  const f=await fixture(t,3,{integrity:'room-identity',scene:{counter:7}});
  const reading=f.read();await until(f.started);
  let finishBody;
  const stream=new ReadableStream({start(controller){finishBody=()=>{
    controller.enqueue(new TextEncoder().encode(JSON.stringify({avatar_url:'test.png',file_name:'room',chat:[{chat_metadata:{scene:{counter:0}}}]})));
    controller.close();
  };}});
  const saving=window.fetch(new Request('http://chat-safe.test/api/chats/save',{method:'POST',body:stream,duplex:'half'}));
  f.releaseRead();await reading;await tick();await f.read();await tick();finishBody();
  assert.equal((await saving).status,409);assert.equal(f.writes(),0);
  assert.equal(f.events().filter(e=>e.event==='loading-transient-save-skipped').length,0);
});
