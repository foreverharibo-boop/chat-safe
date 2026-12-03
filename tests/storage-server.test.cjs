const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProtection, targetFor, revision, snapshot, load } = require('../server-plugin/core.cjs');
const header = () => ({ user_name: 'user', character_name: 'char', chat_metadata: { integrity: 'room-a' } });
const chat = n => [header(), ...Array.from({length:n}, (_,i) => ({mes:'message '+i, name:i%2 ? 'user':'char', is_user:!!(i%2), send_date: String(i), extra:{}}))];
function fixture(t, group = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-safe-test-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const dirs = { chats: path.join(root,'chats'), groupChats: path.join(root,'group chats'), backups:path.join(root,'backups') };
  Object.values(dirs).forEach(dir => fs.mkdirSync(dir));
  const user = {directories:dirs, profile:{handle:'alice'}};
  const protection = createProtection();
  const op = group ? '/group/save' : '/save';
  const body = group ? {id:'group-room'} : {avatar_url:'그남.png', file_name:'대화 A'};
  const target = targetFor({user,body},op);
  fs.mkdirSync(path.dirname(target.filename),{recursive:true});
  const data = n => group ? chat(n).slice(1) : chat(n);
  const write = value => fs.writeFileSync(target.filename, JSON.stringify(value[0]) + value.slice(1).map(m => '\n'+JSON.stringify(m)).join(''));
  function response() {
    return {statusCode:200, headers:{}, setHeader(k,v){this.headers[k.toLowerCase()]=v;}, status(n){this.statusCode=n;return this;}, json(body){this.body=body; return this;}, send(body){this.body=body;return this;}, type(){return this;}};
  }
  async function request(operation, value, headers = {}, extra = {}, original) {
    const req = {user, body:{...body,...extra,...(value ? {chat:value}: {})},headers};
    const res = response();
    const defaultHandler = async (req,res) => {
      // Model the awaited integrity check in ST's real handler.
      await new Promise(resolve => setTimeout(resolve,2));
      if(operation.endsWith('/save')) { const dest=targetFor(req,operation); fs.writeFileSync(dest.filename,req.body.chat.map(m=>JSON.stringify(m)).join('\n')); }
      else if (operation.endsWith('/delete')) fs.unlinkSync(targetFor(req,operation).filename);
      res.json({ok:true});
    };
    await protection.wrap(operation, original || defaultHandler)(req,res,()=>{throw new Error('unexpected next');});
    return res;
  }
  return { root, dirs, user, protection, op, body, target, data, write, request, response };
}
test('first-greeting reset is blocked even with force:true; original bytes and recovery copy survive', async t => {
  const f=fixture(t); f.write(f.data(100)); const raw=fs.readFileSync(f.target.filename,'utf8');
  const result=await f.request('/save',f.data(1),{}, {force:true});
  assert.equal(result.statusCode,409); assert.equal(result.body.code,'CHAT_SHRANK');
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),raw);
  const backups=fs.readdirSync(path.join(f.dirs.backups,'chat-safe',f.target.key));
  assert.equal(backups.length,1); assert.equal(fs.readFileSync(path.join(f.dirs.backups,'chat-safe',f.target.key,backups[0]),'utf8'),raw);
});
test('header-only reset, empty group and one-message shrink cannot silently overwrite', async t => {
  for(const group of [false,true]) {
    const f=fixture(t,group); f.write(f.data(2));
    assert.equal((await f.request(f.op,f.data(0))).body.code,'CHAT_SHRANK');
    assert.equal((await f.request(f.op,f.data(1))).body.code,'CHAT_SHRANK');
    assert.equal(load(f.target).chat.length,group ? 2:3);
  }
});
test('unparseable, truncated and zero-byte existing files fail reads AND saves without replacing bytes', async t => {
  for(const corrupt of ['', '{broken', JSON.stringify(header())+'\n{"mes":', JSON.stringify(header())+'\n\n{"mes":"good"}']) {
    const f=fixture(t); fs.writeFileSync(f.target.filename,corrupt);
    assert.equal((await f.request('/get')).body.code,'READ_FAILED');
    assert.equal((await f.request('/save',f.data(1))).body.code,'READ_FAILED');
    assert.equal(fs.readFileSync(f.target.filename,'utf8'),corrupt);
  }
});
test('IO failures and a missing file after failed read remain poisoned until a valid read', async t => {
  const f=fixture(t); fs.mkdirSync(f.target.filename);
  assert.equal((await f.request('/get')).body.code,'READ_FAILED');
  fs.rmdirSync(f.target.filename);
  assert.deepEqual((await f.request('/get')).body,[]);
  assert.equal((await f.request('/save',f.data(1))).body.code,'READ_FAILED');
  f.write(f.data(3)); assert.equal((await f.request('/get')).statusCode,200);
  assert.equal((await f.request('/save',f.data(4))).statusCode,200);
});
test('genuine new rooms, BOM and legacy headers load without erasing legacy bytes', async t => {
  const f=fixture(t);
  assert.deepEqual((await f.request('/get')).body,[]);
  assert.equal((await f.request('/save',f.data(1),{'x-chat-safe-revision':'missing'})).statusCode,200);
  const raw='\uFEFF'+JSON.stringify({user_name:'u'})+'\r\n'+JSON.stringify({mes:'legacy'})+'\r\n';
  fs.writeFileSync(f.target.filename,raw);
  const result=await f.request('/get'); assert.equal(result.statusCode,200); assert.equal(result.body[1].mes,'legacy');
  assert.equal(fs.readFileSync(f.target.filename,'utf8'),raw);
});
test('normal append, message edit, swipe and metadata-only saves work and keep pre-write snapshots', async t => {
  const f=fixture(t); let value=f.data(4); f.write(value);
  let expected=revision(value);
  value=f.data(5);
  assert.equal((await f.request('/save',value,{'x-chat-safe-revision':expected})).statusCode,200);
  expected=revision(value); value=structuredClone(value); value[2].mes='edited';
  assert.equal((await f.request('/save',value,{'x-chat-safe-revision':expected})).statusCode,200);
  expected=revision(value); value=structuredClone(value); value.at(-1).swipes=['one','two'];value.at(-1).swipe_id=1;value.at(-1).mes='two';
  assert.equal((await f.request('/save',value,{'x-chat-safe-revision':expected})).statusCode,200);
  expected=revision(value); const metadata=structuredClone(value);metadata[0].chat_metadata.note='memory';metadata[1].extra.translation='translation';f.write(metadata);
  assert.equal(revision(metadata),expected);
  assert.equal((await f.request('/save',value,{'x-chat-safe-revision':expected})).statusCode,200);
});
test('old tabs cannot overwrite new messages; concurrent same-revision writers serialize and one loses safely', async t => {
  const f=fixture(t); const initial=f.data(5);f.write(initial);
  const headers={'x-chat-safe-revision':revision(initial)};
  const a=f.data(6),b=f.data(6);b.at(-1).mes='other tab';
  const results=await Promise.all([f.request('/save',a,headers),f.request('/save',b,headers)]);
  assert.deepEqual(results.map(r=>r.statusCode),[200,409]); assert.equal(results[1].body.code,'STALE_CHAT');
  assert.deepEqual(load(f.target).chat,a);
});
test('cross-chat identity mismatches remain blocked even when force is set', async t => {
  const f=fixture(t);f.write(f.data(5));const wrong=f.data(5);wrong[0].chat_metadata.integrity='room-b';
  assert.equal((await f.request('/save',wrong,{}, {force:true})).body.code,'CHAT_ID_MISMATCH');
});
test('identity diagnostics distinguish missing, changed and invalid values without exposing chat data', async t => {
  for (const [identity, reason] of [[undefined, 'incoming-missing'], ['private-other-id', 'different'], [123, 'invalid-type']]) {
    const f=fixture(t); const original=f.data(5); original[0].chat_metadata.integrity='private-original-id';
    original[1].mes='PRIVATE CHAT TEXT'; f.write(original); const raw=load(f.target).raw;
    const incoming=structuredClone(original);
    if(identity===undefined) delete incoming[0].chat_metadata.integrity;
    else incoming[0].chat_metadata.integrity=identity;
    const result=await f.request('/save',incoming,{'x-chat-safe-revision':revision(original),'x-chat-safe-client':'1'}, {force:true});
    assert.equal(result.statusCode,409); assert.equal(result.body.code,'CHAT_ID_MISMATCH');
    const diagnostic=result.body.diagnostic;
    assert.equal(diagnostic.identityComparison,reason);
    assert.equal(diagnostic.contentMatchesStored,true);
    assert.equal(diagnostic.expectedRevisionMatchesStored,true);
    assert.equal(diagnostic.storedMessageCount,5); assert.equal(diagnostic.incomingMessageCount,5);
    for(const secret of ['private-original-id','private-other-id','PRIVATE CHAT TEXT',f.body.file_name,f.body.avatar_url]) assert.ok(!JSON.stringify(result.body).includes(secret));
    assert.equal(load(f.target).raw,raw);
    incoming[1].mes='different message';
    assert.equal((await f.request('/save',incoming)).body.diagnostic.contentMatchesStored,false);
    // Logging does not prevent a subsequent normal save with the correct identity.
    assert.equal((await f.request('/save',original)).statusCode,200);
  }
});
test('client without a loaded revision must reload existing chat, but legacy callers retain reset protection', async t => {
  const f=fixture(t);f.write(f.data(5));
  assert.equal((await f.request('/save',f.data(6),{'x-chat-safe-client':'1'})).body.code,'RELOAD_REQUIRED');
  assert.equal((await f.request('/save',f.data(1))).body.code,'CHAT_SHRANK');
});
test('reduction approval is single-use and bound to user, target, old bytes AND exact new content', async t => {
  const f=fixture(t); const original=f.data(10);f.write(original);
  const smaller=f.data(3);const blocked=await f.request('/save',smaller);const token=blocked.body.approval;
  const headers={'x-chat-safe-approval':token};
  assert.equal((await f.request('/save',f.data(2),headers)).body.code,'CHAT_SHRANK');
  assert.equal((await f.request('/save',smaller,headers)).statusCode,200);
  f.write(original);assert.equal((await f.request('/save',smaller,headers)).body.code,'CHAT_SHRANK');
});
test('backup failure blocks writes; a corrupted existing backup also fails closed', async t => {
  const f=fixture(t);f.write(f.data(5));const old=load(f.target);
  fs.writeFileSync(path.join(f.dirs.backups,'chat-safe'),'not a directory');
  assert.equal((await f.request('/save',f.data(6))).body.code,'BACKUP_FAILED');assert.equal(load(f.target).raw,old.raw);
  fs.unlinkSync(path.join(f.dirs.backups,'chat-safe'));const id=snapshot(f.target,old.raw);
  fs.writeFileSync(path.join(f.dirs.backups,'chat-safe',f.target.key,id+'.jsonl'),'corrupt');
  assert.equal((await f.request('/save',f.data(6))).body.code,'BACKUP_FAILED');assert.equal(load(f.target).raw,old.raw);
});
test('file deletion preserves exact recovery bytes and snapshots are scoped by account and chat', async t => {
  const f=fixture(t);f.write(f.data(3));const raw=load(f.target).raw;
  assert.equal((await f.request('/delete',null,{}, {chatfile:f.body.file_name+'.jsonl'})).statusCode,200);
  assert.equal(fs.existsSync(f.target.filename),false);
  const res=f.response();f.protection.list({user:f.user,body:f.body},res);
  assert.equal(res.body.total,1);const id=res.body.snapshots[0].id;
  const download=f.response();f.protection.download({user:f.user,body:{...f.body,snapshot:id}},download);assert.equal(download.body,raw);
  const other=fixture(t);const denied=other.response();other.protection.download({user:other.user,body:{...other.body,snapshot:id}},denied);assert.equal(denied.statusCode,503);
});
test('path traversal, symlinks and unauthenticated access are rejected', async t => {
  const f=fixture(t);
  assert.equal((await f.request('/save',f.data(2),{}, {file_name:'../escape'})).statusCode,400);
  assert.equal((await f.request('/save',f.data(2),{}, {avatar_url:'../escape.png'})).statusCode,400);
  const outside=path.join(f.root,'outside');fs.writeFileSync(outside,'untouched');fs.symlinkSync(outside,f.target.filename);
  assert.equal((await f.request('/save',f.data(2))).statusCode,400);assert.equal(fs.readFileSync(outside,'utf8'),'untouched');
  const denied=f.response();await f.protection.wrap('/get',()=>{})({body:f.body},denied,()=>{});assert.equal(denied.statusCode,401);
});
test('rename cannot race a write to its destination', async t => {
  const f=fixture(t);f.write(f.data(3)); const dest=path.join(path.dirname(f.target.filename),'destination.jsonl');
  const renamed=f.request('/rename',null,{}, {original_file:f.body.file_name+'.jsonl',renamed_file:'destination.jsonl'},async(req,res)=>{await new Promise(r=>setTimeout(r,20));fs.renameSync(f.target.filename,dest);res.json({ok:true});});
  const writing=f.request('/save',f.data(1),{}, {file_name:'destination'});
  const results=await Promise.all([renamed,writing]);
  assert.deepEqual(results.map(r=>r.statusCode),[200,409]);
  assert.equal(JSON.parse(fs.readFileSync(dest,'utf8').split('\n')[3]).mes,'message 2');
});
