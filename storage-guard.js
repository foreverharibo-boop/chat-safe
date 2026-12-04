// HTTP protection is separate from the optional UI transition lock.
// Server companion closes the read/check/write race and retains recovery files.
import { createDiagnostics, captureCallers } from './diagnostics.js';
import { copyMetadata, metadataRelation } from './metadata-compare.js';

export function installStorageGuard(onChange = () => {}) {
  if (window.__chatSafeStorage) return window.__chatSafeStorage;
  const original = window.fetch;
  const baselines = new Map(), failed = new Set();
  const loading = new Map();
  let disposed = false, pending = null, server = null, lastMessage = '', notices = 0;
  const getContext = () => window.SillyTavern?.getContext?.();
  const diagnostics = createDiagnostics(getContext, currentKey, () => onChange(api.status()));
  // Logging must never change whether a request is sent, saved or blocked.
  function observe(method, ...args) { try { return diagnostics[method](...args); } catch (_) { return null; } }
  const paths = new Set(['/api/chats/get', '/api/chats/save', '/api/chats/group/get', '/api/chats/group/save']);
  function keyFor(url, body) { return JSON.stringify(url.includes('/group/') ? ['group', String(body.id)] : ['chat', body.avatar_url, body.file_name]); }
  const rows = (chat, group) => group ? chat : chat.slice(1);
  function valid(data, group) {
    return Array.isArray(data) && (data.length === 0 || (group || (data[0] && typeof data[0] === 'object' && !('mes' in data[0]))))
      && rows(data, group).every(m => m && typeof m.mes === 'string');
  }
  function changed(message) {
    if (message) {
      lastMessage = message;
      if (Date.now() - notices > 2500) { notices = Date.now(); window.toastr?.warning?.(message, '챗 세이프', { timeOut: 9000 }); }
    }
    onChange(api.status());
  }
  function rejected(code, message, trace = null) {
    observe('failed', trace, code, 409);
    changed(message);
    return new Response(JSON.stringify({ error: 'chat_safe', code, message }), { status: 409, headers: { 'Content-Type': 'application/json' } });
  }
  function notifyFailure(message) { changed(message); }
  function matchesCurrentSave(key, body, group) {
    const ctx = getContext();
    return !disposed && !failed.has(key) && !loading.has(key) && currentKey(ctx) === key
      && sameMessages(ctx?.chat, rows(body.chat, group));
  }
  function confirmReduction(before, after, backedUp) {
    // A denied/unavailable native dialog must never count as consent.
    try {
      return window.confirm(`메시지가 ${before}개에서 ${after}개로 줄어듭니다. 직접 삭제한 경우에만 확인하세요.\n${backedUp
        ? '기존 대화는 복구본으로 보관한 뒤 저장합니다.'
        : '서버 보호가 연결되지 않아 챗 세이프 복구본은 만들 수 없습니다.'}\n이 삭제를 저장할까요?`) === true;
    } catch (_) { return false; }
  }
  function beginRead(key) {
    const active = loading.get(key) || new Set();
    for (const other of active) other.superseded = true;
    let resolve;
    const ticket = { superseded: false, promise: new Promise(done => { resolve = done; }) };
    let settled = false;
    const timer = setTimeout(() => ticket.finish(false), 30000);
    timer.unref?.();
    ticket.finish = ready => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      active.delete(ticket);
      if (loading.get(key) === active && !active.size) loading.delete(key);
      resolve(ready && !ticket.superseded);
    };
    active.add(ticket); loading.set(key, active);
    return ticket;
  }
  function emptyLoadingSave(key, body, group, dispatch, readAtDispatch) {
    // Bind to the read active when fetch was invoked, before body inspection can
    // yield. The response may already have hydrated by the time parsing ends.
    const ctx = getContext();
    const metadata = body.chat?.[0]?.chat_metadata;
    if (group || !readAtDispatch || dispatch?.key !== key || dispatch?.count !== 0 || currentKey(ctx) !== key
      || !Array.isArray(body.chat) || body.chat.length !== 1
      || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    return readAtDispatch.superseded ? null : readAtDispatch;
  }
  function skipEmptySave(trace, count, stale = false, transient = false) {
    observe('skipped', trace, count, stale, transient);
    lastMessage = transient
      ? `대화 ${count}개와 저장된 설정을 정상적으로 불러왔습니다. 로딩 전 빈 요청과 그 안의 임시 설정은 저장·병합하지 않고 버렸습니다. 기존 파일은 변경하지 않았습니다.`
      : `기존 대화 ${count}개와 이미 저장된 설정을 확인해 오래된 빈 저장 요청을 생략했습니다. 파일은 변경하지 않았습니다.`;
    changed();
    return new Response(JSON.stringify({ ok: true, saved: false, skipped: true,
      reason: transient ? 'LOADING_TRANSIENT_SAVE_SKIPPED' : stale ? 'STALE_EMPTY_SAVE_SKIPPED' : 'LOADING_EMPTY_SAVE_SKIPPED' }), {
      status: 200, headers: { 'Content-Type': 'application/json', 'X-Chat-Safe-Skipped': stale ? 'stale-empty-save' : 'loading-empty-save' },
    });
  }
  const guarded = async function(input, init) {
    let request, url;
    try { request = new Request(input, init); url = new URL(request.url); }
    catch (_) { return Reflect.apply(original, this, [input, init]); }
    if (url.origin !== location.origin || request.method !== 'POST' || !paths.has(url.pathname)) return Reflect.apply(original, this, [input, init]);
    // Capture before the first await; later JSON inspection can run after a chat
    // transition and otherwise obscure the state at the original fetch call.
    const dispatch = observe('captureDispatch');
    const activeAtDispatch = loading.get(dispatch?.key);
    const readAtDispatch = activeAtDispatch?.size === 1 ? activeAtDispatch.values().next().value : null;
    let callers = [];
    if (url.pathname.endsWith('/save')) {
      try { callers = captureCallers(location.origin); } catch (_) {}
    }
    let body;
    try { body = JSON.parse(typeof init?.body === 'string' ? init.body : await request.clone().text()); }
    catch (_) { return rejected('INVALID_BODY', '채팅 요청을 확인할 수 없어 전송을 막았습니다.'); }
    const key = keyFor(url.pathname, body), group = url.pathname.includes('/group/'), read = url.pathname.endsWith('/get');
    const baseline = baselines.get(key);
    const trace = observe('start', key, read, group, body, baseline, dispatch, callers);
    const readTicket = read ? beginRead(key) : null;
    if (!read) {
      if (failed.has(key)) return rejected('READ_FAILED', '읽기에 실패한 방의 저장을 막았습니다. 채팅을 정상적으로 다시 불러와 주세요.', trace);
      if (!valid(body.chat, group)) return rejected('INVALID_CHAT', '올바르지 않은 채팅 저장을 막았습니다.', trace);
      const loadingTicket = emptyLoadingSave(key, body, group, dispatch, readAtDispatch);
      if (loadingTicket) {
        observe('deferred', trace);
        const ready = await loadingTicket.promise;
        const loaded = baselines.get(key), ctx = getContext();
        const relation = metadataRelation(body.chat[0].chat_metadata, loaded?.metadata);
        observe('metadataChecked', trace, relation);
        if (ready && !disposed && !failed.has(key) && !loading.has(key) && !loadingTicket.superseded
          && loaded?.readTicket === loadingTicket && currentKey(ctx) === key
          && loaded?.count > 0 && sameMessages(ctx?.chat, loaded.data)) {
          // Acknowledge a discarded empty snapshot, NOT a completed write. Never
          // replay it, replace its payload, change the save revision or touch disk.
          if (relation === 'same' || relation === 'subset') return skipEmptySave(trace, loaded.count);
          // This request predates hydration, lacks a room identity, and its
          // transient state has been replaced by the complete stored state.
          // Do not merge temporary initialization settings into the real room.
          // Any live metadata edit, supplied identity or unverified state keeps
          // the normal rejection path instead of being silently discarded.
          if (relation === 'different' && !Object.hasOwn(body.chat[0].chat_metadata, 'integrity')
            && typeof loaded.metadata?.integrity === 'string' && loaded.metadata.integrity
            && metadataRelation(ctx?.chatMetadata, loaded.metadata) === 'same') {
            return skipEmptySave(trace, loaded.count, false, true);
          }
        }
        if (ready && relation === 'different') return rejected('CHAT_LOADING_METADATA_CONFLICT', '빈 저장 요청에 기존 설정과 다른 내용이 있어 자동 생략하지 않았습니다. 기존 파일은 변경하지 않았습니다.', trace);
        return rejected('CHAT_LOADING', '채팅 불러오기 완료를 확인하지 못해 빈 저장 요청을 차단했습니다. 기존 파일은 변경하지 않았습니다.', trace);
      }
      // A delayed snapshot can arrive after loading. Suppress it only when the
      // populated screen matches the saved baseline AND its complete metadata
      // (including identity) is already stored. Never discard new metadata edits.
      if (!group && body.chat.length === 1 && !loading.has(key) && baseline?.revision
        && baseline.count > 0 && typeof baseline.metadata?.integrity === 'string' && baseline.metadata.integrity
        && currentKey(getContext()) === key && sameMessages(getContext()?.chat, baseline.data)
        && metadataRelation(body.chat[0].chat_metadata, baseline.metadata) === 'same') {
        observe('metadataChecked', trace, 'same');
        return skipEmptySave(trace, baseline.count, true);
      }
      // With a server companion, a reduction gets a bound, one-use approval token.
      if (!baseline?.revision && baseline && rows(body.chat, group).length < baseline.count) {
        if (!matchesCurrentSave(key, body, group)
          || !confirmReduction(baseline.count, rows(body.chat, group).length, false)
          || !matchesCurrentSave(key, body, group) || baselines.get(key) !== baseline) {
          return rejected('CHAT_SHRANK', '메시지 삭제를 확인하지 않아 저장을 막았습니다. 기존 대화는 변경하지 않았습니다.', trace);
        }
      }
      if (baseline?.revision) request.headers.set('X-Chat-Safe-Revision', baseline.revision);
      request.headers.set('X-Chat-Safe-Client', '1');
    }
    const retryRequest = !read ? request.clone() : null;
    let response;
    try { response = await Reflect.apply(original, this, [request]); }
    catch (error) { readTicket?.finish(false); observe('failed', trace, 'NETWORK_ERROR', null); if (read) failed.add(key); notifyFailure('채팅 연결이 끊겼습니다. 읽기 실패 뒤의 자동 저장을 차단합니다.'); throw error; }
    // Resolve a reduction before returning to ST. Returning the first 409 makes
    // ST treat the user's delete as a failed save (and later reload old data).
    // Only this exact payload is retried, once, using the server's bound token.
    if (!read && response.status === 409) {
      let reduction;
      try { reduction = await response.clone().json(); } catch (_) {}
      if (reduction?.error === 'chat_safe' && reduction.code === 'CHAT_SHRANK' && reduction.approval
        && matchesCurrentSave(key, body, group) && baselines.get(key) === baseline
        && confirmReduction(reduction.before, reduction.after, true)
        && matchesCurrentSave(key, body, group) && baselines.get(key) === baseline) {
        observe('headers', trace, response);
        observe('failed', trace, reduction.code, response.status);
        const approved = retryRequest.clone();
        approved.headers.set('X-Chat-Safe-Approval', reduction.approval);
        try { response = await Reflect.apply(original, this, [approved]); }
        catch (error) { observe('failed', trace, 'NETWORK_ERROR', null); notifyFailure('확인한 삭제를 저장하지 못했습니다. 연결 상태를 확인해 주세요.'); throw error; }
      }
    }
    observe('headers', trace, response);
    const revision = response.headers.get('X-Chat-Safe-Revision');
    if (!response.ok) {
      readTicket?.finish(false);
      if (read) failed.add(key);
      let error;
      try { error = await response.clone().json(); } catch (_) {}
      observe('failed', trace, error?.error === 'chat_safe' ? error.code : 'HTTP_ERROR', response.status, error?.error === 'chat_safe' ? error.diagnostic : null);
      if (error?.error === 'chat_safe') {
        if (!read && error.approval) pending = { request: retryRequest, key, body, group, ...error };
        changed(error.message);
      } else if (read) changed('채팅 불러오기에 실패해 이 방의 저장을 차단했습니다.');
      return response;
    }
    if (read) {
      const json = response.json.bind(response);
      response.json = async () => {
        let data;
        try { data = await json(); }
        catch (error) { readTicket?.finish(false); observe('failed', trace, 'INVALID_RESPONSE', response.status); failed.add(key); changed('채팅 응답을 읽지 못해 자동 초기화를 막았습니다.'); throw error; }
        // Old ST uses {} for a nonexistent chat. Never accept it after seeing a populated chat.
        const legacyEmpty = data && !Array.isArray(data) && Object.keys(data).length === 0;
        if ((!valid(data, group) && !legacyEmpty) || ((legacyEmpty || data.length === 0) && baseline?.count > 0)) {
          readTicket?.finish(false);
          observe('failed', trace, 'INVALID_RESPONSE', response.status);
          failed.add(key); changed('기존 대화가 빈 응답으로 바뀌었습니다. 첫 인사로 덮어쓰지 않도록 저장을 막았습니다.');
          throw new Error('CHAT_SAFE_READ_FAILED');
        }
        const count = legacyEmpty ? 0 : rows(data, group).length;
        observe('parsed', trace, legacyEmpty ? [] : data, count);
        // A background read must not advance a loaded tab's save revision.
        const record = { count, revision, data: legacyEmpty ? [] : rows(data, group), metadata: copyMetadata(data, group), readTicket };
        if (!baselines.has(key)) baselines.set(key, record);
        setTimeout(() => {
          if (disposed) { readTicket?.finish(false); return; }
          const ctx = getContext();
          const loaded = currentKey(ctx) === key && sameMessages(ctx?.chat, record.data);
          if (loaded) baselines.set(key, record);
          readTicket?.finish(loaded && count > 0);
        }, 0);
        if (count > 0 || !baseline?.count) failed.delete(key);
        return data;
      };
    } else {
      baselines.set(key, { count: rows(body.chat, group).length, revision, data: rows(body.chat, group), metadata: copyMetadata(body.chat, group) });
      if (pending?.key === key) pending = null;
      observe('saved', trace);
      changed();
    }
    return response;
  };
  function sameMessages(a, b) {
    return Array.isArray(a) && a.length === b.length && a.every((m,i) => m.mes === b[i].mes && m.swipe_id === b[i].swipe_id && JSON.stringify(m.swipes) === JSON.stringify(b[i].swipes));
  }
  function target(ctx = getContext()) {
    const id = ctx?.getCurrentChatId?.();
    if (!id) throw new Error('먼저 채팅을 열어 주세요.');
    if (ctx.groupId) return { is_group: true, id: String(id) };
    const avatar = ctx.characters?.[ctx.characterId]?.avatar;
    if (!avatar) throw new Error('현재 캐릭터를 확인할 수 없습니다.');
    return { avatar_url: avatar, file_name: String(id) };
  }
  function currentKey(ctx) {
    try { const b = target(ctx); return keyFor(b.is_group ? '/group/get' : '/get', b); } catch (_) { return null; }
  }
  async function pluginRequest(endpoint, body) {
    const headers = { 'Content-Type': 'application/json', ...getContext()?.getRequestHeaders?.() };
    const response = await original('/api/plugins/chat-safe/' + endpoint, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      let message = '서버 보호가 연결되지 않았습니다. 서버 설치 후 재시작해 주세요.';
      try { message = (await response.json()).message || message; } catch (_) {}
      throw new Error(message);
    }
    return response;
  }
  const api = window.__chatSafeStorage = {
    status: () => ({ server, pending: pending ? { before: pending.before, after: pending.after } : null, lastMessage }),
    diagnosticReport: () => JSON.stringify(diagnostics.report(server), null, 2),
    async refreshStatus() {
      try { server = await (await pluginRequest('status')).json(); }
      catch (_) { server = { active: false }; }
      changed(); return server;
    },
    async approvePending() {
      const saved = pending;
      if (!saved) throw new Error('확인할 변경이 없습니다.');
      if (!matchesCurrentSave(saved.key, saved.body, saved.group)) {
        pending = null; changed(); throw new Error('화면이나 대화가 바뀌었습니다. 이전 변경을 재전송하지 않았습니다.');
      }
      if (!confirmReduction(saved.before, saved.after, true)) return;
      if (!matchesCurrentSave(saved.key, saved.body, saved.group)) {
        pending = null; changed(); throw new Error('화면이나 대화가 바뀌었습니다. 이전 변경을 재전송하지 않았습니다.');
      }
      const request = new Request(saved.request);
      request.headers.set('X-Chat-Safe-Approval', saved.approval);
      const trace = observe('start', saved.key, false, saved.group, saved.body, baselines.get(saved.key));
      let response, data;
      try {
        response = await original(request);
        observe('headers', trace, response);
        data = await response.json();
      } catch (error) { observe('failed', trace, response ? 'INVALID_RESPONSE' : 'NETWORK_ERROR', response?.status); throw error; }
      if (!response.ok) { observe('failed', trace, data.code, response.status, data.diagnostic); pending = null; changed(data.message); throw new Error(data.message || '변경이 저장되지 않았습니다.'); }
      baselines.set(saved.key, { count: rows(saved.body.chat, saved.group).length, data: rows(saved.body.chat, saved.group), metadata: copyMetadata(saved.body.chat, saved.group), revision: response.headers.get('X-Chat-Safe-Revision') });
      pending = null; changed('확인한 변경을 저장했습니다. 이전 내용은 복구본에 남아 있습니다.');
      observe('saved', trace);
    },
    async showSnapshots(container) {
      const selected = target();
      const result = await (await pluginRequest('snapshots', selected)).json();
      container.replaceChildren();
      const text = document.createElement('p');
      text.textContent = result.total ? `복구본 ${result.total}개 · 최근 200개까지 표시합니다. 내려받은 JSONL은 채팅 가져오기로 별도 방에 복원할 수 있습니다.` : '이 방의 복구본이 아직 없습니다.';
      container.append(text);
      for (const entry of result.snapshots) {
        const button = document.createElement('button'); button.className = 'menu_button';
        button.textContent = `${new Date(entry.savedAt).toLocaleString()} · ${Math.ceil(entry.bytes / 1024)} KB · 내려받기`;
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const response = await pluginRequest('download', { ...selected, snapshot: entry.id });
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement('a'); link.href = url; link.download = 'Chat-Safe-' + entry.savedAt.replace(/[:.]/g, '-') + '.jsonl';
            document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
          } catch (error) { changed(error.message); }
          finally { button.disabled = false; }
        });
        container.append(button);
      }
    },
    dispose() {
      disposed = true;
      for (const tickets of loading.values()) for (const ticket of tickets) ticket.finish(false);
      loading.clear();
      if (window.fetch === guarded) window.fetch = original;
      delete window.__chatSafeStorage;
    },
  };
  window.fetch = guarded;
  return api;
}
