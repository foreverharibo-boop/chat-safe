// Run against an installed, disposable SillyTavern checkout, never a live user server.
// node tests/st-integration.cjs /path/to/disposable/SillyTavern
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createRequire}=require('node:module');
const {pathToFileURL}=require('node:url');
const {install}=require('../scripts/install-server.cjs');
const {VERSION}=require('../server-plugin/core.cjs');
async function main(){
  const root=path.resolve(process.argv[2]);
  if(fs.existsSync(path.join(root,'config.yaml')))throw new Error('Use a disposable ST checkout without config.yaml.');
  const config='# Integration test only\nenableServerPlugins: false\nenableServerPluginsAutoUpdate: false\nbackups:\n  chat:\n    enabled: true\n    throttleInterval: 1\n';
  fs.writeFileSync(path.join(root,'config.yaml'),config);
  const requireST=createRequire(path.join(root,'package.json'));
  const yaml=requireST('yaml'),express=requireST('express');
  install(root);
  assert.equal(yaml.parse(fs.readFileSync(path.join(root,'config.yaml'),'utf8')).enableServerPlugins,true);
  assert.equal(fs.readFileSync(path.join(root,fs.readdirSync(root).find(n=>n.startsWith('config.yaml.chat-safe-backup-'))),'utf8'),config);
  // An update replaces only managed plugin code, preserving unrelated configuration.
  install(root);assert.equal(yaml.parse(fs.readFileSync(path.join(root,'config.yaml'),'utf8')).enableServerPluginsAutoUpdate,false);
  console.log('PASS installer: enable, exact config backup, managed update');
  process.chdir(root);
  const util=await import(pathToFileURL(path.join(root,'src/util.js')).href);util.setConfigFilePath(path.join(root,'config.yaml'));
  const {router:chats}=await import(pathToFileURL(path.join(root,'src/endpoints/chats.js')).href);
  const {loadPlugins}=await import(pathToFileURL(path.join(root,'src/plugin-loader.js')).href);
  const userRoot=fs.mkdtempSync(path.join(os.tmpdir(),'chat-safe-real-st-'));
  const directories={chats:path.join(userRoot,'chats'),groupChats:path.join(userRoot,'group chats'),backups:path.join(userRoot,'backups')};
  Object.values(directories).forEach(p=>fs.mkdirSync(p));fs.mkdirSync(path.join(directories.chats,'Character'));
  const user={profile:{handle:'test'},directories};
  const app=express();app.use(express.json());app.use((req,res,next)=>{req.user=user;next();});app.use('/api/chats',chats);
  const cleanup=await loadPlugins(app,path.join(root,'plugins'));
  const server=await new Promise(resolve=>{const server=app.listen(0,'127.0.0.1',()=>resolve(server));});
  const base=`http://127.0.0.1:${server.address().port}`;
  const file=path.join(directories.chats,'Character','room.jsonl');
  const header={chat_metadata:{integrity:'integrity-a'},user_name:'user',character_name:'Character'};
  const chat=n=>[header,...Array.from({length:n},(_,i)=>({mes:'message '+i,is_user:!!(i%2),name:'Character'}))];
  const body={avatar_url:'Character.png',file_name:'room'};
  const post=async(route,data,headers={})=>{const response=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});return{status:response.status,body:await response.json(),revision:response.headers.get('x-chat-safe-revision')};};
  try{
    const status=await(await fetch(base+'/api/plugins/chat-safe/status')).json();assert.equal(status.active,true);assert.equal(status.version,VERSION);
    const initial=await post('/api/chats/save',{...body,chat:chat(8)});assert.equal(initial.status,200);
    const before=fs.readFileSync(file,'utf8');
    const reset=await post('/api/chats/save',{...body,chat:chat(1),force:true});assert.equal(reset.status,409);assert.equal(fs.readFileSync(file,'utf8'),before);
    console.log('PASS real ST plugin loader + routes: greeting reset and force bypass blocked');
    const read=await post('/api/chats/get',body);assert.equal(read.status,200);
    const append=await post('/api/chats/save',{...body,chat:chat(9)},{'X-Chat-Safe-Revision':read.revision});assert.equal(append.status,200);
    const stale=await post('/api/chats/save',{...body,chat:chat(8)},{'X-Chat-Safe-Revision':read.revision});assert.equal(stale.body.code,'STALE_CHAT');
    await post('/api/chats/get',body);
    console.log('PASS real ST persistence: normal save and stale save rejection');
    fs.writeFileSync(file,'corrupt header');
    assert.equal((await post('/api/chats/get',body)).status,503);
    assert.equal((await post('/api/chats/save',{...body,chat:chat(1)})).status,503);assert.equal(fs.readFileSync(file,'utf8'),'corrupt header');
    console.log('PASS real ST read error: invalid file never becomes an empty success');
    fs.writeFileSync(file,before);await post('/api/chats/get',body);
    const reduction=await post('/api/chats/save',{...body,chat:chat(3)});
    const approved=await post('/api/chats/save',{...body,chat:chat(3)},{'X-Chat-Safe-Approval':reduction.body.approval});assert.equal(approved.status,200);
    // Reads no longer snapshot the nine-message state. All mutations above
    // share the same eight-message original, so its recovery copy is deduped.
    const snapshots=await post('/api/plugins/chat-safe/snapshots',body);assert.equal(snapshots.body.total,1);
    const id=snapshots.body.snapshots.find(e=>e.bytes===Buffer.byteLength(before)).id;
    const downloaded=await fetch(base+'/api/plugins/chat-safe/download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,snapshot:id})});assert.equal(await downloaded.text(),before);
    console.log('PASS real ST recovery: explicit deletion approval and exact original download');
    assert.equal((await post('/api/chats/group/save',{id:'g',chat:chat(4).slice(1)})).status,200);
    assert.equal((await post('/api/chats/group/save',{id:'g',chat:[]})).status,409);
    console.log('PASS real ST group chat reset protection');
    await cleanup();assert.equal(chats.stack.find(e=>e.route?.path==='/save').route.stack.at(-1).handle.chatSafe,undefined);
    console.log('PASS real ST shutdown restores original handlers');
  }finally{
    await new Promise(resolve=>server.close(resolve));await new Promise(resolve=>setTimeout(resolve,20));
    fs.rmSync(userRoot,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
