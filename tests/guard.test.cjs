const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const asset = fs.readFileSync(__dirname + '/../guard.js', 'utf8');
const script = enabled => `(function(){${asset.replace('export function', 'function')}\ninstallChatSafe(${enabled});})();`;
let browser;
test.before(async () => { browser = await chromium.launch({ executablePath: process.env.POPUP_CHROMIUM || undefined, args: ['--no-sandbox'] }); });
test.after(async () => { await browser?.close(); });
async function fixture(enabled = true) {
  const context = await browser.newContext({ hasTouch: true });
  const page = await context.newPage();
  await page.route('http://silly.test/', route => route.fulfill({ contentType: 'text/html', body: `<div id="chat"><div class="mes">Original chat</div></div>
    <button class="character_select" data-chid="1" id="a"><span>A</span></button><button class="character_select" data-chid="2" id="b">B</button>
    <button class="group_select" data-grid="g" id="group">Group</button><div class="recentChat" data-file="older" id="recent" tabindex="0">Recent<button class="pinChat">Pin</button></div>
    <div class="select_chat_block" file_name="older" id="past" tabindex="0">Past</div><button id="option_close_chat">Close chat</button>
    <button id="option_start_new_chat">New chat</button><button id="newChatFromManageScreenButton">New from list</button>
    <button class="openTemporaryChat" id="temp">Temporary</button><textarea id="draft">keep this draft</textarea><button id="other">Settings</button>
    <dialog class="popup"><input type="checkbox" id="del_chat_checkbox"><button class="popup-button-ok result-control" data-result="1">Yes</button><button class="popup-button-cancel result-control" data-result="0">Cancel</button></dialog>` }));
  await page.goto('http://silly.test/');
  await page.clock.install();
  await page.evaluate(() => {
    window.listeners = {}; window.calls = []; window.requests = []; window.notices = []; window.pending = [];
    window.ctx = { characterId: 0, groupId: null, chat: [{ mes: 'Original chat' }], eventTypes: { CHAT_CHANGED: 'changed', CHAT_LOADED: 'loaded' }, eventSource: { on(name, fn) { (window.listeners[name] ||= []).push(fn); } } };
    window.emit = name => (window.listeners[name] || []).forEach(fn => fn());
    window.SillyTavern = { getContext: () => window.ctx };
    window.toastr = { info: text => window.notices.push(text) };
    window.fetch = (...args) => { window.requests.push(args); return new Promise((resolve, reject) => window.pending.push({resolve, reject})); };
    document.addEventListener('click', event => {
      const el = event.target.closest('button, #recent, #past'); if (el) window.calls.push(el.id || el.className);
      if (el?.id === 'option_start_new_chat') document.querySelector('dialog').showModal();
      if (el?.matches('.popup-button-cancel, .popup-button-ok')) document.querySelector('dialog').close();
    });
  });
  await page.evaluate(script(enabled));
  return { page, context };
}
const snapshot = page => page.evaluate(() => window.__chatSafeV1.snapshot());
const click = (page, id) => page.evaluate(id => document.getElementById(id).click(), id);

test('first tap proceeds, overlapping open/close/new actions are dropped without replay or chat writes', async () => {
  const {page,context} = await fixture();
  await page.locator('#a span').tap();
  assert.equal((await snapshot(page)).busy, true);
  for (const id of ['b', 'group', 'recent', 'past', 'option_close_chat', 'option_start_new_chat', 'newChatFromManageScreenButton', 'temp']) await click(page,id);
  assert.deepEqual(await page.evaluate(() => window.calls), ['a']);
  assert.equal(await page.locator('#b').evaluate(el => getComputedStyle(el).opacity), '0.5');
  await click(page,'other');
  assert.equal(await page.locator('#draft').inputValue(), 'keep this draft');
  assert.deepEqual(await page.evaluate(() => window.ctx.chat), [{mes:'Original chat'}]);
  await page.evaluate(() => window.emit('loaded')); await page.clock.runFor(1510);
  assert.equal((await snapshot(page)).busy, false);
  assert.deepEqual(await page.evaluate(() => window.calls), ['a','other']);
  await click(page,'b'); assert.deepEqual(await page.evaluate(() => window.calls), ['a','other','b']);
  await context.close();
});
test('completion waits for a stable message tree, ignoring unrelated counters and style changes', async () => {
  const {page,context} = await fixture(); await click(page,'a');
  await page.evaluate(() => window.emit('changed')); await page.clock.runFor(1000);
  await page.evaluate(() => document.querySelector('#chat .mes').textContent = 'Loaded content');
  await page.clock.runFor(1000); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => { document.body.style.color='red'; document.querySelector('#other').textContent='Timer'; });
  await page.clock.runFor(510); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('clearing messages alone does not unlock a slow open; DOM-only rendering can finish it', async () => {
  const {page,context} = await fixture(); await click(page,'a');
  await page.evaluate(() => document.getElementById('chat').replaceChildren());
  await page.clock.runFor(2000); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => document.getElementById('chat').innerHTML='<div class="mes">Loaded</div>');
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('slow network and slow JSON body stay protected, including an intermediate CHAT_CHANGED', async () => {
  const {page,context} = await fixture(); await click(page,'recent');
  await page.evaluate(() => {
    window.read = fetch('/api/chats/get', {method:'POST', body:'unchanged'}).then(r => r.json());
    window.emit('changed');
  });
  await page.clock.runFor(2000); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => {
    const response=new Response('[]'); response.json=()=>new Promise(resolve=>window.bodyReady=resolve); window.pending[0].resolve(response);
  });
  await page.clock.runFor(2000); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => window.bodyReady(['original response']));
  assert.deepEqual(await page.evaluate(() => window.read), ['original response']);
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  assert.deepEqual(await page.evaluate(() => window.requests), [['/api/chats/get',{method:'POST',body:'unchanged'}]]);
  await context.close();
});
test('two-stage recent chat loads cannot unlock between the first and second load', async () => {
  const {page,context} = await fixture(); await click(page,'recent');
  await page.evaluate(() => window.emit('loaded')); await page.clock.runFor(600);
  await page.evaluate(() => { window.second = fetch('/api/chats/group/get').then(r=>r.json()); });
  await page.clock.runFor(2000); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => window.pending[0].resolve(new Response('[]'))); await page.evaluate(() => window.second);
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('failed reads release the UI without retries or swallowing the error', async () => {
  const {page,context} = await fixture(); await click(page,'a');
  await page.evaluate(() => { window.failure=fetch('/api/chats/get').catch(e=>e.message); window.pending[0].reject(new Error('network failed')); });
  assert.equal(await page.evaluate(() => window.failure),'network failed');
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  assert.equal(await page.evaluate(() => window.requests.length),1);
  await context.close();
});
test('open/close deadlines are bounded; stale responses never finish a newer transition', async () => {
  const {page,context} = await fixture(); await click(page,'a');
  await page.evaluate(() => { window.old=fetch('/api/chats/get').then(r=>r.json()); });
  await page.clock.runFor(15010); assert.equal((await snapshot(page)).busy,false);
  await click(page,'option_close_chat');
  await page.evaluate(() => window.pending[0].resolve(new Response('[]'))); await page.evaluate(() => window.old);
  await page.clock.runFor(2000); assert.equal((await snapshot(page)).busy,true);
  await page.clock.runFor(6010); assert.equal((await snapshot(page)).busy,false);
  assert.equal((await snapshot(page)).timeouts,2);
  await context.close();
});
test('new-chat confirmation cancel and Escape release immediately; accept starts a fresh deadline', async () => {
  const {page,context} = await fixture();
  await page.locator('#option_start_new_chat').click(); await page.locator('.popup-button-cancel').click();
  assert.equal((await snapshot(page)).busy,false);
  await page.locator('#option_start_new_chat').click(); await page.keyboard.press('Escape');
  await page.locator('dialog').waitFor({state:'hidden'});
  await page.clock.runFor(50); // HTMLDialogElement queues its close event on the next frame.
  assert.equal((await snapshot(page)).busy,false);
  await click(page,'option_start_new_chat'); await page.clock.runFor(15010);
  await page.locator('.popup-button-ok').click(); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => window.emit('loaded')); await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('keyboard navigation uses capture protection and same-character editor is not locked', async () => {
  const {page,context} = await fixture();
  await page.evaluate(() => window.ctx.characterId=1); await click(page,'a'); assert.equal((await snapshot(page)).busy,false);
  await page.locator('#past').focus(); await page.keyboard.press('Enter'); assert.equal((await snapshot(page)).busy,true);
  await page.locator('#b').focus(); await page.keyboard.press('Space');
  assert.deepEqual(await page.evaluate(() => window.calls),['a','past']);
  await context.close();
});
test('ST-style async popup removal releases confirmation, but a vetoed cancel keeps it protected', async () => {
  const {page,context} = await fixture(); await page.locator('#option_start_new_chat').click();
  await page.evaluate(() => {
    const dialog=document.querySelector('dialog');
    dialog.addEventListener('cancel',e=>e.preventDefault());
    dialog.dispatchEvent(new Event('cancel',{cancelable:true}));
  });
  await page.clock.runFor(100); assert.equal((await snapshot(page)).busy,true);
  await page.evaluate(() => {
    const dialog=document.querySelector('dialog');
    dialog.addEventListener('cancel',()=>setTimeout(()=>dialog.remove(),50),{once:true});
    dialog.dispatchEvent(new Event('cancel',{cancelable:true}));
  });
  await page.clock.runFor(100); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('pin/settings do not arm protection, background fetches are unchanged, disabling releases immediately', async () => {
  const {page,context} = await fixture();
  await page.evaluate(() => document.querySelector('.pinChat').addEventListener('click',e=>e.stopPropagation()));
  await page.locator('.pinChat').click(); await click(page,'other'); assert.equal((await snapshot(page)).busy,false);
  await page.evaluate(() => { window.bg=fetch('/api/chats/get'); }); assert.equal((await snapshot(page)).busy,false);
  await click(page,'a'); await page.evaluate(() => window.__chatSafeV1.setEnabled(false));
  assert.equal((await snapshot(page)).busy,false); await click(page,'b');
  assert.ok((await page.evaluate(() => window.calls)).includes('b'));
  await context.close();
});
test('reinjection does not multiply handlers and reload warning is only active during transitions', async () => {
  const {page,context} = await fixture(); await page.evaluate(script(true));
  assert.equal(await page.evaluate(() => window.listeners.changed.length),1);
  const warned = () => page.evaluate(() => { const e = new Event('beforeunload',{cancelable:true}); window.dispatchEvent(e); return e.defaultPrevented; });
  assert.equal(await warned(),false); await click(page,'a'); assert.equal(await warned(),true);
  await page.evaluate(() => window.__chatSafeV1.allowReload()); assert.equal(await warned(),false);
  assert.equal(await page.locator('#chat-safe-guard-style').count(),1);
  await context.close();
});
test('malformed JSON and frozen responses preserve the original result and release safely', async () => {
  const {page,context} = await fixture(); await click(page,'a');
  await page.evaluate(() => {
    window.bad=fetch('/api/chats/get').then(r=>r.json()).then(()=>false, e=>e instanceof SyntaxError);
    window.pending[0].resolve(new Response('not JSON'));
  });
  assert.equal(await page.evaluate(() => window.bad),true);
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  await click(page,'b');
  await page.evaluate(() => {
    window.frozen=fetch('/api/chats/get').then(r=>r.json());
    window.pending[1].resolve(Object.freeze(new Response('[42]')));
  });
  assert.deepEqual(await page.evaluate(() => window.frozen),[42]);
  await page.clock.runFor(1510); assert.equal((await snapshot(page)).busy,false);
  await context.close();
});
test('disabled installation leaves navigation alone and a later ST context can hook once', async () => {
  const {page,context} = await fixture(false); await click(page,'a'); await click(page,'b');
  assert.equal((await snapshot(page)).busy,false);
  assert.deepEqual(await page.evaluate(() => window.calls),['a','b']);
  // Fresh page where ST becomes ready after the native script has been installed.
  await page.reload();
  await page.evaluate(script(true)); assert.equal((await snapshot(page)).hooked,false);
  await page.evaluate(() => {
    window.listeners={}; window.SillyTavern={getContext:()=>({eventTypes:{CHAT_CHANGED:'changed'},eventSource:{on(n,f){(window.listeners[n] ||= []).push(f);}}})};
  });
  await page.clock.runFor(300); assert.equal((await snapshot(page)).hooked,true);
  await page.evaluate(script(true)); assert.equal(await page.evaluate(()=>window.listeners.changed.length),1);
  await context.close();
});

const appAsset = fs.readFileSync(__dirname + '/fixtures/app-0.1.31-guard.js', 'utf8');
const appScript = enabled => `(function(nativeEnabled){${appAsset}\n})(${enabled});`;
test('app injected after extension delegates reload status and cannot override extension preference', async () => {
  const {page,context} = await fixture();
  await page.evaluate(appScript(true)); await page.evaluate(appScript(true));
  assert.equal(await page.evaluate(() => window.listeners.changed.length),1);
  await click(page,'a'); await click(page,'b');
  assert.equal(await page.evaluate(() => window.__sillyFlightChatGuardV1.snapshot().busy),true);
  assert.equal((await snapshot(page)).blocked,1);
  await page.evaluate(() => window.__chatSafeV1.setEnabled(false));
  await page.evaluate(appScript(true)); await click(page,'b');
  assert.equal((await snapshot(page)).enabled,false);
  assert.deepEqual(await page.evaluate(() => window.calls),['a','b']);
  await context.close();
});
test('takeover of an existing active app guard leaves only extension protection and restores app on dispose', async () => {
  const {page,context} = await fixture();
  await page.evaluate(() => window.__chatSafeV1.dispose());
  await page.evaluate(appScript(true));
  await page.evaluate(() => window.oldApp = window.__sillyFlightChatGuardV1);
  await click(page,'a');
  await page.evaluate(script(true));
  assert.equal(await page.evaluate(() => window.oldApp.snapshot().enabled),false);
  assert.equal((await snapshot(page)).busy,true);
  await click(page,'b'); assert.deepEqual(await page.evaluate(() => window.calls),['a']);
  await page.evaluate(appScript(true));
  assert.equal(await page.evaluate(() => window.oldApp.snapshot().enabled),false);
  await page.evaluate(() => window.__sillyFlightChatGuardV1.allowReload());
  assert.equal((await snapshot(page)).busy,false);
  await page.evaluate(() => window.__chatSafeV1.dispose());
  assert.equal(await page.evaluate(() => window.__sillyFlightChatGuardV1 === window.oldApp),true);
  assert.equal(await page.evaluate(() => window.oldApp.snapshot().enabled),true);
  await context.close();
});
test('dispose removes capture handlers, styles, observers and subscriptions; a fresh install works once', async () => {
  const {page,context} = await fixture();
  await page.evaluate(() => {
    window.ctx.eventSource.removeListener = (name, fn) => { window.listeners[name] = window.listeners[name].filter(f => f !== fn); };
    window.priorFetch = window.fetch;
  });
  await click(page,'a'); await page.evaluate(() => window.__chatSafeV1.dispose());
  assert.equal(await page.locator('#chat-safe-guard-style').count(),0);
  assert.equal(await page.evaluate(() => window.listeners.changed.length),0);
  assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-chat-safe-busy')),false);
  await click(page,'b'); assert.deepEqual(await page.evaluate(() => window.calls),['a','b']);
  await page.evaluate(script(true)); await click(page,'a'); await click(page,'b');
  assert.equal((await snapshot(page)).blocked,1);
  assert.equal(await page.evaluate(() => window.listeners.changed.length),1);
  await context.close();
});
test('real module entry loads, settings persist, repeated activation stays singular and disable cleans up', async () => {
  const {page,context} = await fixture();
  await page.evaluate(() => {
    window.__chatSafeV1.dispose();
    window.ctx.extensionSettings = { chat_safe: { enabled: false } };
    window.saves = 0; window.ctx.saveSettingsDebounced = () => window.saves++;
    window.jQuery = fn => fn();
    const container = document.createElement('div'); container.id = 'extensions_settings'; document.body.appendChild(container);
  });
  await page.route('http://silly.test/scripts/extensions/third-party/chat-safe/**', route => {
    const filename = new URL(route.request().url()).pathname.split('/').pop();
    route.fulfill({ contentType:'text/javascript', body: fs.readFileSync(__dirname + '/../' + filename,'utf8') });
  });
  await page.evaluate(async () => { window.extension = await import('/scripts/extensions/third-party/chat-safe/index.js'); window.extension.init(); });
  assert.equal(await page.locator('#chat-safe-settings').count(),1);
  assert.equal((await snapshot(page)).enabled,false);
  await page.locator('#chat-safe-enabled').check();
  assert.equal(await page.evaluate(() => window.ctx.extensionSettings.chat_safe.enabled),true);
  assert.equal(await page.evaluate(() => window.saves),1);
  await click(page,'a'); await page.locator('#chat-safe-enabled').uncheck();
  assert.equal((await snapshot(page)).busy,false);
  await page.evaluate(() => { window.extension.dispose(); window.extension.init(); });
  assert.equal((await snapshot(page)).enabled,false);
  assert.equal(await page.locator('#chat-safe-settings').count(),1);
  await context.close();
});
test('new-chat acceptance cannot be repeated while an async popup closes; Enter starts it once', async () => {
  const {page,context} = await fixture();
  await click(page,'option_start_new_chat');
  await page.locator('.popup-button-ok').focus(); await page.keyboard.press('Enter');
  assert.equal((await snapshot(page)).phase,'open');
  await page.evaluate(() => document.querySelector('.popup-button-ok').click());
  assert.equal(await page.evaluate(() => window.calls.filter(x=>x.includes('popup-button-ok')).length),1);
  assert.equal((await snapshot(page)).blocked,1);
  await context.close();
});
