const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createProtection, targetFor} = require('../server-plugin/core.cjs');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function until(fn) { for(let i=0;i<200;i++){if(fn())return;await tick();}throw Error('condition not reached'); }
async function fixture(t, count=2799) {
  const {installStorageGuard}=await import('../storage-guard.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chat-safe-loading-'));
  const directories={chats:path.join(root,'chats'),groupChats:path.join(root,'groups'),backups:path.join(root,'backups')};
  Object.values(directories).forEach(p=>fs.mkdirSync(p));
  const user={directories,profile:{handle:'test'}};
  const body={avatar_url:'test.png',file_name:'room'};
  const original=[{chat_metadata:{integrity:'room-identity'}},...Array.from({length:count},(_,i)=>({mes:'message '+i,name:'character',is_user:false}))];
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
  const read=async()=>{const result=await request('get');if(!result.ok)return result;const data=await result.json();ctx.chat=data.slice(1);return result;};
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
test('ordinary empty saves and nonempty/metadata-bearing loading saves retain server rejection',async t=>{
  const f=await fixture(t,3);
  assert.equal((await f.request('save',empty())).status,409);
  const reading=f.read();await until(f.started);
  for(const payload of [[{chat_metadata:{note:'important edit'}}],[{chat_metadata:{integrity:'room-identity'}}],[{chat_metadata:{}},{mes:'actual new text'}]]){
    assert.equal((await f.request('save',payload)).status,409);
  }
  assert.equal(f.events().filter(e=>e.event==='loading-empty-save-skipped').length,0);
  assert.equal(f.writes(),0);assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.bytes);
  f.releaseRead();await reading;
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
