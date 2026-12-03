'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const VERSION = '1.1.2';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
class ProtectionError extends Error {
  constructor(code, message, status = 409, details = {}) { super(message); Object.assign(this, { code, status, details }); }
}
function fail(code, message, status = 409, details) { throw new ProtectionError(code, message, status, details); }
function validateChat(chat, group = false) {
  if (!Array.isArray(chat)) fail('INVALID_CHAT', '채팅 형식이 올바르지 않아 저장을 막았습니다.', 400);
  if (!group && (!object(chat[0]) || !object(chat[0].chat_metadata) || 'mes' in chat[0])) {
    fail('INVALID_HEADER', '채팅 머리말이 올바르지 않아 저장을 막았습니다.', 400);
  }
  const messages = group ? chat : chat.slice(1);
  if (messages.some(m => !object(m) || typeof m.mes !== 'string')) fail('INVALID_CHAT', '읽을 수 없는 메시지가 있어 저장을 막았습니다.', 400);
  return messages;
}
function decode(raw, group) {
  try {
    if (!raw.trim()) fail('READ_FAILED', '기존 채팅 파일이 비어 있습니다. 자동 초기화를 막았습니다.');
    const rows = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
    while (rows.at(-1) === '') rows.pop();
    const chat = rows.map(row => JSON.parse(row));
    // Legacy individual chat headers can omit chat_metadata.
    if (!group && object(chat[0]) && !('mes' in chat[0]) && !chat[0].chat_metadata) chat[0].chat_metadata = {};
    validateChat(chat, group);
    return chat;
  } catch (_) { fail('READ_FAILED', '기존 채팅을 온전히 읽지 못했습니다. 빈 채팅으로 처리하지 않고 저장을 막았습니다.', 503); }
}
function revision(chat, group = false) {
  if (chat === null) return 'missing';
  // Metadata-only updates must not invalidate a writer's content revision.
  const rows = group ? chat : chat.slice(1);
  return hash(JSON.stringify([group ? null : chat[0]?.chat_metadata?.integrity ?? null,
    rows.map(m => [m.mes, m.name, m.is_user, m.is_system, m.send_date, m.swipe_id, m.swipes])]));
}
function safeSegment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\\/\x00-\x1f<>:"|?*]/.test(value) || /[. ]$/.test(value)) {
    fail('INVALID_PATH', '채팅 파일 이름을 확인할 수 없습니다.', 400);
  }
  return value;
}
function within(root, target) {
  const relative = path.relative(root, target);
  return relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}
function noSymlinks(root, target) {
  if (!within(root, target)) fail('INVALID_PATH', '허용되지 않은 채팅 경로입니다.', 400);
  let current = root;
  for (const bit of path.relative(root, target).split(path.sep)) {
    current = path.join(current, bit);
    try { if (fs.lstatSync(current).isSymbolicLink()) fail('INVALID_PATH', '심볼릭 링크 채팅 경로는 보호할 수 없습니다.', 400); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
function targetFor(req, operation) {
  const dirs = req.user?.directories;
  if (!dirs?.chats || !dirs?.groupChats || !dirs?.backups || !req.user?.profile?.handle) fail('UNAUTHORIZED', '로그인이 필요합니다.', 401);
  const b = req.body || {};
  const group = operation.startsWith('/group/') || !!b.is_group;
  const root = path.resolve(group ? dirs.groupChats : dirs.chats);
  let file;
  if (operation.endsWith('/delete')) file = group ? safeSegment(String(b.id ?? '')) + '.jsonl' : safeSegment(b.chatfile);
  else if (operation === '/rename') file = safeSegment(b.original_file);
  else file = safeSegment(group ? String(b.id ?? '') : b.file_name) + '.jsonl';
  if (!file.endsWith('.jsonl')) file += '.jsonl';
  const folder = group ? root : path.join(root, safeSegment(b.avatar_url).replace('.png', ''));
  const filename = path.join(folder, file);
  noSymlinks(root, filename);
  return { filename, root, group, key: hash((group ? 'group:' : 'chat:') + path.relative(root, filename)), backups: path.resolve(dirs.backups), handle: req.user.profile.handle };
}
function load(target) {
  noSymlinks(target.root, target.filename);
  let raw;
  try { raw = fs.readFileSync(target.filename, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { raw: null, chat: null, revision: 'missing' };
    fail('READ_FAILED', '기존 채팅 파일을 읽지 못해 저장을 막았습니다.', 503);
  }
  const chat = decode(raw, target.group);
  return { raw, chat, revision: revision(chat, target.group) };
}
function snapshotDirectory(target) {
  const directory = path.join(target.backups, 'chat-safe', target.key);
  noSymlinks(target.backups, directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}
function snapshot(target, raw) {
  if (raw === null) return null;
  let temp;
  try {
    const directory = snapshotDirectory(target);
    const id = hash(raw);
    const final = path.join(directory, id + '.jsonl');
    noSymlinks(target.backups, final);
    if (fs.existsSync(final)) {
      if (fs.readFileSync(final, 'utf8') !== raw) fail('BACKUP_FAILED', '복구본 검증에 실패했습니다.', 503);
      return id;
    }
    temp = path.join(directory, '.' + crypto.randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, raw, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, final); temp = null;
    if (process.platform !== 'win32') {
      const dirfd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
    }
    // No automatic deletion: a damaged/shortened sequence cannot evict the last healthy copy.
    return id;
  } catch (_) { fail('BACKUP_FAILED', '덮어쓰기 전 복구본을 보관하지 못해 저장을 막았습니다. 저장 공간을 확인해 주세요.', 503); }
  finally { if (temp) { try { fs.unlinkSync(temp); } catch (_) {} } }
}
function createProtection() {
  const locks = new Map(), approvals = new Map(), poisoned = new Set();
  const stats = { blocked: 0, savedSnapshots: 0 };
  async function locked(key, fn) {
    const before = locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = before.then(() => gate);
    locks.set(key, tail);
    await before;
    try { return await fn(); } finally { release(); if (locks.get(key) === tail) locks.delete(key); }
  }
  const header = (req, key) => req.get?.(key) ?? req.headers?.[key.toLowerCase()];
  function errorResponse(res, error) {
    stats.blocked++;
    const known = error instanceof ProtectionError;
    return res.status(known ? error.status : 503).json({ error: 'chat_safe', code: known ? error.code : 'PROTECTION_FAILED', message: known ? error.message : '채팅 보호 확인에 실패해 작업을 중단했습니다.', ...(known ? error.details : {}) });
  }
  function preserve(target, raw) { const id = snapshot(target, raw); if (id) stats.savedSnapshots++; return id; }
  function reductionApproval(req, target, old, incoming) {
    const now = Date.now();
    for (const [key, value] of approvals) if (value.expires < now) approvals.delete(key);
    const fingerprint = hash(JSON.stringify([target.handle, target.filename, old.raw, incoming]));
    const token = header(req, 'X-Chat-Safe-Approval');
    if (token && approvals.get(token)?.fingerprint === fingerprint) { approvals.delete(token); return true; }
    // Bounded tokens, no chat content is retained here.
    if (approvals.size >= 200) approvals.delete(approvals.keys().next().value);
    const approval = crypto.randomUUID();
    approvals.set(approval, { fingerprint, expires: now + 120000 });
    fail('CHAT_SHRANK', '기존 대화보다 메시지가 줄어드는 저장을 차단했습니다. 의도한 삭제일 때만 챗 세이프에서 확인해 주세요.', 409,
      { approval, before: validateChat(old.chat, target.group).length, after: validateChat(incoming, target.group).length });
  }
  function wrap(operation, original) {
    return async function chatSafeRoute(req, res, next) {
      let target;
      try { target = targetFor(req, operation); }
      catch (error) { return errorResponse(res, error); }
      const processRequest = async () => {
        try {
          res.setHeader('X-Chat-Safe-Version', VERSION);
          let old;
          try { old = load(target); }
          catch (error) { poisoned.add(target.filename); throw error; }
          const read = operation.endsWith('/get');
          if (read) {
            // Reads must not wait for backup writes/fsync or re-read a complete
            // snapshot. Preserve the original before content-changing writes,
            // deletion and rename below; a backup failure still blocks those.
            if (old.chat !== null) poisoned.delete(target.filename);
            res.setHeader('X-Chat-Safe-Revision', old.revision);
            // Only true ENOENT may become an empty chat. Bad JSON/IO/zero bytes fail above.
            return res.json(old.chat ?? []);
          }
          if (poisoned.has(target.filename)) fail('READ_FAILED', '이 채팅은 읽기에 실패했습니다. 정상적으로 다시 불러오기 전에는 저장할 수 없습니다.', 503);
          const expected = header(req, 'X-Chat-Safe-Revision');
          if (operation.endsWith('/save') && header(req, 'X-Chat-Safe-Client') && !expected && old.chat !== null) fail('RELOAD_REQUIRED', '저장 기준이 없습니다. 이 채팅을 닫았다가 다시 열어 최신 내용을 불러와 주세요.');
          if (expected && expected !== old.revision) fail('STALE_CHAT', '다른 창이나 작업이 먼저 채팅을 바꿨습니다. 현재 화면을 저장하지 말고 최신 채팅을 다시 불러와 주세요.');
          if (operation.endsWith('/save')) {
            const incoming = req.body.chat;
            const messages = validateChat(incoming, target.group);
            if (old.chat !== null) {
              const previous = validateChat(old.chat, target.group);
              const oldIdentity = !target.group && old.chat[0]?.chat_metadata?.integrity;
              const newIdentity = !target.group && incoming[0]?.chat_metadata?.integrity;
              if (oldIdentity && newIdentity !== oldIdentity) {
                const state = value => value == null || value === '' ? 'missing' : typeof value === 'string' ? 'present' : 'invalid-type';
                const incomingIdentity = state(newIdentity);
                const identityComparison = incomingIdentity === 'missing' ? 'incoming-missing' : incomingIdentity === 'invalid-type' ? 'invalid-type' : 'different';
                const message = identityComparison === 'incoming-missing'
                  ? '저장 요청에 방 식별값이 없어 저장을 차단했습니다. 챗 세이프의 진단 로그를 확인해 주세요.'
                  : identityComparison === 'invalid-type'
                    ? '저장 요청의 방 식별값 형식이 올바르지 않아 차단했습니다. 챗 세이프의 진단 로그를 확인해 주세요.'
                    : '서버 파일과 저장 요청의 방 식별값이 달라 저장을 차단했습니다. 챗 세이프의 진단 로그를 확인해 주세요.';
                fail('CHAT_ID_MISMATCH', message, 409, { diagnostic: {
                  storedIdentity: state(oldIdentity), incomingIdentity, identityComparison,
                  storedMessageCount: previous.length, incomingMessageCount: messages.length,
                  contentMatchesStored: revision([old.chat[0], ...messages], false) === old.revision,
                  expectedRevisionMatchesStored: expected ? expected === old.revision : null,
                } });
              }
              // Save original bytes, even when refusing a reset. force:true cannot bypass protection.
              if (revision(incoming, target.group) !== old.revision) preserve(target, old.raw);
              if (messages.length < previous.length) reductionApproval(req, target, old, incoming);
            }
            // Preflight directory errors before delegating to ST's original persistence/backup code.
            fs.mkdirSync(path.dirname(target.filename), { recursive: true });
            res.setHeader('X-Chat-Safe-Revision', revision(incoming, target.group));
          } else {
            // Normal ST confirmation remains responsible for explicit file deletion/rename.
            preserve(target, old.raw);
            if (operation === '/rename') {
              const destination = path.join(path.dirname(target.filename), safeSegment(req.body.renamed_file));
              noSymlinks(target.root, destination);
              if (fs.existsSync(destination)) fail('DESTINATION_EXISTS', '같은 이름의 채팅이 이미 있습니다. 덮어쓰지 않았습니다.');
            }
          }
          // Route handlers in supported ST versions are async functions (or synchronous).
          // Holding the lock until they return closes the check/backup/write race across clients.
          return await original(req, res, next);
        } catch (error) { return errorResponse(res, error); }
      };
      // Rename takes both file locks in stable order, including its destination.
      let keys = [target.filename];
      if (operation === '/rename') {
        try { keys.push(path.join(path.dirname(target.filename), safeSegment(req.body.renamed_file))); }
        catch (error) { return errorResponse(res, error); }
      }
      keys = [...new Set(keys)].sort();
      const run = index => index === keys.length ? processRequest() : locked(keys[index], () => run(index + 1));
      return run(0);
    };
  }
  function list(req, res) {
    try {
      const target = targetFor(req, req.body?.is_group ? '/group/get' : '/get');
      const directory = snapshotDirectory(target);
      const entries = fs.readdirSync(directory).filter(name => /^[a-f0-9]{64}\.jsonl$/.test(name)).map(name => {
        const file = path.join(directory, name); noSymlinks(target.backups, file);
        const stat = fs.statSync(file);
        return { id: name.slice(0, -6), savedAt: stat.mtime.toISOString(), bytes: stat.size };
      }).sort((a,b) => b.savedAt.localeCompare(a.savedAt));
      return res.json({ snapshots: entries.slice(0, 200), total: entries.length });
    } catch (error) { return errorResponse(res, error); }
  }
  function download(req, res) {
    try {
      const target = targetFor(req, req.body?.is_group ? '/group/get' : '/get');
      if (!/^[a-f0-9]{64}$/.test(req.body.snapshot || '')) fail('INVALID_SNAPSHOT', '복구본을 선택해 주세요.', 400);
      const file = path.join(snapshotDirectory(target), req.body.snapshot + '.jsonl');
      noSymlinks(target.backups, file);
      const raw = fs.readFileSync(file, 'utf8');
      if (hash(raw) !== req.body.snapshot) fail('BACKUP_FAILED', '복구본 검증에 실패했습니다.', 503);
      return res.type('application/octet-stream').send(raw);
    } catch (error) { return errorResponse(res, error); }
  }
  return { wrap, list, download, stats, locked };
}
module.exports = { VERSION, ProtectionError, createProtection, decode, revision, targetFor, snapshot, load };
