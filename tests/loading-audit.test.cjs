// Regression checks for the 1.1.4 client / 1.1.1 server audit findings.
// These do not claim to reproduce a user's device timing or extensions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProtection, targetFor } = require('../server-plugin/core.cjs');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await tick(); }
  throw Error('condition not reached');
}
const data = () => [{chat_metadata:{integrity:'test-room',setting:{value:'stored'}}},
  ...Array.from({length:2805}, (_, i) => ({mes:`synthetic message ${i}`,name:'test',is_user:false}))];
function serverFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-safe-audit-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const directories = Object.fromEntries(['chats','groupChats','backups'].map(k=>[k,path.join(root,k)]));
  Object.values(directories).forEach(p=>fs.mkdirSync(p));
  const req = {user:{directories,profile:{handle:'test'}},body:{avatar_url:'test.png',file_name:'test'},headers:{}};
  const target = targetFor(req, '/get');
  fs.mkdirSync(path.dirname(target.filename));
  const chat = data(), raw = chat.map(m=>JSON.stringify(m)).join('\n');
  fs.writeFileSync(target.filename, raw);
  const response = trace => ({statusCode:200,headers:{},
    setHeader(k,v){this.headers[k]=v;},status(n){this.statusCode=n;return this;},
    json(body){trace.push('response');this.body=body;return this;}});
  return {req,target,chat,raw,directories,response,protection:createProtection()};
}
test('opening and reopening a healthy file performs no backup IO', async t => {
  const f = serverFixture(t), trace = [];
  const methods = ['readFileSync','writeFileSync','fsyncSync'];
  const originals = Object.fromEntries(methods.map(k=>[k,fs[k]]));
  for (const k of methods) fs[k] = function(...args) {
    trace.push(k === 'readFileSync' ? (args[0] === f.target.filename ? 'read-chat' : 'read-backup') : k);
    return originals[k].apply(this,args);
  };
  let first, second;
  try {
    const res = f.response(trace);
    await f.protection.wrap('/get',()=>assert.fail('read delegate unexpectedly called'))(f.req,res);
    assert.deepEqual(res.body,f.chat);
    first = trace.splice(0);
    assert.deepEqual(first,['read-chat','response']);
    await f.protection.wrap('/get',()=>assert.fail('read delegate unexpectedly called'))(f.req,f.response(trace));
    second = trace.splice(0);
    assert.deepEqual(second,['read-chat','response']);
  } finally { for (const k of methods) fs[k] = originals[k]; }
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.raw);
  t.diagnostic(JSON.stringify({firstOpen:first,reopen:second}));
});
test('backup-path failure permits healthy reads but still blocks a content-changing write', async t => {
  const f = serverFixture(t);
  fs.writeFileSync(path.join(f.directories.backups,'chat-safe'),'blocked backup directory');
  const plain = fs.readFileSync(f.target.filename,'utf8').split('\n').map(JSON.parse);
  assert.equal(plain.length-1,2805);
  const res = f.response([]);
  await f.protection.wrap('/get',()=>assert.fail('read delegate unexpectedly called'))(f.req,res);
  assert.equal(res.statusCode,200);
  assert.deepEqual(res.body,plain);
  const saved=f.response([]);
  await f.protection.wrap('/save',()=>assert.fail('write must be blocked'))(
    {...f.req,body:{...f.req.body,chat:[...plain,{mes:'new message'}]}},saved);
  assert.equal(saved.statusCode,503);
  assert.equal(saved.body.code,'BACKUP_FAILED');
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),f.raw);
});
test('client preserves full payloads and discards the reported pre-hydration conflict without writing', async t => {
  const {installStorageGuard} = await import('../storage-guard.js');
  const previous = {window:global.window,location:global.location};
  const results = [];
  try {
    for (const enabled of [false,true]) {
      const chat = data(), ctx = {chat:[],characters:[{avatar:'test.png'}],characterId:0,getCurrentChatId:()=>'test'};
      const network = [], warnings = [];
      let release, readStarted = false;
      const barrier = new Promise(resolve=>{release=resolve;});
      const native = async (input, init) => {
        const req = new Request(input,init), body = await req.json();
        network.push({op:req.url.endsWith('/get')?'read':'save',body});
        if (req.url.endsWith('/get')) {
          readStarted = true; await barrier;
          return new Response(JSON.stringify(chat),{headers:{'X-Chat-Safe-Revision':'test-revision'}});
        }
        return new Response('{"ok":true}',{headers:{'X-Chat-Safe-Revision':'test-revision'}});
      };
      global.location = {origin:'http://chat-safe.test'};
      global.window = {fetch:native,SillyTavern:{getContext:()=>ctx},toastr:{warning:(...a)=>warnings.push(a)}};
      const api = enabled ? installStorageGuard() : null;
      try {
        const send = (op,value) => window.fetch(`http://chat-safe.test/api/chats/${op}`,{method:'POST',body:JSON.stringify({avatar_url:'test.png',file_name:'test',...(value?{chat:value}:{})})});
        const reading = send('get').then(r=>r.json()).then(value=>{ctx.chat=value.slice(1);ctx.chatMetadata=value[0].chat_metadata;return value;});
        await until(()=>readStarted);
        const empty = [{chat_metadata:{setting:{value:'different'}}}];
        const inputBytes = JSON.stringify(empty);
        const saving = send('save',empty);
        if (api) await until(()=>JSON.parse(api.diagnosticReport()).events.some(e=>e.event==='empty-save-waiting-for-read'));
        else await saving;
        release(); assert.deepEqual(await reading,chat);
        const response = await saving, reply = await response.json();
        assert.equal(JSON.stringify(empty),inputBytes);
        assert.equal(ctx.chat.length,2805);
        if (enabled) {
          assert.equal(response.status,200);
          assert.equal(reply.reason,'LOADING_TRANSIENT_SAVE_SKIPPED');
          assert.equal(reply.saved,false);
          assert.equal(warnings.length,0);
          assert.equal(network.filter(x=>x.op==='save').length,0);
        } else {
          assert.equal(response.status,200);
          assert.deepEqual(network.find(x=>x.op==='save').body.chat,empty);
        }
        const full = structuredClone(chat);
        assert.equal((await send('save',full)).status,200);
        assert.deepEqual(network.at(-1).body.chat,full);
        assert.deepEqual(full,chat);
        results.push({enabled,emptySaveStatus:response.status,loaded:ctx.chat.length,fullPayloadUnchanged:true,warnings:warnings.length});
      } finally { api?.dispose(); }
    }
  } finally { global.window=previous.window;global.location=previous.location; }
  t.diagnostic(JSON.stringify(results));
});
