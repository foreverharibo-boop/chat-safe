// Only explicit diagnostic fields leave this module. Reports never include request
// bodies, chat text, chat filenames, identity values, revision tokens, headers or server messages.
import { metadataRelation } from './metadata-compare.js';
export const DIAGNOSTICS_VERSION = '1.1.6';
// Stack traces may contain hostnames, query credentials or local paths. Export
// only same-origin SillyTavern JavaScript paths and numeric source locations.
export function sanitizeCallers(stack, origin) {
    const callers = [];
    if (typeof stack !== 'string') return callers;
    for (const line of stack.split('\n').slice(0, 100)) {
        const match = line.match(/(https?:\/\/[^\s)]+):(\d+):(\d+)\)?\s*$/);
        if (!match) continue;
        let url;
        try { url = new URL(match[1]); } catch (_) { continue; }
        const path = url.pathname;
        if (url.origin !== origin || path.length > 240 || !/^\/(?:script\.js|scripts\/[A-Za-z0-9_./-]+\.(?:js|mjs))$/.test(path)) continue;
        if (/\/third-party\/chat-safe\/(?:storage-guard|guard|diagnostics)\.js$/.test(path)) continue;
        const entry = { source: path.slice(1), line: Number(match[2]), column: Number(match[3]) };
        if (!Number.isSafeInteger(entry.line) || !Number.isSafeInteger(entry.column)) continue;
        if (!callers.some(other => other.source === entry.source && other.line === entry.line && other.column === entry.column)) callers.push(entry);
        if (callers.length === 64) break;
    }
    return callers;
}
export function captureCallers(origin) {
    const descriptor = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
    let stack;
    try {
        // V8 defaults to ten frames: transport wrappers can occupy them all.
        // Raise the bound only for this synchronous capture, then restore it.
        try { Error.stackTraceLimit = 80; } catch (_) {}
        stack = new Error().stack;
    } finally {
        try {
            if (descriptor) Object.defineProperty(Error, 'stackTraceLimit', descriptor);
            else delete Error.stackTraceLimit;
        } catch (_) {}
    }
    return sanitizeCallers(stack, origin);
}
const codes = new Set(['INVALID_BODY', 'READ_FAILED', 'INVALID_CHAT', 'INVALID_HEADER', 'CHAT_SHRANK', 'STALE_CHAT', 'RELOAD_REQUIRED', 'CHAT_ID_MISMATCH', 'INVALID_PATH', 'UNAUTHORIZED', 'BACKUP_FAILED', 'PROTECTION_FAILED', 'DESTINATION_EXISTS', 'NETWORK_ERROR', 'HTTP_ERROR', 'INVALID_RESPONSE', 'CHAT_LOADING', 'CHAT_LOADING_METADATA_CONFLICT']);
function identityState(value, group) {
    if (group) return 'not-applicable';
    if (value === undefined || value === null || value === '') return 'missing';
    return typeof value === 'string' ? 'present' : 'invalid-type';
}
function comparison(previous, incoming, group) {
    if (group) return 'not-applicable';
    if (identityState(incoming, false) === 'missing') return 'incoming-missing';
    if (!previous) return 'no-read-observed';
    if (identityState(previous.identity, false) === 'missing') return 'read-missing';
    return previous.identity === incoming ? 'same' : 'different';
}
function serverDetails(value) {
    if (!value || typeof value !== 'object') return null;
    const result = {};
    for (const key of ['storedMessageCount', 'incomingMessageCount']) {
        if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
    }
    for (const key of ['contentMatchesStored', 'expectedRevisionMatchesStored']) {
        if (typeof value[key] === 'boolean' || value[key] === null) result[key] = value[key];
    }
    for (const key of ['storedIdentity', 'incomingIdentity']) {
        if (['present', 'missing', 'invalid-type'].includes(value[key])) result[key] = value[key];
    }
    if (['incoming-missing', 'different', 'invalid-type'].includes(value.identityComparison)) result.identityComparison = value.identityComparison;
    return Object.keys(result).length ? result : null;
}
export function createDiagnostics(getContext, getCurrentKey, changed = () => {}) {
    const events = [], rooms = new Map(), reads = new Map(), inFlight = new Map();
    let sequence = 0, requestSequence = 0, roomSequence = 0, lastFailure = null;
    function room(key) {
        if (!rooms.has(key)) rooms.set(key, `room-${++roomSequence}`);
        return rooms.get(key);
    }
    function append(request, event, detail = {}) {
        let ctx;
        try { ctx = getContext(); } catch (_) {}
        let current = null;
        try { current = getCurrentKey(ctx); } catch (_) {}
        const entry = {
            sequence: ++sequence, time: new Date().toISOString(), request: request?.id ?? null,
            room: request?.room ?? null, event,
            currentRoomMatches: request && current ? current === request.key : null,
            currentMessageCount: Array.isArray(ctx?.chat) ? ctx.chat.length : null,
            ...detail,
        };
        events.push(entry);
        if (events.length > 100) events.shift();
        return entry;
    }
    function finishRead(request) {
        if (!request?.read || request.finished) return;
        request.finished = true;
        const count = (inFlight.get(request.key) || 1) - 1;
        if (count) inFlight.set(request.key, count); else inFlight.delete(request.key);
    }
    return {
        captureDispatch() {
            let ctx;
            try { ctx = getContext(); } catch (_) {}
            return { time: Date.now(), key: getCurrentKey(ctx), count: Array.isArray(ctx?.chat) ? ctx.chat.length : null };
        },
        start(key, read, group, body, baseline, dispatch, callers = []) {
            const previous = reads.get(key);
            const request = { id: ++requestSequence, key, room: room(key), read, group, finished: false };
            const incoming = !group ? body.chat?.[0]?.chat_metadata?.integrity : undefined;
            append(request, read ? 'read-start' : 'save-start', {
                group, readsInFlight: inFlight.get(key) || 0,
                baselineAvailable: !!baseline, revisionAvailable: !!baseline?.revision,
                baselineMessageCount: baseline?.count ?? null,
                lastReadRequest: previous?.request ?? null,
                millisecondsSinceRead: previous ? Date.now() - previous.time : null,
                ...(!read ? {
                    dispatchMessageCount: dispatch?.count ?? null,
                    dispatchRoomMatches: dispatch?.key ? dispatch.key === key : null,
                    requestInspectionMilliseconds: dispatch ? Math.max(0, Date.now() - dispatch.time) : null,
                    callers,
                    incomingMessageCount: Array.isArray(body.chat) ? Math.max(0, body.chat.length - (group ? 0 : 1)) : null,
                    incomingIdentity: identityState(incoming, group),
                    incomingMetadataKeyCount: !group && body.chat?.[0]?.chat_metadata && typeof body.chat[0].chat_metadata === 'object' ? Object.keys(body.chat[0].chat_metadata).length : null,
                    metadataComparedWithBaseline: group ? 'not-applicable' : metadataRelation(body.chat?.[0]?.chat_metadata, baseline?.metadata),
                    identityComparedWithLastRead: comparison(previous, incoming, group),
                } : {}),
            });
            if (read) inFlight.set(key, (inFlight.get(key) || 0) + 1);
            return request;
        },
        headers(request, response) {
            append(request, 'response', { status: response.status, revisionAvailable: !!response.headers.get('X-Chat-Safe-Revision') });
        },
        parsed(request, data, count) {
            finishRead(request);
            const identity = request.group ? undefined : data?.[0]?.chat_metadata?.integrity;
            reads.set(request.key, { identity, count, request: request.id, time: Date.now() });
            append(request, 'read-parsed', { messageCount: count, identity: identityState(identity, request.group) });
            changed();
        },
        saved(request) { append(request, 'save-ok'); changed(); },
        deferred(request) { append(request, 'empty-save-waiting-for-read'); changed(); },
        metadataChecked(request, relation) {
            append(request, 'empty-save-metadata-checked', { metadataComparedWithBaseline: relation });
        },
        skipped(request, count, stale = false, transient = false) {
            append(request, transient ? 'loading-transient-save-skipped' : stale ? 'stale-empty-save-skipped' : 'loading-empty-save-skipped', {
                saved: false, loadedMessageCount: count,
                ...(transient ? { transientMetadataDiscarded: true } : {}),
            });
            changed();
        },
        failed(request, code, status, diagnostic) {
            finishRead(request);
            const error = append(request, 'failed', {
                code: codes.has(code) ? code : 'HTTP_ERROR',
                status: Number.isInteger(status) ? status : null,
                serverDiagnostic: serverDetails(diagnostic),
            });
            // Preserve the failure and its preceding sequence even if later activity
            // fills the rolling log. Everything copied here is already sanitized.
            lastFailure = { error, events: events.slice(-40) };
            changed();
        },
        report(server) {
            return {
                report: 'CHAT_SAFE_DIAGNOSTIC', extensionVersion: DIAGNOSTICS_VERSION,
                capturedAt: new Date().toISOString(),
                server: { active: !!server?.active, version: typeof server?.version === 'string' && /^\d+\.\d+\.\d+$/.test(server.version) ? server.version : null, identityDiagnostics: server?.identityDiagnostics === true },
                notice: '현재 페이지에서 관찰한 최근 100건과 마지막 오류 직전 기록입니다. 새로고침하면 초기화됩니다. room 번호는 임시 구분자이며 실제 방 이름·대화 본문·식별값·인증정보는 포함하지 않습니다. callers에는 확인 가능한 실리/확장 JavaScript 상대 경로와 줄 번호만 포함합니다. 호출 경로는 중간 처리 코드를 포함할 수 있어 원인 확장을 확정하는 정보는 아닙니다. lastRead 비교는 브라우저 관찰값이고 serverDiagnostic은 차단 당시 서버 파일과의 비교입니다.',
                lastFailure, events: events.slice(),
            };
        },
    };
}
