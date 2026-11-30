import { installChatSafe } from './guard.js';

let guard;
export function init() {
    const context = SillyTavern.getContext();
    const settings = context.extensionSettings.chat_safe ??= { enabled: true };
    if (typeof settings.enabled !== 'boolean') settings.enabled = true;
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
                <small>채팅 백업·복구 기능은 포함하지 않습니다. 앱에서도 이 설정을 사용합니다.</small>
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
}

export function dispose() {
    guard?.dispose();
    guard = null;
    document.getElementById('chat-safe-settings')?.remove();
}

// Older ST versions activate extensions by loading their module; newer releases
// also call the manifest activate hook. init is deliberately idempotent.
jQuery(() => init());
