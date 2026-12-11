// Service worker: создаёт/закрывает offscreen-документ и хранит состояние.
// Сам звук не трогает: в service worker нет Web Audio API.

const OFFSCREEN_PATH = 'offscreen.html';
const IDLE = { active: false, status: 'idle', detail: '', tabId: null, captureSource: 'tab' };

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

// ---- журнал фраз (конспект) ----
const LOG_KEY = 'transcriptLog';
const LOG_MAX = 5000;
let logQueue = Promise.resolve(); // записи в журнал идут строго по очереди

function logOp(fn) {
  const p = logQueue.then(async () => {
    const stored = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY];
    const entries = Array.isArray(stored) ? stored : [];
    const out = fn(entries) ?? entries;
    await chrome.storage.local.set({ [LOG_KEY]: out });
  });
  logQueue = p.catch((e) => console.error('[log]', e));
  return p;
}

function notifyLog(message) {
  chrome.runtime.sendMessage({ target: 'transcript-view', ...message }).catch(() => {});
}

function cleanEntry(e) {
  if (!e || typeof e.text !== 'string' || !e.text.trim()) return null;
  return {
    id: String(e.id ?? Date.now()),
    t: Number(e.t) || Date.now(),
    session: Number(e.session) || Date.now(),
    seq: e.seq ?? null,
    text: e.text.slice(0, 2000),
    original: typeof e.original === 'string' ? e.original.slice(0, 2000) : '',
    starred: !!e.starred,
  };
}

// ---- offscreen-документ ----
async function hasOffscreen() {
  const ctxs = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return ctxs.length > 0;
}

async function ensureOffscreen(captureSource = 'tab') {
  if (await hasOffscreen()) return;
  // Для экрана не указываем AUDIO_PLAYBACK: у такого документа Chrome может закрыть страницу
  // после 30 секунд без воспроизведения, а в режиме экрана оригинал через документ не играет.
  const reasons = captureSource === 'screen'
    ? ['USER_MEDIA']
    : ['USER_MEDIA', 'AUDIO_PLAYBACK'];
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons,
    justification: 'Захват звука вкладки, системного звука и микрофона для перевода',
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
async function startTranslation({ tabId, streamId, captureSource = 'tab' }) {
  if ((await getState()).active) await stopTranslation();
  chrome.action.setBadgeText({ text: '' });
  await setState({ active: true, status: 'starting', detail: '', tabId, captureSource });

  try {
    if (captureSource !== 'screen' && captureSource !== 'mic' && !streamId) {
        throw new Error('Не получен идентификатор источника звука (streamId).');
    }
    await ensureOffscreen(captureSource);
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
      captureSource: captureSource, // Передаем правильный источник
      voice,
      chunkSeconds: s.chunkSeconds ?? 4.0,
      translation: translation,
      subtitleOnly: s.subtitleOnly ?? false,
      glossary: s.glossary ?? "",
      ttsEngine: engine
    });
    
    if (!res?.ok) throw new Error(res?.error || 'Offscreen-документ не запустил захват');

    // Попап в режиме экрана закрыт, поэтому громкость применяем здесь
    const { transVol = 100, origVol = 100 } = await chrome.storage.local.get(['transVol', 'origVol']);
    await sendToOffscreen({ type: 'set-volume', transVol: transVol / 100, origVol: origVol / 100 }, 1).catch(() => {});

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
  
  // Окно захвата экрана (если открыто) должно освободить захват и закрыться
  chrome.runtime.sendMessage({ target: 'screen-capture', type: 'stop' }).catch(() => {});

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
      case 'start': {
        // Из попапа вкладка приходит без streamId: получаем его здесь.
        let streamId = msg.streamId;
        const source = msg.captureSource ?? 'tab';
        console.info('[bg] start, captureSource =', source);
        if (!streamId && source === 'tab') {
          streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: msg.tabId });
        }
        return startTranslation({ tabId: msg.tabId, streamId, captureSource: source });
      }
      case 'stop':
        await stopTranslation();
        return { ok: true };
      case 'start-from-content':
        try {
          const tabId = _sender.tab.id; 
          const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
          return await startTranslation({ tabId, streamId, captureSource: 'tab' }); // <--- ДОБАВИТЬ
        } catch (err) {
          return { ok: false, error: err.message };
        }
      case 'start-screen-capture':
        // Захват экрана держит окно screen-capture (оно присылает PCM в offscreen).
        // Ответ уходит окну, когда offscreen поднял воспроизведение и сокет (или вернул ошибку).
        try {
          return await startTranslation({
            tabId: msg.tabId ?? null,
            streamId: null,
            captureSource: 'screen',
          });
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      case 'transcript-add': {
        const entry = cleanEntry(msg.entry);
        if (!entry) return { ok: false };
        await logOp((es) => {
          es.push(entry);
          if (es.length > LOG_MAX) es.splice(0, es.length - LOG_MAX);
          return es;
        });
        notifyLog({ type: 'add', entry });
        return { ok: true };
      }
      case 'transcript-get': {
        await logQueue;
        const stored = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY];
        return { ok: true, entries: Array.isArray(stored) ? stored : [] };
      }
      case 'transcript-clear':
        await logOp(() => []);
        notifyLog({ type: 'clear' });
        return { ok: true };
      case 'transcript-star':
        await logOp((es) => {
          const e = es.find((x) => x.id === msg.id);
          if (e) e.starred = !!msg.starred;
          return es;
        });
        notifyLog({ type: 'star', id: msg.id, starred: !!msg.starred });
        return { ok: true };
      case 'screen-error':
        // Ошибка окна захвата: показываем в попапе (статус) и значком «!» на иконке
        if (!(await getState()).active) {
          await setState({ ...IDLE, status: 'error', detail: msg.detail ?? '' });
          chrome.action.setBadgeText({ text: '!' });
          chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
        }
        return { ok: true };
      case 'capture-ended':
        // Пользователь нажал «Прекратить доступ» или источник пропал
        if ((await getState()).active) await stopTranslation();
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
      case 'set-volume': {
        if (await hasOffscreen()) {
          try { await sendToOffscreen({ type: 'set-volume', transVol: msg.transVol, origVol: msg.origVol }, 1); } catch {}
        }
        const stateForVol = await getState();
        if (stateForVol.tabId) {
            chrome.tabs.sendMessage(stateForVol.tabId, { 
                target: 'content', 
                type: 'update-volume', 
                transVol: msg.transVol 
            }).catch(() => {});
        }
        return { ok: true };
      }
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
      case 'update-sub-settings': {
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
      }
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
      case 'show-subtitle': {
        const state = await getState();
        if (state.active && state.tabId) {
            chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'subtitle', text: msg.text }).catch(() => {});
        }
        return { ok: true };
      }
      case 'get-state':
        return await getState();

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
  // Если активен захват экрана, не останавливаем перевод при смене вкладок
  if (state.active && state.captureSource === 'tab' && state.tabId !== activeInfo.tabId) {
    const { keepAlive } = await chrome.storage.local.get('keepAlive');
    if (!(keepAlive ?? true)) { // по умолчанию как в попапе: true
      console.log("Смена вкладки: останавливаем перевод.");
      await stopTranslation();
    }
  }
});
// Автоматически останавливаем захват, если пользователь закрыл вкладку, где шел перевод
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state.active && state.tabId === tabId) {
    console.log("Вкладка закрыта: останавливаем перевод.");
    await stopTranslation();
  }
});