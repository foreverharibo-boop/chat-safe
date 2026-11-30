// Chat Safe: UI transition protection for SillyTavern 1.19.1.
// Never writes chat data, replays blocked actions, or cancels network requests.
export function installChatSafe(initialEnabled = true) {
  if (window !== window.top) return null;
  if (window.__chatSafeV1) {
    window.__chatSafeV1.setEnabled(initialEnabled);
    window.__chatSafeV1.hook();
    return window.__chatSafeV1;
  }
  const previousNative = window.__sillyFlightChatGuardV1;
  const previousSnapshot = previousNative?.snapshot?.();
  previousNative?.setEnabled?.(false);
  let disposed = false;
  const removers = [], subscriptions = [];
  function listen(target, name, fn, options) {
    target.addEventListener(name, fn, options);
    removers.push(() => target.removeEventListener(name, fn, options));
  }
  const actions = '.character_select[data-chid], .group_select, .recentChat[data-file], .select_chat_block[file_name], .mes_bookmark, #option_close_chat, #option_start_new_chat, #newChatFromManageScreenButton, .openTemporaryChat';
  const auxiliary = '.renameChat, .deleteChat, .pinChat, .renameChatButton, .PastChat_cross, .exportChatButton, .exportRawChatButton';
  let enabled = !!initialEnabled, state = null, source = null, attempts = 0, hookTimer = null, lastNotice = 0;
  let observer = null, cancelObserver = null, quietTimer = null, deadlineTimer = null, reloadAllowed = false;
  const diagnostics = { hooked: false, blocked: 0, timeouts: 0 };
  function context() { try { return window.SillyTavern?.getContext?.(); } catch (_) { return null; } }
  function notify(text) {
    if (Date.now() - lastNotice < 1800) return;
    lastNotice = Date.now();
    try { window.toastr?.info(text, '챗 세이프', { timeOut: 2500, preventDuplicates: true }); } catch (_) { /* UI feedback must not interrupt ST. */ }
  }
  function finish(reason) {
    if (!state) return;
    state = null;
    clearTimeout(quietTimer); clearTimeout(deadlineTimer);
    observer?.disconnect(); observer = null;
    cancelObserver?.disconnect(); cancelObserver = null;
    document.documentElement.removeAttribute('data-chat-safe-busy');
    if (reason === 'timeout') {
      diagnostics.timeouts++;
      notify('대기 시간이 지나 전환 잠금을 해제했습니다. 채팅이 아직 로딩 중이면 이동하지 말고 기다려 주세요.');
    }
  }
  function busy() {
    if (state && Date.now() >= state.until) finish('timeout');
    return enabled && !!state;
  }
  function settle(expected) {
    clearTimeout(quietTimer);
    if (!expected || state !== expected || expected.confirm || expected.pending || !expected.progress) return;
    quietTimer = setTimeout(() => { if (state === expected && !expected.pending && !expected.confirm) finish('settled'); }, 1500);
  }
  function progress() {
    if (!state) return;
    state.progress = true;
    settle(state);
  }
  function begin(kind, confirm = false) {
    finish('restart');
    state = { kind, until: Date.now() + (kind === 'close' ? 8000 : 15000), pending: 0, progress: false, confirm };
    const current = state;
    document.documentElement.setAttribute('data-chat-safe-busy', 'true');
    observer = new MutationObserver(records => {
      if (state !== current) return;
      // Only message-tree changes count as a fallback signal. Never observe styles,
      // counters, timers, or the whole body (which can cause render feedback loops).
      if (records.some(r => current.kind === 'close' || r.type === 'characterData' || r.addedNodes.length > 0)) progress();
    });
    const chat = document.getElementById('chat');
    if (chat) observer.observe(chat, { childList: true, subtree: true, characterData: true });
    deadlineTimer = setTimeout(() => { if (state === current) finish(current.confirm ? 'cancel' : 'timeout'); }, kind === 'close' ? 8000 : 15000);
  }
  function confirmation(target) {
    const dialog = target.closest('dialog');
    return dialog?.querySelector('#del_chat_checkbox') ? dialog : null;
  }
  function action(target, event) {
    if (!(target instanceof Element) || target.closest(auxiliary)) return null;
    const element = target.closest(actions);
    if (!element || element.closest('#character_template, #group_list_template, #past_chat_template')) return null;
    if (element.matches('.mes_bookmark') && event.shiftKey) return null;
    if (element.matches('.mes_bookmark') && !element.closest('.mes')?.getAttribute('bookmark_link')) return null;
    return element;
  }
  function noTransition(element) {
    const ctx = context();
    if (ctx?.isGenerating || ctx?.is_group_generating) return true;
    if (element.matches('.character_select')) return !ctx?.groupId && String(ctx?.characterId) === element.dataset.chid;
    if (element.matches('.group_select')) return String(ctx?.groupId) === (element.dataset.chid || element.dataset.grid);
    return false;
  }
  function block(event) {
    event.preventDefault(); event.stopImmediatePropagation();
    diagnostics.blocked++;
    notify('채팅을 불러오거나 닫는 중입니다. 완료된 후 다시 눌러 주세요.');
  }
  function click(event) {
    if (!enabled || !(event.target instanceof Element)) return;
    hook();
    const dialog = confirmation(event.target);
    if (dialog) {
      if (event.target.closest('.popup-button-ok')) {
        if (busy() && !state.confirm) { block(event); return; }
        begin('open'); return;
      }
      if (event.target.closest('.popup-button-cancel, .popup-button-close')) { if (state?.confirm) finish('cancel'); return; }
    }
    const element = action(event.target, event);
    if (!element) return;
    if (busy()) { block(event); return; }
    if (noTransition(element)) return;
    const ctx = context();
    begin(element.id === 'option_close_chat' ? 'close' : 'open',
      element.id === 'option_start_new_chat' && (ctx?.characterId != null || !!ctx?.groupId));
  }
  listen(window, 'click', click, true);
  listen(window, 'pointerdown', event => {
    if (busy() && action(event.target, event)) block(event);
  }, true);
  listen(window, 'keydown', event => {
    if (!enabled || !['Enter', ' '].includes(event.key)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && event.target instanceof Element && confirmation(event.target)) {
      if (event.target.closest('.popup-button-ok')) {
        event.preventDefault(); event.stopImmediatePropagation();
        event.target.closest('.popup-button-ok').click();
      }
      else if (event.target.closest('.popup-button-cancel, .popup-button-close') && state?.confirm) finish('cancel');
      return;
    }
    const element = action(event.target, event);
    if (!element) return;
    // Route keyboard activation through the same native click capture path; ST's
    // delegated keyboard helper otherwise uses jQuery.trigger and bypasses it.
    event.preventDefault(); event.stopImmediatePropagation();
    if (busy()) block(event); else element.click();
  }, true);
  listen(document, 'close', event => {
    if (state?.confirm && event.target instanceof Element && event.target.querySelector('#del_chat_checkbox')) finish('cancel');
  }, true);
  listen(document, 'cancel', event => {
    const dialog = event.target, current = state;
    if (!current?.confirm || !(dialog instanceof HTMLDialogElement) || !dialog.querySelector('#del_chat_checkbox')) return;
    // Native close events may arrive later, and ST can remove the dialog before
    // that event reaches document. Observe only this dialog's closure/removal.
    const check = () => {
      if (state === current && (!event.defaultPrevented || !dialog.open || !dialog.isConnected)) finish('cancel');
    };
    cancelObserver?.disconnect();
    cancelObserver = new MutationObserver(check);
    cancelObserver.observe(dialog, { attributes: true, attributeFilter: ['open'] });
    if (dialog.parentNode) cancelObserver.observe(dialog.parentNode, { childList: true });
    queueMicrotask(check);
  }, true);
  listen(window, 'beforeunload', event => {
    if (busy() && !reloadAllowed) { event.preventDefault(); event.returnValue = ''; }
  });

  // Observe only chat reads belonging to an already-started UI transition. Do not
  // inspect bodies, change requests, or treat an extension's background reads as
  // user navigation. Keep the lock through response.json(), not just HTTP headers.
  const originalFetch = window.fetch;
  const guardedFetch = window.fetch = function(...args) {
    let tracked = null;
    try {
      const url = new URL(typeof args[0] === 'string' || args[0] instanceof URL ? args[0] : args[0]?.url, location.href);
      if (busy() && url.origin === location.origin && ['/api/chats/get', '/api/chats/group/get', '/api/characters/get'].includes(url.pathname)) tracked = state;
    } catch (_) { /* delegate invalid requests unchanged */ }
    if (!tracked) return Reflect.apply(originalFetch, this, args);
    tracked.pending++; clearTimeout(quietTimer);
    let done = false;
    const complete = () => {
      if (done) return;
      done = true; tracked.pending--;
      if (state === tracked) { tracked.progress = true; settle(tracked); }
    };
    let request;
    try { request = Reflect.apply(originalFetch, this, args); } catch (error) { complete(); throw error; }
    return request.then(response => {
      if (!response.ok) { complete(); return response; }
      // An unread successful response is released by the bounded transition timer.
      const json = response.json;
      try {
        const observedJson = function(...values) {
          try { return Reflect.apply(json, this, values).finally(complete); }
          catch (error) { complete(); throw error; }
        };
        response.json = observedJson;
        if (response.json !== observedJson) complete();
      } catch (_) { complete(); } // A frozen response from another extension still passes through.
      return response;
    }, error => { complete(); throw error; });
  };
  function hook() {
    if (source || disposed) return;
    const ctx = context(), types = ctx?.eventTypes || ctx?.event_types;
    if (!ctx?.eventSource?.on || !types?.CHAT_CHANGED) return;
    source = ctx.eventSource;
    for (const name of new Set([types.CHAT_CHANGED, types.CHAT_LOADED].filter(Boolean))) { source.on(name, progress); subscriptions.push(name); }
    diagnostics.hooked = true;
    clearTimeout(hookTimer);
  }
  function boot() {
    hook();
    if (!source && attempts++ < 40) hookTimer = setTimeout(boot, 250);
  }
  const style = document.createElement('style');
  style.id = 'chat-safe-guard-style';
  style.textContent = actions.split(',').map(selector => `html[data-chat-safe-busy="true"] ${selector.trim()}`).join(',') + '{opacity:.5;cursor:wait;}';
  (document.head || document.documentElement).appendChild(style);
  const api = window.__chatSafeV1 = {
    hook,
    setEnabled(value) { if (disposed) return; enabled = !!value; if (!enabled) finish('disabled'); },
    snapshot() { return { enabled, busy: busy(), phase: state?.confirm ? 'confirmation' : (state?.kind || 'idle'), ...diagnostics }; },
    allowReload() { reloadAllowed = true; finish('reload'); },
    dispose() {
      if (disposed) return;
      api.setEnabled(false); disposed = true;
      clearTimeout(hookTimer);
      for (const remove of removers) remove();
      for (const name of subscriptions) (source?.removeListener || source?.off)?.call(source, name, progress);
      if (window.fetch === guardedFetch) window.fetch = originalFetch;
      style.remove();
      if (window.__chatSafeV1 === api) delete window.__chatSafeV1;
      if (window.__sillyFlightChatGuardV1 === nativeBridge) {
        if (previousNative) {
          window.__sillyFlightChatGuardV1 = previousNative;
          previousNative.setEnabled(previousSnapshot?.enabled ?? false);
        } else delete window.__sillyFlightChatGuardV1;
      }
    },
  };
  // App 0.1.31 reads this bridge for its native reload confirmation. Its own
  // reinjection cannot start a second guard or override the extension preference.
  const nativeBridge = {
    hook: () => api.hook(), setEnabled() {},
    snapshot: () => api.snapshot(), allowReload: () => api.allowReload(),
  };
  window.__sillyFlightChatGuardV1 = nativeBridge;
  if (initialEnabled && previousSnapshot?.busy) begin(previousSnapshot.phase === 'close' ? 'close' : 'open', previousSnapshot.phase === 'confirmation');
  boot();
  return api;
}
