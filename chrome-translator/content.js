if (window.__syncLinguaInjected) {
    console.log("SyncLingua content.js уже внедрен");
} else {
    window.__syncLinguaInjected = true;

    let subtitleDiv = null;
    let hideTimeout = null;
    let isDragging = false;
    let isTranslationActive = false;
    let controlPanel = null;

    let subtitleDivOut = null;
    let hideTimeoutOut = null;
    let isDraggingOut = false;

    function safeSendMessage(msg) {
        try {
            return chrome.runtime.sendMessage(msg).catch((err) => {
                console.warn('[SyncLingua] sendMessage error:', err);
                return null;
            });
        } catch (err) {
            console.warn('[SyncLingua] Extension context invalidated — обновите вкладку (F5).', err);
            return Promise.resolve(null);
        }
    }

    function safeStorageGet(keys, cb) {
        try {
            chrome.storage.local.get(keys, (res) => cb(res || {}));
        } catch (err) {
            console.warn('[SyncLingua] storage.get — обновите вкладку (F5):', err);
            cb({});
        }
    }

    function safeStorageSet(obj) {
        try {
            chrome.storage.local.set(obj).catch((err) => {
                console.warn('[SyncLingua] storage.set error:', err);
            });
        } catch (err) {
            console.warn('[SyncLingua] storage.set — обновите вкладку (F5):', err);
        }
    }

    let currentSettings = {
        show: true, size: '24', opacity: '0.4', color: '#ffffff',
        position: { x: 50, y: 85 }
    };

    let currentSettingsOut = {
        show: true, size: '18', opacity: '0.55', color: '#c8e6c9',
        position: { x: 50, y: 12 }
    };

    safeStorageGet(['showSubs', 'subSize', 'subOpacity', 'subColor', 'subPosition'], (res) => {
        currentSettings.show = res.showSubs ?? true;
        currentSettings.size = res.subSize ?? '24';
        currentSettings.opacity = res.subOpacity ?? '0.4';
        currentSettings.color = res.subColor ?? '#ffffff';
        if (res.subPosition) currentSettings.position = res.subPosition;
        if (subtitleDiv) updateStyle();
    });

    safeStorageGet(['showOutSubs'], (res) => {
        currentSettingsOut.show = res.showOutSubs ?? true;
        if (subtitleDivOut) updateStyleOut();
    });

    // ==========================================
    // 1. СУБТИТРЫ IN (собеседник)
    // ==========================================
    function updateStyle() {
        if (!subtitleDiv) return;
        subtitleDiv.style.setProperty('font-size', `${currentSettings.size}px`, 'important');
        subtitleDiv.style.setProperty('background', `rgba(0, 0, 0, ${currentSettings.opacity})`, 'important');
        subtitleDiv.style.setProperty('color', currentSettings.color, 'important');
        subtitleDiv.style.setProperty('display', currentSettings.show ? 'block' : 'none', 'important');
        subtitleDiv.style.setProperty('left', `${currentSettings.position.x}%`, 'important');
        subtitleDiv.style.setProperty('top', `${currentSettings.position.y}%`, 'important');
    }

    function updateStyleOut() {
        if (!subtitleDivOut) return;
        subtitleDivOut.style.setProperty('font-size', `${currentSettingsOut.size}px`, 'important');
        subtitleDivOut.style.setProperty('background', `rgba(10, 30, 20, ${currentSettingsOut.opacity})`, 'important');
        subtitleDivOut.style.setProperty('color', currentSettingsOut.color, 'important');
        subtitleDivOut.style.setProperty('display', currentSettingsOut.show ? 'block' : 'none', 'important');
        subtitleDivOut.style.setProperty('left', `${currentSettingsOut.position.x}%`, 'important');
        subtitleDivOut.style.setProperty('top', `${currentSettingsOut.position.y}%`, 'important');
    }

    function hideSubtitleIn() {
        clearTimeout(hideTimeout);
        if (!subtitleDiv) return;
        subtitleDiv.style.setProperty('opacity', '0', 'important');
        subtitleDiv.style.setProperty('pointer-events', 'none', 'important');
        subtitleDiv.textContent = '';
    }

    function hideSubtitleOut() {
        clearTimeout(hideTimeoutOut);
        if (!subtitleDivOut) return;
        subtitleDivOut.style.setProperty('opacity', '0', 'important');
        subtitleDivOut.style.setProperty('pointer-events', 'none', 'important');
        subtitleDivOut.textContent = '';
    }

    function waitForPlayerAndInit() {
        if (document.querySelector('.html5-video-player') || document.querySelector('video')) {
            initSubtitles();
            initSubtitlesOut();
            return;
        }
        if (!window.playerObserver) {
            window.playerObserver = new MutationObserver(() => {
                const p = document.querySelector('.html5-video-player') || document.querySelector('video')?.parentElement;
                if (p) {
                    window.playerObserver.disconnect();
                    window.playerObserver = null;
                    initSubtitles();
                    initSubtitlesOut();
                }
            });
            window.playerObserver.observe(document.body, { childList: true, subtree: true });
        }
    }

    function initSubtitles() {
        if (subtitleDiv) return;

        subtitleDiv = document.createElement('div');
        subtitleDiv.id = 'synclingua-subtitle-overlay';

        const style = document.createElement('style');
        style.innerHTML = `
            #synclingua-subtitle-overlay {
                position: absolute; z-index: 2147483647;
                padding: 8px 20px; border-radius: 8px;
                font-family: 'Segoe UI', Roboto, Arial, sans-serif;
                font-weight: 600; text-align: center; max-width: 80%;
                word-wrap: break-word; box-sizing: border-box;
                text-shadow: 1px 1px 2px rgba(0,0,0,1), -1px -1px 0 rgba(0,0,0,1), 1px -1px 0 rgba(0,0,0,1), -1px 1px 0 rgba(0,0,0,1), 1px 1px 0 rgba(0,0,0,1);
                backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
                box-shadow: 0 4px 10px rgba(0,0,0,0.3);
                cursor: grab; pointer-events: none;
                transition: opacity 0.2s ease, background 0.2s ease;
                opacity: 0; user-select: none;
                transform: translate(-50%, -50%);
            }
            #synclingua-subtitle-overlay:active { cursor: grabbing; }
        `;
        document.head.appendChild(style);

        const player = document.querySelector('.html5-video-player')
                    || document.querySelector('video')?.parentElement
                    || document.body;
        player.appendChild(subtitleDiv);
        updateStyle();

        let startX, startY, initialX, initialY;
        subtitleDiv.addEventListener('pointerdown', (e) => {
            isDragging = true; subtitleDiv.style.cursor = 'grabbing';
            subtitleDiv.setPointerCapture(e.pointerId);
            e.preventDefault(); e.stopPropagation();
            startX = e.clientX; startY = e.clientY;
            const rect = subtitleDiv.getBoundingClientRect();
            const parentRect = player.getBoundingClientRect();
            initialX = rect.left + rect.width / 2 - parentRect.left;
            initialY = rect.top + rect.height / 2 - parentRect.top;
        });
        subtitleDiv.addEventListener('pointermove', (e) => {
            if (!isDragging) return;
            e.preventDefault(); e.stopPropagation();
            const parentRect = player.getBoundingClientRect();
            let newX = initialX + (e.clientX - startX);
            let newY = initialY + (e.clientY - startY);
            const halfWidth = subtitleDiv.offsetWidth / 2;
            const halfHeight = subtitleDiv.offsetHeight / 2;
            newX = Math.max(halfWidth, Math.min(parentRect.width - halfWidth, newX));
            newY = Math.max(halfHeight, Math.min(parentRect.height - halfHeight, newY));
            currentSettings.position = { x: (newX / parentRect.width) * 100, y: (newY / parentRect.height) * 100 };
            subtitleDiv.style.setProperty('left', `${currentSettings.position.x}%`, 'important');
            subtitleDiv.style.setProperty('top', `${currentSettings.position.y}%`, 'important');
        });
        subtitleDiv.addEventListener('pointerup', (e) => {
            isDragging = false; subtitleDiv.style.cursor = 'grab';
            subtitleDiv.releasePointerCapture(e.pointerId);
            e.preventDefault(); e.stopPropagation();
            safeStorageSet({ subPosition: currentSettings.position });
        });
        subtitleDiv.addEventListener('click', (e) => e.stopPropagation());

        if (player !== document.body) {
            const observer = new MutationObserver(() => {
                if (subtitleDiv && !player.contains(subtitleDiv)) player.appendChild(subtitleDiv);
            });
            observer.observe(player, { childList: true, subtree: false });
        }
    }

    function initSubtitlesOut() {
        if (subtitleDivOut) return;

        subtitleDivOut = document.createElement('div');
        subtitleDivOut.id = 'synclingua-subtitle-out';

        const style = document.createElement('style');
        style.innerHTML = `
            #synclingua-subtitle-out {
                position: absolute; z-index: 2147483647;
                padding: 4px 12px; border-radius: 6px;
                font-family: 'Segoe UI', Roboto, Arial, sans-serif;
                font-weight: 600; text-align: center; max-width: 60%;
                word-wrap: break-word; box-sizing: border-box;
                text-shadow: 1px 1px 2px rgba(0,0,0,1), -1px -1px 0 rgba(0,0,0,1), 1px -1px 0 rgba(0,0,0,1), -1px 1px 0 rgba(0,0,0,1), 1px 1px 0 rgba(0,0,0,1);
                backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
                box-shadow: 0 4px 10px rgba(0,0,0,0.3);
                cursor: grab; pointer-events: none;
                transition: opacity 0.2s ease;
                opacity: 0; user-select: none;
                transform: translate(-50%, -50%);
                border: 1px solid rgba(165, 214, 167, 0.4);
            }
            #synclingua-subtitle-out::before { content: '🎤 '; opacity: 0.7; }
            #synclingua-subtitle-out:active { cursor: grabbing; }
        `;
        document.head.appendChild(style);

        const player = document.querySelector('.html5-video-player')
                    || document.querySelector('video')?.parentElement
                    || document.body;
        player.appendChild(subtitleDivOut);
        updateStyleOut();

        let startX, startY, initialX, initialY;
        subtitleDivOut.addEventListener('pointerdown', (e) => {
            isDraggingOut = true; subtitleDivOut.style.cursor = 'grabbing';
            subtitleDivOut.setPointerCapture(e.pointerId);
            e.preventDefault(); e.stopPropagation();
            startX = e.clientX; startY = e.clientY;
            const rect = subtitleDivOut.getBoundingClientRect();
            const parentRect = player.getBoundingClientRect();
            initialX = rect.left + rect.width / 2 - parentRect.left;
            initialY = rect.top + rect.height / 2 - parentRect.top;
        });
        subtitleDivOut.addEventListener('pointermove', (e) => {
            if (!isDraggingOut) return;
            e.preventDefault(); e.stopPropagation();
            const parentRect = player.getBoundingClientRect();
            let newX = initialX + (e.clientX - startX);
            let newY = initialY + (e.clientY - startY);
            const halfWidth = subtitleDivOut.offsetWidth / 2;
            const halfHeight = subtitleDivOut.offsetHeight / 2;
            newX = Math.max(halfWidth, Math.min(parentRect.width - halfWidth, newX));
            newY = Math.max(halfHeight, Math.min(parentRect.height - halfHeight, newY));
            currentSettingsOut.position = { x: (newX / parentRect.width) * 100, y: (newY / parentRect.height) * 100 };
            subtitleDivOut.style.setProperty('left', `${currentSettingsOut.position.x}%`, 'important');
            subtitleDivOut.style.setProperty('top', `${currentSettingsOut.position.y}%`, 'important');
        });
        subtitleDivOut.addEventListener('pointerup', (e) => {
            isDraggingOut = false; subtitleDivOut.style.cursor = 'grab';
            subtitleDivOut.releasePointerCapture(e.pointerId);
            e.preventDefault(); e.stopPropagation();
        });
        subtitleDivOut.addEventListener('click', (e) => e.stopPropagation());

        if (player !== document.body) {
            const observer = new MutationObserver(() => {
                if (subtitleDivOut && !player.contains(subtitleDivOut)) player.appendChild(subtitleDivOut);
            });
            observer.observe(player, { childList: true, subtree: false });
        }
    }

    // ==========================================
    // 2. ПЛАВАЮЩАЯ ПАНЕЛЬ
    // ==========================================
    function createControlPanel() {
        if (controlPanel) return;

        controlPanel = document.createElement('div');
        controlPanel.id = 'synclingua-control-panel';

        safeStorageGet(['pipPosition', 'transVol'], (res) => {
            if (res.pipPosition && controlPanel) {
                controlPanel.style.bottom = 'auto';
                controlPanel.style.right = 'auto';
                controlPanel.style.left = res.pipPosition.left + 'px';
                controlPanel.style.top = res.pipPosition.top + 'px';
            }
            if (res.transVol && controlPanel) {
                const slider = document.getElementById('scp-vol');
                if (slider) slider.value = res.transVol;
            }
        });

        const style = document.createElement('style');
        style.innerHTML = `
            #synclingua-control-panel {
                position: fixed; bottom: 20px; right: 20px; z-index: 2147483647;
                background: rgba(30, 30, 36, 0.95); backdrop-filter: blur(10px);
                border: 1px solid rgba(255,255,255,0.1); border-radius: 12px;
                padding: 10px 15px; display: flex; align-items: center; gap: 12px;
                box-shadow: 0 8px 25px rgba(0,0,0,0.5);
                font-family: 'Segoe UI', sans-serif; color: #fff;
                user-select: none; transition: opacity 0.2s ease, transform 0.2s ease;
            }
            #synclingua-control-panel.hidden { display: none; }
            #synclingua-control-panel .scp-btn {
                background: transparent; border: none; cursor: pointer; font-size: 16px;
                color: #fff; padding: 5px; border-radius: 6px; display: flex;
                align-items: center; justify-content: center; transition: background 0.2s;
            }
            #synclingua-control-panel .scp-btn:hover { background: rgba(255,255,255,0.1); }
            #synclingua-control-panel .scp-btn.stop { color: #ef5350; }
            #synclingua-control-panel .scp-volume { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #aaa; }
            #synclingua-control-panel input[type="range"] { width: 80px; accent-color: #5c6bc0; cursor: pointer; }
            #synclingua-control-panel .scp-close { cursor: pointer; color: #888; font-weight: bold; padding: 0 5px; }
            #synclingua-control-panel .scp-close:hover { color: #fff; }
        `;
        document.head.appendChild(style);

        controlPanel.innerHTML = `
            <button class="scp-btn ${isTranslationActive ? 'stop' : ''}" id="scp-toggle">${isTranslationActive ? '⏹' : '▶️'}</button>
            <div class="scp-volume">🔊 <input type="range" id="scp-vol" min="0" max="100" value="100"></div>
            <div class="scp-close" id="scp-close">✕</div>
        `;

        document.body.appendChild(controlPanel);
        updateControlToggle();

        document.getElementById('scp-toggle').addEventListener('click', (e) => {
            e.stopPropagation();
            if (isTranslationActive) {
                isTranslationActive = false;
                updateControlToggle();
                safeSendMessage({ target: 'background', type: 'stop' });
            } else {
                isTranslationActive = true;
                updateControlToggle();
                safeSendMessage({ target: 'background', type: 'start-from-content' }).then((res) => {
                    if (res && res.ok === false) {
                        isTranslationActive = false;
                        updateControlToggle();
                        console.warn('[SyncLingua] start-from-content failed:', res.error);
                    }
                });
            }
        });

        document.getElementById('scp-vol').addEventListener('input', (e) => {
            const val = e.target.value / 100;
            safeSendMessage({ target: 'background', type: 'set-volume', transVol: val, origVol: 1.0 });
        });

        document.getElementById('scp-close').addEventListener('click', () => {
            controlPanel.classList.add('hidden');
            safeStorageSet({ pipHidden: true });
        });

        let startX, startY, initialX, initialY;
        let isDraggingPanel = false;

        controlPanel.addEventListener('mousedown', (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON' || e.target.id === 'scp-close') return;
            isDraggingPanel = true; startX = e.clientX; startY = e.clientY;
            const rect = controlPanel.getBoundingClientRect();
            initialX = rect.left; initialY = rect.top;
            e.preventDefault();
        });

        document.addEventListener('mousemove', (e) => {
            if (!isDraggingPanel) return;
            controlPanel.style.bottom = 'auto';
            controlPanel.style.right = 'auto';
            controlPanel.style.left = (initialX + e.clientX - startX) + 'px';
            controlPanel.style.top = (initialY + e.clientY - startY) + 'px';
        });

        document.addEventListener('mouseup', () => {
            if (isDraggingPanel) {
                isDraggingPanel = false;
                const rect = controlPanel.getBoundingClientRect();
                safeStorageSet({ pipPosition: { left: rect.left, top: rect.top } });
            }
        });
    }

    function updateControlToggle() {
        const btn = document.getElementById('scp-toggle');
        if (!btn) return;
        btn.textContent = isTranslationActive ? '⏹' : '▶️';
        btn.classList.toggle('stop', isTranslationActive);
        btn.title = isTranslationActive ? 'Остановить перевод' : 'Запустить перевод';
    }

    function updatePanelStatus(active) {
        const wasActive = isTranslationActive;
        isTranslationActive = !!active;
        if (isTranslationActive && !wasActive) safeStorageSet({ pipHidden: false });
        if (!isTranslationActive) {
            hideSubtitleIn();
            hideSubtitleOut();
        }
        if (!controlPanel) createControlPanel();
        updateControlToggle();
        safeStorageGet(['pipHidden'], (res) => {
            if (controlPanel) {
                if (res.pipHidden) controlPanel.classList.add('hidden');
                else controlPanel.classList.remove('hidden');
            }
        });
    }

    // ==========================================
    // 3. СЛУШАТЕЛИ
    // ==========================================
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg?.target !== 'content') return;

        if (msg.type === 'update-sub-settings') {
            currentSettings.show = msg.show ?? currentSettings.show;
            currentSettings.size = msg.size ?? currentSettings.size;
            currentSettings.opacity = msg.opacity ?? currentSettings.opacity;
            currentSettings.color = msg.color ?? currentSettings.color;
            if (msg.position) currentSettings.position = msg.position;
            updateStyle();
        }

        if (msg.type === 'subtitle') {
            const ch = msg.channel === 'out' ? 'out' : 'in';
            if (ch === 'out') {
                if (!subtitleDivOut) { waitForPlayerAndInit(); return; }
                if (!currentSettingsOut.show) return;
                subtitleDivOut.textContent = msg.text;
                subtitleDivOut.style.setProperty('opacity', '1', 'important');
                subtitleDivOut.style.setProperty('pointer-events', 'auto', 'important');
                const readTime = Math.max(1200, Math.min(4000, msg.text.length * 70));
                clearTimeout(hideTimeoutOut);
                hideTimeoutOut = setTimeout(() => {
                    if (!isDraggingOut) hideSubtitleOut();
                }, readTime);
            } else {
                if (!subtitleDiv) { waitForPlayerAndInit(); return; }
                if (!currentSettings.show) return;
                subtitleDiv.textContent = msg.text;
                subtitleDiv.style.setProperty('opacity', '1', 'important');
                subtitleDiv.style.setProperty('pointer-events', 'auto', 'important');
                const readTime = Math.max(1500, Math.min(5000, msg.text.length * 80));
                clearTimeout(hideTimeout);
                hideTimeout = setTimeout(() => {
                    if (!isDragging) hideSubtitleIn();
                }, readTime);
            }
        }

        if (msg.type === 'update-status') updatePanelStatus(msg.active);
        if (msg.type === 'update-volume') {
            const slider = document.getElementById('scp-vol');
            if (slider) slider.value = msg.transVol * 100;
        }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.showOutSubs) {
            currentSettingsOut.show = changes.showOutSubs.newValue !== false;
            if (subtitleDivOut) updateStyleOut();
        }
    });

    function requestStatus() {
        safeSendMessage({ target: 'background', type: 'get-state' }).then((state) => {
            if (!state) return;
            updatePanelStatus(state.active);
        });
    }

    waitForPlayerAndInit();
    createControlPanel();
    requestStatus();

    window.addEventListener('yt-navigate-finish', () => {
        if (subtitleDiv) { subtitleDiv.remove(); subtitleDiv = null; }
        if (subtitleDivOut) { subtitleDivOut.remove(); subtitleDivOut = null; }
        if (controlPanel) { controlPanel.remove(); controlPanel = null; }
        waitForPlayerAndInit();
        createControlPanel();
        requestStatus();
    });
}