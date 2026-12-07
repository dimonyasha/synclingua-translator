// Service worker: создаёт/закрывает offscreen-документ и хранит состояние.
// Сам звук не трогает: в service worker нет Web Audio API.

const OFFSCREEN_PATH = 'offscreen.html';
const IDLE = { active: false, status: 'idle', detail: '', tabId: null };

// ---- состояние (переживает «засыпание» service worker) ----
async function getState() {
  const { state } = await chrome.storage.session.get('state');
  return state ?? IDLE;
}
async function setState(patch) {
  const next = { ...(await getState()), ...patch };
  await chrome.storage.session.set({ state: next });
  
  chrome.runtime.sendMessage({ target: 'popup', type: 'state-changed', state: next }).catch(() => {});
  
  // ОПОВЕЩАЕМ ПАНЕЛЬ НА ЭКРАНЕ
  if (next.tabId) {
      chrome.tabs.sendMessage(next.tabId, { 
          target: 'content', 
          type: 'update-status', 
          active: next.active 
      }).catch(() => {});
  }
  
  return next;
}

// ---- offscreen-документ ----
async function hasOffscreen() {
  const ctxs = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return ctxs.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    // USER_MEDIA: getUserMedia с tab-стримом; AUDIO_PLAYBACK: звук оригинала и перевода.
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Захват звука вкладки, обработка в AudioWorklet и воспроизведение перевода',
  });
}

// Небольшие ретраи: страница может ещё не успеть повесить onMessage
async function sendToOffscreen(message, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

// ---- команды ----
async function startTranslation({ tabId, streamId }) {
  if ((await getState()).active) await stopTranslation();
  await setState({ active: true, status: 'starting', detail: '', tabId });
  chrome.action.setBadgeText({ text: '' });
  
  try {
    await ensureOffscreen();
    
    // Запрашиваем настройки (добавлен autoFallback)
    const s = await chrome.storage.local.get([
        'xttsVoice', 'voice', 'chunkSeconds', 
        'transMode', 'cloudUrl', 'cloudKey', 'cloudModel', 'cloudVerifySsl',
        'subtitleOnly', 'autoFallback', 'glossary', 'ttsEngine', 'edgeVoice'
    ]);
    
    let translation;
    if (s.transMode === 'cloud') {
      if (!s.cloudUrl || !s.cloudKey || !s.cloudModel) {
        throw new Error('Для облака укажите URL, ключ и модель в настройках.');
      }
      
      translation = {
        mode: 'cloud',
        base_url: s.cloudUrl,
        api_key: s.cloudKey,
        model: s.cloudModel,
        verify_ssl: s.cloudVerifySsl ?? true,
        auto_fallback: s.autoFallback ?? false
      };
    } else {
      translation = { mode: 'local' };
    }
    
	const engine = s.ttsEngine ?? "piper";
	const voice = engine === "xtts" ? (s.xttsVoice ?? "reference.wav") : (s.voice ?? "male_1");
    const res = await sendToOffscreen({ 
      type: 'start-capture', 
      streamId, 
      voice,
      chunkSeconds: s.chunkSeconds ?? 4.0,
      translation: translation,
      subtitleOnly: s.subtitleOnly ?? false,
      glossary: s.glossary ?? "",
      ttsEngine: engine,
    });
    
    if (!res?.ok) throw new Error(res?.error || 'Offscreen-документ не запустил захват');
    return { ok: true };
  } catch (err) {
    await stopTranslation();
    await setState({ status: 'error', detail: err.message });
    return { ok: false, error: err.message };
  }
}

async function stopTranslation() {
  const currentState = await getState(); // Запоминаем текущее состояние
  const tabId = currentState.tabId;

  if (await hasOffscreen()) {
    try { await sendToOffscreen({ type: 'stop-capture' }, 1); } catch { }
    await chrome.offscreen.closeDocument().catch(() => {});
    await new Promise(r => setTimeout(r, 200));
  }
  
  // Отправляем команду панели на странице, чтобы она переключилась в режим "Play"
  if (tabId) {
      chrome.tabs.sendMessage(tabId, { target: 'content', type: 'update-status', active: false }).catch(() => {});
  }

  await setState(IDLE);
  chrome.action.setBadgeText({ text: '' });
}

// ---- сообщения ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'background') return false; // чужие сообщения не трогаем

  (async () => {
    switch (msg.type) {
      case 'start':
        return startTranslation(msg);
      case 'stop':
        await stopTranslation();
        return { ok: true };
      case 'start-from-content':
        try {
          // Берем ID вкладки прямо из сообщения, которое прислал content.js
          const tabId = _sender.tab.id; 
          const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
          return await startTranslation({ tabId, streamId });
        } catch (err) {
          return { ok: false, error: err.message };
        }
	  case 'capture-ended': 
        await stopTranslation();
        return { ok: true };
      case 'fatal-error':
        await stopTranslation();
        await setState({ status: 'error', detail: msg.detail });
        return { ok: true };      
      case 'request-srt':
          if ((await getState()).active && (await hasOffscreen())) {
              try { await sendToOffscreen({ type: 'request-srt' }, 1); } catch {}
          }
          return { ok: true };
      case 'srt-data':
          chrome.runtime.sendMessage({ target: 'popup', type: 'srt-data', content: msg.content }).catch(() => {});
          return { ok: true };
	  case 'show-fallback-info':
        // Шлем сообщение в попап
        chrome.runtime.sendMessage({ 
          target: 'popup', 
          type: 'fallback-triggered', 
          message: msg.message 
        }).catch(() => {});

        // Управляем иконкой
        if (msg.message.includes("восстановлен")) {
            // Если облако ожило — убираем бейдж
            chrome.action.setBadgeText({ text: '' });
        } else {
            // Если упало — показываем оранжевый бейдж LOC
            chrome.action.setBadgeText({ text: 'LOC' });
            chrome.action.setBadgeBackgroundColor({ color: '#ff9800' });
        }
        return { ok: true };
	  case 'status': 
        if ((await getState()).active) {
          await setState({ status: msg.status, detail: msg.detail ?? '' });
        }
        return { ok: true };
      case 'clear-badge':
        chrome.action.setBadgeText({ text: '' });
        return { ok: true };
      case 'set-volume':
        await sendToOffscreen({ type: 'set-volume', transVol: msg.transVol, origVol: msg.origVol });
        const stateForVol = await getState();
        if (stateForVol.tabId) {
            chrome.tabs.sendMessage(stateForVol.tabId, { 
                target: 'content', 
                type: 'update-volume', 
                transVol: msg.transVol 
            }).catch(() => {});
        }
        return { ok: true };
      case 'set-voice': {
        const { ttsEngine } = await chrome.storage.local.get('ttsEngine');
        if (ttsEngine === 'xtts') {
          await chrome.storage.local.set({ xttsVoice: msg.voice });
        } else {
          await chrome.storage.local.set({ voice: msg.voice });
        }
        if ((await getState()).active && (await hasOffscreen())) {
          try { await sendToOffscreen({ type: 'set-voice', voice: msg.voice }, 1); }
          catch {}
        }
        return { ok: true };
      }
      case 'update-sub-settings':
        // Отправляем настройки на активную вкладку в content.js
        const currentState = await getState();
        if (currentState.active && currentState.tabId) {
          chrome.tabs.sendMessage(currentState.tabId, { 
            target: 'content', 
            type: 'update-sub-settings', 
            show: msg.show, 
            size: msg.size, 
			opacity: msg.opacity, 
            color: msg.color      
          }).catch(() => {});
        }
        return { ok: true };
      case 'update-translation-mode':
        chrome.action.setBadgeText({ text: '' });
        if ((await getState()).active && (await hasOffscreen())) {
          try { await sendToOffscreen({ type: 'set-translation', ...msg.data }, 1); } catch {}
        }
        return { ok: true };
	  case 'set-chunk':
        await chrome.storage.local.set({ chunkSeconds: msg.value });
        if ((await getState()).active && (await hasOffscreen())) {
          try { await sendToOffscreen({ type: 'set-chunk', value: msg.value }, 1); } catch {}
        }
        return { ok: true };
      case 'set-subtitle-only':
        await chrome.storage.local.set({ subtitleOnly: msg.value });
        if ((await getState()).active && (await hasOffscreen())) {
          try { await sendToOffscreen({ type: 'set-subtitle-only', value: msg.value }, 1); } catch {}
        }
        return { ok: true };      
	  case 'set-glossary':
          if ((await getState()).active && (await hasOffscreen())) {
              try { await sendToOffscreen({ type: 'set-glossary', glossary: msg.value }, 1); } catch {}
          }
          return { ok: true };
	  case 'set-tts-engine':
          if ((await getState()).active && (await hasOffscreen())) {
              try { await sendToOffscreen({ type: 'set-tts-engine', engine: msg.engine, voice: msg.voice }, 1); } catch {}
          }
          return { ok: true };
	  case 'set-keep-alive':
        await chrome.storage.local.set({ keepAlive: msg.value });
        return { ok: true };        
      // --- ВОТ СЮДА ДОБАВЛЯЕМ НОВЫЙ КЕЙС ---
      case 'show-subtitle':
        const state = await getState();
        if (state.active && state.tabId) {
            chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'subtitle', text: msg.text }).catch(() => {});
        }
        return { ok: true };
      case 'get-state':
        return await getState();
      // -------------------------------------

      default:
        return { ok: false, error: `unknown type ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));

  return true; // ответ асинхронный
});

// Автоматически останавливаем захват, если пользователь переключил вкладку
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const state = await getState();
  if (state.active && state.tabId !== activeInfo.tabId) {
    const { keepAlive } = await chrome.storage.local.get('keepAlive');
    if (keepAlive === false) { // не задано = включено (как галочка в попапе по умолчанию)
      console.log("Смена вкладки: останавливаем перевод.");
      await stopTranslation();
    }
  }
});