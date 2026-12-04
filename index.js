import { installChatSafe } from './guard.js';
import { installStorageGuard } from './storage-guard.js';

let guard;
let storage;
export function init() {
    const context = SillyTavern.getContext();
    const settings = context.extensionSettings.chat_safe ??= { enabled: true };
    if (typeof settings.enabled !== 'boolean') settings.enabled = true;
    storage = installStorageGuard(renderStatus);
    guard = installChatSafe(settings.enabled);
    if (document.getElementById('chat-safe-settings')) return;
    const container = document.getElementById('extensions_settings');
    if (!container) return;
    const panel = document.createElement('div');
    panel.id = 'chat-safe-settings';
    panel.className = 'chat-safe-settings';
    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>챗 세이프</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="chat-safe-enabled">
                    <input id="chat-safe-enabled" type="checkbox">
                    <span>채팅 전환 보호</span>
                </label>
                <p>채팅을 불러오거나 닫는 동안 다른 채팅 열기·닫기·새 채팅 클릭을 잠시 막습니다.</p>
                <p>로딩 중에는 목록이 흐려지고, 다시 누르면 안내가 표시됩니다. 완료 후에는 다시 누르실 수 있습니다.</p>
                <hr>
                <b>채팅 저장 보호</b>
                <p id="chat-safe-server-status">서버 보호 연결을 확인하고 있습니다.</p>
                <p>저장 보호는 채팅 전환 보호와 별개입니다. 서버 보호를 설치하면 읽기 실패·대화 감소·다른 창의 이전 내용 덮어쓰기를 검사하고, 변경 전 복구본을 보관합니다.</p>
                <p>메시지를 삭제하면 저장 전에 확인창이 나타납니다. 직접 삭제한 내용이 맞으면 확인을 눌러 저장해 주세요.</p>
                <div class="chat-safe-actions">
                    <button type="button" class="menu_button" id="chat-safe-refresh">연결 다시 확인</button>
                    <button type="button" class="menu_button" id="chat-safe-backups">현재 방 복구본</button>
                    <button type="button" class="menu_button" id="chat-safe-approve" hidden>차단된 변경 확인</button>
                </div>
                <p id="chat-safe-last-message" role="status"></p>
                <div id="chat-safe-snapshots"></div>
                <details id="chat-safe-diagnostics">
                    <summary>진단 로그 보기</summary>
                    <p>오류와 확인 가능한 저장 호출 코드 위치를 자동 기록합니다. 최근 100건과 마지막 오류 기록을 복사할 수 있습니다. 대화 본문·방 이름·API 키는 포함하지 않으며, 새로고침하면 초기화됩니다.</p>
                    <p id="chat-safe-diagnostic-summary" role="status"></p>
                    <div class="chat-safe-actions">
                        <button type="button" class="menu_button" id="chat-safe-copy-log">진단 로그 복사</button>
                    </div>
                    <textarea id="chat-safe-diagnostic-output" class="text_pole" readonly aria-label="챗 세이프 진단 로그" spellcheck="false"></textarea>
                    <p id="chat-safe-copy-status" role="status"></p>
                </details>
                <details><summary>서버 보호 설치 방법</summary>
                    <p>실리태번 폴더에서 설치 위치에 맞는 명령을 실행한 뒤 서버를 재시작해 주세요. 기본 사용자에게 설치한 경우:</p>
                    <code>node data/default-user/extensions/chat-safe/scripts/install-server.cjs</code>
                    <p>전체 사용자용으로 설치한 경우:</p>
                    <code>node public/scripts/extensions/third-party/chat-safe/scripts/install-server.cjs</code>
                    <p>사용자·확장 폴더 이름이 다르면 실제 경로로 바꿔 주세요. 서버 보호 업데이트에도 같은 명령을 사용합니다. 복구본은 자동으로 지우지 않으므로 저장 공간이 늘어날 수 있습니다.</p>
                </details>
            </div>
        </div>`;
    const toggle = panel.querySelector('input');
    toggle.checked = settings.enabled;
    toggle.addEventListener('change', () => {
        settings.enabled = toggle.checked;
        guard.setEnabled(settings.enabled);
        context.saveSettingsDebounced();
    });
    container.appendChild(panel);
    panel.querySelector('#chat-safe-refresh').addEventListener('click', () => storage.refreshStatus());
    panel.querySelector('#chat-safe-backups').addEventListener('click', () => storage.showSnapshots(panel.querySelector('#chat-safe-snapshots')).catch(showError));
    panel.querySelector('#chat-safe-approve').addEventListener('click', () => storage.approvePending().catch(showError));
    panel.querySelector('#chat-safe-diagnostics').addEventListener('toggle', () => renderDiagnostics());
    panel.querySelector('#chat-safe-copy-log').addEventListener('click', async () => {
        const output = panel.querySelector('#chat-safe-diagnostic-output');
        const status = panel.querySelector('#chat-safe-copy-status');
        const report = storage.diagnosticReport();
        output.value = report;
        let copied = false;
        try { await navigator.clipboard.writeText(report); copied = true; }
        catch (_) {
            output.focus(); output.select(); output.setSelectionRange(0, output.value.length);
            try { copied = document.execCommand('copy'); } catch (_) {}
        }
        status.textContent = copied ? '진단 로그를 복사했습니다.' : '자동 복사를 사용할 수 없습니다. 선택된 로그를 길게 눌러 복사해 주세요.';
    });
    storage.refreshStatus();
}

function showError(error) {
    const element = document.getElementById('chat-safe-last-message');
    if (element) element.textContent = error.message;
}
function renderStatus(status) {
    const element = document.getElementById('chat-safe-server-status');
    if (element) element.textContent = status.server?.active
        ? `서버 저장 보호 작동 중 · ${status.server.version}`
        : '서버 저장 보호 미연결 · 현재는 이 화면에서 관찰한 읽기 실패와 대화 감소만 차단합니다.';
    const approval = document.getElementById('chat-safe-approve');
    if (approval) approval.hidden = !status.pending;
    const last = document.getElementById('chat-safe-last-message');
    if (last) last.textContent = status.lastMessage;
    renderDiagnostics();
}

function renderDiagnostics() {
    const details = document.getElementById('chat-safe-diagnostics');
    if (!details?.open || !storage) return;
    const text = storage.diagnosticReport();
    const report = JSON.parse(text);
    const failure = report.lastFailure;
    let summary = '아직 기록된 오류가 없습니다. 문제의 채팅을 연 뒤 이 로그를 복사해 주세요.';
    if (failure) {
        const diagnostic = failure.error.serverDiagnostic;
        summary = `마지막 오류: ${failure.error.code}`;
        if (failure.error.code === 'CHAT_SHRANK') {
            const start = failure.events.find(event => event.request === failure.error.request && event.event === 'save-start');
            if (start) summary += ` · 화면 ${start.currentMessageCount ?? '?'}개 / 저장 요청 ${start.incomingMessageCount ?? '?'}개: 대화가 줄어드는 저장을 차단했습니다.`;
            const recovered = report.events.find(event => event.sequence > failure.error.sequence && event.room === failure.error.room && event.event === 'save-ok');
            if (recovered) summary += ' 이후 같은 방의 정상 저장이 성공했습니다.';
        }
        if (failure.error.code === 'CHAT_ID_MISMATCH') {
            if (diagnostic?.identityComparison) {
                const reasons = { 'incoming-missing': '저장 요청에 방 식별값이 없습니다.', 'different': '서버 파일과 저장 요청의 방 식별값이 다릅니다.', 'invalid-type': '저장 요청의 방 식별값 형식이 올바르지 않습니다.' };
                summary += ' · 서버 확인: ' + reasons[diagnostic.identityComparison];
            } else {
                summary += ' · 서버 상세 비교 정보가 없습니다. 서버 보호를 업데이트하면 식별값 누락과 불일치를 구분할 수 있습니다.';
            }
        }
    }
    details.querySelector('#chat-safe-diagnostic-summary').textContent = summary;
    const output = details.querySelector('#chat-safe-diagnostic-output');
    if (document.activeElement !== output) output.value = text;
}

export function dispose() {
    guard?.dispose();
    guard = null;
    storage?.dispose();
    storage = null;
    document.getElementById('chat-safe-settings')?.remove();
}

// Older ST versions activate extensions by loading their module; newer releases
// also call the manifest activate hook. init is deliberately idempotent.
jQuery(() => init());
