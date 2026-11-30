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
                <div class="chat-safe-actions">
                    <button type="button" class="menu_button" id="chat-safe-refresh">연결 다시 확인</button>
                    <button type="button" class="menu_button" id="chat-safe-backups">현재 방 복구본</button>
                    <button type="button" class="menu_button" id="chat-safe-approve" hidden>차단된 변경 확인</button>
                </div>
                <p id="chat-safe-last-message" role="status"></p>
                <div id="chat-safe-snapshots"></div>
                <details><summary>서버 보호 설치 방법</summary>
                    <p>실리태번 폴더에서 아래 명령을 실행한 뒤 서버를 재시작해 주세요. 업데이트 후에도 같은 명령으로 서버 보호를 갱신할 수 있습니다.</p>
                    <code>node public/scripts/extensions/third-party/chat-safe/scripts/install-server.cjs</code>
                    <p>확장 폴더 이름이 다르면 해당 이름으로 바꿔 주세요. 복구본은 자동으로 지우지 않으므로 저장 공간이 늘어날 수 있습니다.</p>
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
