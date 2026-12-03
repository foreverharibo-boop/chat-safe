const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {chromium} = require('playwright');
const {createProtection,targetFor,VERSION} = require('../server-plugin/core.cjs');
let browser;
test.before(async()=>{browser=await chromium.launch({executablePath:process.env.POPUP_CHROMIUM || undefined,args:['--no-sandbox']});});
test.after(async()=>{await browser?.close();});
const makeChat=n=>[{chat_metadata:{integrity:'same-room'}},...Array.from({length:n},(_,i)=>({mes:'message '+i,name:'char',is_user:false,send_date:String(i)}))];
async function fixture(t,{companion=true}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'chat-safe-browser-'));
  const directories={chats:path.join(root,'chats'),groupChats:path.join(root,'group'),backups:path.join(root,'backups')};
  Object.values(directories).forEach(p=>fs.mkdirSync(p));
  const user={directories,profile:{handle:'alice'}}, body={avatar_url:'char.png',file_name:'room'};
  const target=targetFor({user,body},'/save');fs.mkdirSync(path.dirname(target.filename));
  const write=data=>fs.writeFileSync(target.filename,data.map(m=>JSON.stringify(m)).join('\n'));
  write(makeChat(5));
  const protection=createProtection(); let forcedRead=null, saveCalls=0, readBarrier=null;
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/') {res.setHeader('Content-Type','text/html');return res.end('<div id="extensions_settings"></div><div id="chat"></div><div id="snapshots"></div>');}
    if(req.url.startsWith('/extension/')) {
      const file=path.basename(req.url);res.setHeader('Content-Type','text/javascript');
      return res.end(fs.readFileSync(path.join(__dirname,'..',file)));
    }
    let raw='';for await(const chunk of req)raw+=chunk;req.body=raw?JSON.parse(raw):{};req.user=user;
    res.status=function(n){this.statusCode=n;return this;};res.type=function(type){this.setHeader('Content-Type',type);return this;};
    res.send=function(body){if(typeof body==='object'){this.setHeader('Content-Type','application/json');this.end(JSON.stringify(body));}else this.end(body);return this;};res.json=res.send;
    if(req.url==='/api/plugins/chat-safe/status')return companion?res.json({version:VERSION,active:true,identityDiagnostics:true}):res.status(404).send('missing');
    if(req.url==='/api/plugins/chat-safe/snapshots')return protection.list(req,res);
    if(req.url==='/api/plugins/chat-safe/download')return protection.download(req,res);
    if(req.url==='/api/chats/get' && forcedRead) return res.status(forcedRead.status).send(forcedRead.data);
    if(req.url==='/api/chats/get') {
      if(readBarrier)await readBarrier;
      if(companion)return protection.wrap('/get',()=>{})(req,res,()=>{});
      return res.json(fs.readFileSync(target.filename,'utf8').split('\n').map(JSON.parse));
    }
    if(req.url==='/api/chats/save') {
      saveCalls++;
      const original=async(req,res)=>{await new Promise(r=>setTimeout(r,2));write(req.body.chat);res.json({ok:true});};
      return companion?protection.wrap('/save',original)(req,res,()=>{}):original(req,res);
    }
    res.status(404).send('not found');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const context=await browser.newContext({acceptDownloads:true});
  async function page() {
    const page=await context.newPage();await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async()=>{
      window.ctx={chat:[],characterId:0,characters:[{avatar:'char.png'}],getCurrentChatId:()=> 'room',getRequestHeaders:()=>({'Content-Type':'application/json'}),extensionSettings:{},saveSettingsDebounced(){},eventTypes:{CHAT_CHANGED:'changed'},eventSource:{on(){},off(){}}};
      window.SillyTavern={getContext:()=>window.ctx};window.jQuery=fn=>fn();window.warnings=[];window.toastr={warning(...args){warnings.push(args);},info(){}};
      window.extension=await import('/extension/index.js');
      window.read=async()=>{const r=await fetch('/api/chats/get',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({avatar_url:'char.png',file_name:'room'})});const data=await r.json();if(r.ok){ctx.chat=data.slice(1);ctx.chatMetadata=data[0]?.chat_metadata;}return {status:r.status,data};};
      window.save=async(data)=>{ctx.chat=data.slice(1);const r=await fetch(new Request(location.origin+'/api/chats/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({avatar_url:'char.png',file_name:'room',chat:data})}));return {status:r.status,data:await r.json()};};
    });
    return page;
  }
  t.after(async()=>{await context.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});});
  return {page,write,target,server,context,setRead(value){forcedRead=value;},holdRead(){let release;readBarrier=new Promise(r=>release=r);return()=>{readBarrier=null;release();};},get saveCalls(){return saveCalls;}};
}
test('browser-to-server greeting reset is blocked; explicit matching deletion can be approved once',async t=>{
  const f=await fixture(t);const p=await f.page();await p.evaluate(()=>read());
  const result=await p.evaluate(data=>save(data),makeChat(1));assert.equal(result.status,409);assert.equal(result.data.code,'CHAT_SHRANK');
  await p.waitForFunction(()=>!document.getElementById('chat-safe-approve').hidden);
  assert.equal(fs.readFileSync(f.target.filename,'utf8').split('\n').length,6);
  p.once('dialog',dialog=>dialog.accept());await p.click('#chat-safe-approve');
  await p.waitForFunction(()=>document.getElementById('chat-safe-approve').hidden);
  assert.equal(fs.readFileSync(f.target.filename,'utf8').split('\n').length,2);
});
test('two browser tabs cannot overwrite each other; background reads do not refresh stale revision',async t=>{
  const f=await fixture(t);const a=await f.page(),b=await f.page();await a.evaluate(()=>read());await b.evaluate(()=>read());
  assert.equal((await a.evaluate(data=>save(data),makeChat(6))).status,200);
  // This read deliberately does not replace b's on-screen chat.
  await b.evaluate(async()=>{const r=await fetch('/api/chats/get',{method:'POST',body:JSON.stringify({avatar_url:'char.png',file_name:'room'})});await r.json();});
  const stale=makeChat(6);stale.at(-1).mes='stale tab answer';
  assert.equal((await b.evaluate(data=>save(data),stale)).data.code,'STALE_CHAT');
  assert.equal(JSON.parse(fs.readFileSync(f.target.filename,'utf8').split('\n').at(-1)).mes,'message 5');
});
test('read error cannot become a successful greeting save, even without companion',async t=>{
  const f=await fixture(t,{companion:false});const p=await f.page();await p.evaluate(()=>read());
  f.setRead({status:500,data:{error:'broken'}});await p.evaluate(()=>read());
  assert.equal((await p.evaluate(data=>save(data),makeChat(1))).data.code,'READ_FAILED');assert.equal(f.saveCalls,0);
  f.setRead(null);await p.evaluate(()=>read());
  assert.equal((await p.evaluate(data=>save(data),makeChat(6))).status,200);
});
test('empty legacy response and invalid JSON cannot clear an observed populated chat',async t=>{
  const f=await fixture(t,{companion:false});const p=await f.page();await p.evaluate(()=>read());
  for(const data of [{},[], 'not json']) {
    f.setRead({status:200,data});
    assert.equal(await p.evaluate(async()=>{try{await read();return false;}catch{return true;}}),true);
    assert.equal((await p.evaluate(value=>save(value),makeChat(1))).data.code,'READ_FAILED');
  }
  assert.equal(f.saveCalls,0);
});
test('stale pending approval cannot replay after chat contents change',async t=>{
  const f=await fixture(t);const p=await f.page();await p.evaluate(()=>read());await p.evaluate(data=>save(data),makeChat(1));
  await p.evaluate(()=>{ctx.chat[0].mes='changed after block';});
  await p.click('#chat-safe-approve');
  await p.waitForFunction(()=>document.getElementById('chat-safe-last-message').textContent.includes('再') || document.getElementById('chat-safe-last-message').textContent.includes('재전송'));
  assert.equal(fs.readFileSync(f.target.filename,'utf8').split('\n').length,6);
});
test('recovery panel downloads exact preserved JSONL and missing server status is explicit',async t=>{
  const f=await fixture(t);const p=await f.page();const original=fs.readFileSync(f.target.filename,'utf8');await p.evaluate(()=>read());
  await p.click('#chat-safe-backups');await p.waitForFunction(()=>document.getElementById('chat-safe-snapshots').textContent.includes('아직 없습니다'));
  assert.equal((await p.evaluate(data=>save(data),makeChat(6))).status,200);
  await p.click('#chat-safe-backups');await p.waitForSelector('#chat-safe-snapshots button');
  const event=p.waitForEvent('download');await p.click('#chat-safe-snapshots button');const download=await event;
  assert.equal(fs.readFileSync(await download.path(),'utf8'),original);
  const f2=await fixture(t,{companion:false});const p2=await f2.page();
  await p2.waitForFunction(()=>document.getElementById('chat-safe-server-status').textContent.includes('미연결'));
});

test('browser loading conflict retains all 2805 messages, emits no warning and later saves normally',async t=>{
  const f=await fixture(t),chat=makeChat(2805);chat[0].chat_metadata.scene={counter:7};f.write(chat);
  const original=fs.readFileSync(f.target.filename,'utf8');const release=f.holdRead();const p=await f.page();
  await p.evaluate(()=>{window.loading=read();});
  await p.waitForFunction(()=>JSON.parse(window.__chatSafeStorage.diagnosticReport()).events.some(e=>e.event==='read-start'));
  await p.evaluate(()=>{window.emptySave=fetch('/api/chats/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({avatar_url:'char.png',file_name:'room',chat:[{chat_metadata:{scene:{counter:0}}}]})}).then(async r=>({status:r.status,body:await r.json()}));});
  await p.waitForFunction(()=>JSON.parse(window.__chatSafeStorage.diagnosticReport()).events.some(e=>e.event==='empty-save-waiting-for-read'));
  assert.equal(f.saveCalls,0);release();
  const result=await p.evaluate(async()=>{await loading;return await emptySave;});
  assert.equal(result.status,200);assert.equal(result.body.reason,'LOADING_TRANSIENT_SAVE_SKIPPED');assert.equal(result.body.saved,false);
  assert.equal(f.saveCalls,0);assert.equal(fs.readFileSync(f.target.filename,'utf8'),original);
  assert.deepEqual(await p.evaluate(()=>({count:ctx.chat.length,counter:ctx.chatMetadata.scene.counter,warnings:warnings.length})),{count:2805,counter:7,warnings:0});
  const next=[...chat,{mes:'next reply',name:'char',is_user:false}];
  assert.equal((await p.evaluate(value=>save(value),next)).status,200);assert.equal(f.saveCalls,1);
  assert.deepEqual(fs.readFileSync(f.target.filename,'utf8').split('\n').map(JSON.parse),next);
});
test('real module disable/re-enable restores fetch chain and normal save still works',async t=>{
  const f=await fixture(t);const p=await f.page();await p.evaluate(()=>{extension.dispose();extension.init();});
  await p.evaluate(()=>read());assert.equal((await p.evaluate(data=>save(data),makeChat(6))).status,200);
});
test('settings expose readable identity diagnostics and copy only the sanitized report',async t=>{
  const f=await fixture(t);const p=await f.page();await p.evaluate(()=>read());
  const missing=makeChat(5);delete missing[0].chat_metadata.integrity;
  assert.equal((await p.evaluate(data=>save(data),missing)).data.code,'CHAT_ID_MISMATCH');
  await p.click('#chat-safe-diagnostics summary');
  await p.waitForFunction(()=>document.getElementById('chat-safe-diagnostic-summary').textContent.includes('저장 요청에 방 식별값이 없습니다'));
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedDiagnostic=text;}}}));
  await p.click('#chat-safe-copy-log');
  const copied=await p.evaluate(()=>window.copiedDiagnostic);
  assert.equal(JSON.parse(copied).lastFailure.error.serverDiagnostic.identityComparison,'incoming-missing');
  for(const secret of ['same-room','message 0','char.png']) assert.ok(!copied.includes(secret));
  // HTTP/WebView fallback selects the same report for manual copy if clipboard APIs fail.
  await p.evaluate(()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('unavailable');}}});document.execCommand=()=>false;});
  await p.click('#chat-safe-copy-log');
  await p.waitForFunction(()=>document.getElementById('chat-safe-copy-status').textContent.includes('길게 눌러'));
  const selection=await p.locator('#chat-safe-diagnostic-output').evaluate(el=>({start:el.selectionStart,end:el.selectionEnd,length:el.value.length}));
  assert.deepEqual(selection,{start:0,end:selection.length,length:selection.length});
});
