const test = require('node:test');
const assert = require('node:assert/strict');

test('caller tracing exports only same-origin script paths and source positions',async()=>{
    const {sanitizeCallers}=await import('../diagnostics.js');
    const stack=`Error: PRIVATE MESSAGE
    at guarded (https://PRIVATE-HOST.test/scripts/extensions/third-party/chat-safe/storage-guard.js:80:30)
    at saveChat (https://PRIVATE-HOST.test/script.js?token=PRIVATE-KEY:7451:30)
    at async extension (https://PRIVATE-HOST.test/scripts/extensions/third-party/example/index.js?api_key=PRIVATE-KEY:20:5)
    at other (https://another.test/scripts/extensions/third-party/other/index.js:30:4)
    at local (file:///home/PRIVATE-USER/script.js:40:2)
    at data (https://PRIVATE-HOST.test/data/PRIVATE-CHAT.jsonl:50:4)
    at anonymous (data:text/javascript,PRIVATE-TEXT:10:2)
    at saveChat (https://PRIVATE-HOST.test/script.js:7451:30)`;
    const result=sanitizeCallers(stack,'https://private-host.test');
    assert.deepEqual(result,[{source:'script.js',line:7451,column:30},{source:'scripts/extensions/third-party/example/index.js',line:20,column:5}]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
    const many=Array.from({length:20},(_,i)=>`f@https://private-host.test/scripts/module${i}.js:${i+1}:1`).join('\n');
    assert.equal(sanitizeCallers(many,'https://private-host.test').length,20);
    assert.deepEqual(sanitizeCallers(undefined,'https://private-host.test'),[]);
});

test('deep transport chains retain the caller beyond ten frames and restore the global stack setting',async()=>{
    const vm=require('node:vm');
    const {captureCallers}=await import('../diagnostics.js');
    const before=Object.getOwnPropertyDescriptor(Error,'stackTraceLimit');
    let call=()=>captureCallers('https://chat-safe.test');
    for(let i=0;i<24;i++) call=vm.runInThisContext('(next)=>function transport(){return next();}',{filename:`https://chat-safe.test/scripts/extensions/third-party/wrapper${i}/index.js`})(call);
    call=vm.runInThisContext('(next)=>function saveChat(){return next();}',{filename:'https://chat-safe.test/script.js'})(call);
    const result=call();
    assert.ok(result.some(frame=>frame.source==='script.js'));
    assert.equal(result.filter(frame=>frame.source.includes('/wrapper')).length,24);
    assert.deepEqual(Object.getOwnPropertyDescriptor(Error,'stackTraceLimit'),before);
});

test('dispatch state stays distinct from the later request-inspection state',async()=>{
    const {createDiagnostics}=await import('../diagnostics.js');
    const ctx={chat:[]};let key='room-before';
    const log=createDiagnostics(()=>ctx,()=>key);
    const dispatch=log.captureDispatch();
    ctx.chat=[{mes:'PRIVATE TEXT'}];key='room-after';
    log.start('room-before',false,false,{chat:[{chat_metadata:{}}]},null,dispatch,[]);
    const event=log.report().events.at(-1);
    assert.equal(event.dispatchMessageCount,0);assert.equal(event.currentMessageCount,1);
    assert.equal(event.dispatchRoomMatches,true);assert.equal(event.currentRoomMatches,false);
    assert.ok(event.requestInspectionMilliseconds>=0);
    assert.ok(!JSON.stringify(log.report()).includes('room-before'));
});

test('diagnostic ring is private, ordered, bounded and retains the most recent failure', async () => {
    const { createDiagnostics } = await import('../diagnostics.js');
    const ctx = { chat: [{ mes: 'SECRET TEXT' }] };
    const key = 'SECRET ROOM FILE';
    const log = createDiagnostics(() => ctx, () => key);
    const body = { chat: [{ chat_metadata: { integrity: 'SECRET ID' } }, ...ctx.chat] };
    const read = log.start(key, true, false, {}, undefined);
    const early = log.start(key, false, false, body, undefined);
    log.parsed(read, body.chat, 1);
    const missing = log.start(key, false, false, { chat: [{ chat_metadata: {} }, ...ctx.chat] }, { count: 1, revision: 'SECRET REVISION' });
    log.failed(missing, 'CHAT_ID_MISMATCH', 409, { identityComparison: 'incoming-missing', storedIdentity: 'present', incomingIdentity: 'missing', storedMessageCount: 1, incomingMessageCount: 1, contentMatchesStored: true, secret: 'SECRET API KEY', message: 'SECRET TEXT' });
    for (let i = 0; i < 130; i++) log.saved(early);
    const report = log.report({ active: true, version: '1.1.1', identityDiagnostics: true });
    assert.equal(report.events.length, 100);
    assert.equal(report.lastFailure.error.code, 'CHAT_ID_MISMATCH');
    assert.equal(report.lastFailure.error.serverDiagnostic.identityComparison, 'incoming-missing');
    const starts = report.lastFailure.events.filter(e => e.event === 'save-start');
    assert.equal(starts[0].readsInFlight, 1);
    assert.equal(starts[1].readsInFlight, 0);
    assert.equal(starts[1].identityComparedWithLastRead, 'incoming-missing');
    assert.equal(starts[1].lastReadRequest, read.id);
    assert.ok(report.events.every((e, i, arr) => !i || e.sequence > arr[i - 1].sequence));
    assert.ok(!JSON.stringify(report).includes('SECRET'));
});

test('identity comparisons reflect the last read even when the caller mutates its returned header', async () => {
    const { createDiagnostics } = await import('../diagnostics.js');
    const log = createDiagnostics(() => ({ chat: [] }), () => 'A');
    const data = [{ chat_metadata: { integrity: 'original' } }, { mes: 'text' }];
    log.parsed(log.start('A', true, false, {}, null), data, 1);
    data[0].chat_metadata.integrity = 'changed';
    log.start('A', false, false, { chat: data }, null);
    assert.equal(log.report().events.at(-1).identityComparedWithLastRead, 'different');
    log.start('B', false, false, { chat: data }, null);
    assert.equal(log.report().events.at(-1).identityComparedWithLastRead, 'no-read-observed');
    assert.equal(log.report().events.at(-1).currentRoomMatches, false);
    log.start('G', false, true, { chat: [{ mes: 'text' }] }, null);
    assert.equal(log.report().events.at(-1).identityComparedWithLastRead, 'not-applicable');
});

test('actual fetch guard records failed and successful operations without changing requests', async t => {
    const { installStorageGuard } = await import('../storage-guard.js');
    const previousWindow = global.window, previousLocation = global.location;
    const body = { avatar_url: 'PRIVATE CHARACTER.png', file_name: 'PRIVATE ROOM' };
    const data = [{ chat_metadata: { integrity: 'PRIVATE ID' } }, { mes: 'PRIVATE TEXT' }];
    const ctx = { chat: [], characterId: 0, characters: [{ avatar: body.avatar_url }], getCurrentChatId: () => body.file_name };
    const seen = [];
    let mode = 'missing', readRelease;
    const native = async request => {
        seen.push(request.clone());
        if (request.url.endsWith('/get')) {
            if (mode === 'delayed') await new Promise(resolve => { readRelease = resolve; });
            return new Response(JSON.stringify(data), { headers: { 'X-Chat-Safe-Revision': 'PRIVATE REVISION' } });
        }
        if (mode === 'network') throw Error('PRIVATE NETWORK DETAIL');
        if (mode === 'ok') return new Response('{"ok":true}', { headers: { 'X-Chat-Safe-Revision': 'PRIVATE REVISION 2' } });
        return new Response(JSON.stringify({ error: 'chat_safe', code: 'CHAT_ID_MISMATCH', message: 'PRIVATE SERVER MESSAGE', diagnostic: mode === 'old-server' ? undefined : { identityComparison: 'incoming-missing', storedIdentity: 'present', incomingIdentity: 'missing', storedMessageCount: 1, incomingMessageCount: 1, contentMatchesStored: true, expectedRevisionMatchesStored: true, secret: 'PRIVATE API KEY' } }), { status: 409 });
    };
    global.location = { origin: 'http://chat-safe.test' };
    global.window = { fetch: native, SillyTavern: { getContext: () => ctx } };
    const api = installStorageGuard();
    t.after(() => { api.dispose(); global.window = previousWindow; global.location = previousLocation; });
    const request = (op, extra = {}) => window.fetch(`http://chat-safe.test/api/chats/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'PRIVATE AUTH' }, body: JSON.stringify({ ...body, ...extra }) });
    const response = await request('get'); const loaded = await response.json(); ctx.chat = loaded.slice(1);
    const incoming = [{ chat_metadata: {} }, ...ctx.chat];
    assert.equal((await request('save', { chat: incoming })).status, 409);
    let report = JSON.parse(api.diagnosticReport());
    assert.equal(report.lastFailure.error.serverDiagnostic.identityComparison, 'incoming-missing');
    assert.equal(report.events.filter(e => e.event === 'save-start').at(-1).identityComparedWithLastRead, 'incoming-missing');
    assert.deepEqual(JSON.parse(await seen.at(-1).text()).chat, incoming);
    assert.equal(seen.at(-1).headers.get('X-Chat-Safe-Revision'), 'PRIVATE REVISION');
    assert.ok(!api.diagnosticReport().includes('PRIVATE'));
    mode = 'old-server'; await request('save', { chat: incoming });
    assert.equal(JSON.parse(api.diagnosticReport()).lastFailure.error.serverDiagnostic, null);
    mode = 'ok'; assert.equal((await request('save', { chat: loaded })).status, 200);
    assert.equal(JSON.parse(api.diagnosticReport()).events.at(-1).event, 'save-ok');
    mode = 'network'; await assert.rejects(request('save', { chat: loaded }));
    assert.equal(JSON.parse(api.diagnosticReport()).lastFailure.error.code, 'NETWORK_ERROR');
    mode = 'delayed'; const reading = request('get');
    while (!readRelease) await new Promise(resolve => setTimeout(resolve, 0));
    await request('save', { chat: incoming });
    report = JSON.parse(api.diagnosticReport());
    assert.equal(report.events.filter(e => e.event === 'save-start').at(-1).readsInFlight, 1);
    readRelease(); await (await reading).json();
    assert.ok(!api.diagnosticReport().includes('PRIVATE'));
});
