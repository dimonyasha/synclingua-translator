// --- Объявления всех элементов (сначала!) ---
const autoFallback = document.getElementById('auto-fallback');
const transMode = document.getElementById('trans-mode');
const cloudSettings = document.getElementById('cloud-settings');
const cloudUrl = document.getElementById('cloud-url');
const cloudKey = document.getElementById('cloud-key');
const cloudModel = document.getElementById('cloud-model');
const startBtn = document.getElementById('start');
const stopBtn = document.getElementById('stop');
let currentTabId = null;
chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (tab) currentTabId = tab.id;
});
const statusEl = document.getElementById('status');
const transVol = document.getElementById('trans-vol');
const origVol = document.getElementById('orig-vol');
const transVolVal = document.getElementById('trans-vol-val');
const origVolVal = document.getElementById('orig-vol-val');
const voiceSelect = document.getElementById('voice-select');
const showSubs = document.getElementById('show-subs');
const subSize = document.getElementById('sub-size');
const subOpacity = document.getElementById('sub-opacity');
const subOpacityVal = document.getElementById('sub-opacity-val');
const subColor = document.getElementById('sub-color');
const xttsVoiceSelect = document.getElementById('xtts-voice-select'); // <-- для XTTS/F5
const voiceBlock = document.getElementById('voice-block'); // <-- блок XTTS
const chunkSeconds = document.getElementById('chunk-seconds');
const chunkVal = document.getElementById('chunk-val');
const keepAlive = document.getElementById('keep-alive');
const cloudVerifySsl = document.getElementById('cloud-verify-ssl');
const subtitleOnly = document.getElementById('subtitle-only');
const glossaryText = document.getElementById('glossary-text');
const downloadSrtBtn = document.getElementById('download-srt');
const ttsEngineSelect = document.getElementById('tts-engine');
const xttsWarning = document.getElementById('xtts-warning');
const uploadBtn = document.getElementById('upload-voice-btn');
const uploadInput = document.getElementById('upload-voice-input');
const XTTS_WARNING_DEFAULT = xttsWarning.textContent;
const captureSource = document.getElementById('capture-source');


const STATUS_TEXT = {
  idle: 'Выключено', starting: 'Запуск…', running: 'Работает: слушаю вкладку',
  reconnecting: 'Нет связи с сервером, переподключение…', error: 'Ошибка',
};

function render(state = { active: false, status: 'idle', detail: '', tabId: null }) {
  const isCurrentTab = currentTabId && state.tabId === currentTabId;
  
  startBtn.disabled = state.active && isCurrentTab;
  stopBtn.disabled = !state.active; 
  
  statusEl.className = state.status === 'error' ? 'error' : '';
  statusEl.dataset.state = state.active ? 'on' : 'off';
  
  if (state.active && !isCurrentTab) {
    statusEl.textContent = 'Работает на другой вкладке';
  } else {
    let base = STATUS_TEXT[state.status] ?? state.status;
    if (state.status === 'running' && state.captureSource === 'screen') base = 'Работает: слушаю системный звук';
    statusEl.textContent = [base, state.detail].filter(Boolean).join(' — ');
  }
}

// --- Восстановление настроек ---
chrome.storage.local.get(['transVol', 'origVol', 'showSubs', 'subSize', 'subOpacity', 'subColor', 'chunkSeconds', 'keepAlive', 'transMode', 'cloudUrl', 'cloudKey', 'cloudModel', 'cloudVerifySsl', 'subtitleOnly', 'autoFallback', 'glossary', 'ttsEngine', 'xttsVoice', 'voice', 'captureSource'], (res) => {
  const savedEngine = res.ttsEngine ?? 'piper';
  document.getElementById('tts-engine').value = savedEngine;
  if (res.voice && [...voiceSelect.options].some((o) => o.value === res.voice)) voiceSelect.value = res.voice;
  updateTtsBlock(savedEngine);
  
  const savedSource = res.captureSource === 'mic' ? 'tab' : (res.captureSource ?? 'tab');
  captureSource.value = savedSource;
  if (res.captureSource === 'mic') {
    chrome.storage.local.set({ captureSource: 'tab' });
  }
  autoFallback.checked = res.autoFallback ?? false;
  transVol.value = res.transVol ?? 100;
  origVol.value = res.origVol ?? 100;
  glossaryText.value = res.glossary ?? '';
  showSubs.checked = res.showSubs ?? true;
  subSize.value = res.subSize ?? '24';
  subOpacity.value = res.subOpacity ?? '0.7';
  subOpacityVal.textContent = res.subOpacity ?? '0.7';
  subColor.value = res.subColor ?? '#ffffff';  
  chunkSeconds.value = res.chunkSeconds ?? 4.0;
  chunkVal.textContent = (res.chunkSeconds ?? 4.0).toFixed(1);
  keepAlive.checked = res.keepAlive ?? true;
  subtitleOnly.checked = res.subtitleOnly ?? false;
  
  // Загружаем настройки перевода
  transMode.value = res.transMode ?? 'local';
  cloudUrl.value = res.cloudUrl ?? '';
  cloudKey.value = res.cloudKey ?? '';
  cloudModel.value = res.cloudModel ?? '';
  cloudVerifySsl.checked = res.cloudVerifySsl ?? true;
  cloudSettings.style.display = transMode.value === 'cloud' ? 'block' : 'none';
  
  transVolVal.textContent = `${transVol.value}%`;
  origVolVal.textContent = `${origVol.value}%`;
});

chrome.storage.session.get('state').then(({ state }) => render(state));

// Обновляем при смене вкладки, пока попап открыт
chrome.tabs.onActivated.addListener(async () => {
    const { state } = await chrome.storage.session.get('state');
    render(state);
});

// --- Обработчики ---
function sendVolumeSettings() {
  const t = transVol.value;
  const o = origVol.value;
  transVolVal.textContent = `${t}%`;
  origVolVal.textContent = `${o}%`;
  chrome.storage.local.set({ transVol: t, origVol: o });
  chrome.runtime.sendMessage({ target: 'background', type: 'set-volume', transVol: t / 100, origVol: o / 100 });
}

// Возвращает промис: когда он выполнен, список голосов уже загружен
function updateTtsBlock(engine) {
  const piperBlock = document.getElementById('piper-voice-block');
  const xttsBlock = document.getElementById('voice-block');
  const xttsWarning = document.getElementById('xtts-warning');
  const isXtts = engine === 'xtts';

  piperBlock.style.display = isXtts ? 'none' : 'block';
  xttsBlock.style.display = isXtts ? 'block' : 'none';
  xttsWarning.textContent = XTTS_WARNING_DEFAULT;
  xttsWarning.style.display = isXtts ? 'block' : 'none';

  return isXtts ? loadVoices('xtts') : Promise.resolve();
}

ttsEngineSelect.addEventListener('change', async () => {
  const engine = ttsEngineSelect.value;
  await chrome.storage.local.set({ ttsEngine: engine });
  await updateTtsBlock(engine); // ждём загрузки голосов, иначе уйдёт устаревший голос

  const voice = engine === 'xtts' ? xttsVoiceSelect.value : voiceSelect.value;
  chrome.runtime.sendMessage({
    target: 'background', type: 'set-tts-engine', engine, voice
  });
});

transVol.addEventListener('input', sendVolumeSettings);
origVol.addEventListener('input', sendVolumeSettings);

showSubs.addEventListener('change', () => {
  chrome.storage.local.set({ showSubs: showSubs.checked });
  chrome.runtime.sendMessage({ target: 'background', type: 'update-sub-settings', show: showSubs.checked, size: subSize.value });
});

captureSource.addEventListener('change', async () => {
  chrome.storage.local.set({ captureSource: captureSource.value });
  
  // Если перевод активен, останавливаем его, чтобы новые настройки вступили в силу
  const { state } = await chrome.storage.session.get('state');
  if (state?.active) {
    await chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
    render({ active: false, status: 'idle', detail: 'Источник изменён. Нажмите «Включить» заново.' });
  }
});

// Замена существующего обработчика размера субтитров на этот:
subSize.addEventListener('change', () => {
  chrome.storage.local.set({ subSize: subSize.value });
  chrome.runtime.sendMessage({ 
      target: 'background', 
      type: 'update-sub-settings', 
      show: showSubs.checked, 
      size: subSize.value,
      opacity: subOpacity.value,
      color: subColor.value
  });
});

// Обработчики для новых полей:
subOpacity.addEventListener('input', () => {
  subOpacityVal.textContent = subOpacity.value;
  chrome.storage.local.set({ subOpacity: subOpacity.value });
  chrome.runtime.sendMessage({ 
      target: 'background', 
      type: 'update-sub-settings', 
      show: showSubs.checked, 
      size: subSize.value,
      opacity: subOpacity.value,
      color: subColor.value
  });
});

subColor.addEventListener('input', () => {
  chrome.storage.local.set({ subColor: subColor.value });
  chrome.runtime.sendMessage({ 
      target: 'background', 
      type: 'update-sub-settings', 
      show: showSubs.checked, 
      size: subSize.value,
      opacity: subOpacity.value,
      color: subColor.value
  });
});

chunkSeconds.addEventListener('input', () => {
  const val = parseFloat(chunkSeconds.value);
  chunkVal.textContent = val.toFixed(1);
  chrome.storage.local.set({ chunkSeconds: val });
  chrome.runtime.sendMessage({ target: 'background', type: 'set-chunk', value: val });
});

keepAlive.addEventListener('change', () => {
  chrome.storage.local.set({ keepAlive: keepAlive.checked });
  chrome.runtime.sendMessage({ target: 'background', type: 'set-keep-alive', value: keepAlive.checked });
});

// --- Обработчик кнопки "Включить" ---
startBtn.addEventListener('click', async () => {
  startBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('Не найдена активная вкладка');

    const source = captureSource.value === 'mic' ? 'tab' : captureSource.value;

    // Настройки сохраняем ДО ветвления: в режиме экрана попап закроется сразу после этого.
    await chrome.storage.local.set({
      subtitleOnly: subtitleOnly.checked,
      autoFallback: autoFallback.checked,
      glossary: glossaryText.value,
      captureSource: source
    });

    if (source === 'screen') {
      // Окно выбора экрана забирает фокус и закрывает попап, поэтому выбор делает отдельное окно.
      const helperUrl = chrome.runtime.getURL('screen-capture.html');
      const found = await chrome.tabs.query({ url: helperUrl + '*' });
      const existing = found.filter((t) => !t.url.includes('mode=log')); // окно конспекта не считаем
      if (existing.length) {
        await chrome.windows.update(existing[0].windowId, { focused: true });
      } else {
        await chrome.windows.create({
          url: `screen-capture.html?tabId=${tab.id}`,
          type: 'popup',
          width: 560,
          height: 760,
          focused: true
        });
      }
      window.close();
      return;
    }

    // Вкладка: streamId берём прямо здесь. Попап открыт по клику на иконку, поэтому расширение
    // точно «вызвано» на этой вкладке (activeTab). Если не вышло, запасной путь: background
    // получит streamId сам; ошибка тогда вернётся и будет показана в статусе попапа.
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (err) {
      console.warn('[popup] getMediaStreamId не удался, пробую через background:', err);
    }
    const res = await chrome.runtime.sendMessage({
      target: 'background', type: 'start', tabId: tab.id, streamId, captureSource: 'tab'
    });
    if (!res?.ok) throw new Error(res?.error || 'Не удалось запустить');
  } catch (err) {
    startBtn.disabled = false;
    render({ active: false, status: 'error', detail: err.message });
  }
});

stopBtn.addEventListener('click', async () => {
  stopBtn.disabled = true;
  await chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
});

// Кнопка «Конспект»: журнал услышанных фраз и перевода (работает и для вкладки, и для экрана)
const openLogBtn = document.createElement('button');
openLogBtn.type = 'button';
openLogBtn.id = 'open-log';
openLogBtn.textContent = 'Открыть конспект (фразы и перевод)';
openLogBtn.style.cssText = 'width:100%;margin-top:8px;padding:7px;font-size:12px;background:transparent;color:var(--muted);border:1px solid var(--field);font-weight:500;';
downloadSrtBtn.insertAdjacentElement('afterend', openLogBtn);

openLogBtn.addEventListener('click', async () => {
  const helperUrl = chrome.runtime.getURL('screen-capture.html');
  const found = (await chrome.tabs.query({ url: helperUrl + '*' })).filter((t) => t.url.includes('mode=log'));
  if (found.length) {
    await chrome.windows.update(found[0].windowId, { focused: true });
  } else {
    await chrome.windows.create({ url: 'screen-capture.html?mode=log', type: 'popup', width: 560, height: 760, focused: true });
  }
  window.close();
});

downloadSrtBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ target: 'background', type: 'request-srt' });
});

// --- Голоса XTTS/F5 ---
const SERVER_HTTP = 'http://127.0.0.1:8000';

let voicesReq = 0;

async function loadVoices(engine = 'xtts') {
  if (engine !== 'xtts') return;
  const my = ++voicesReq;
  const stale = () => my !== voicesReq;
  const piperBlock = document.getElementById('piper-voice-block');
  const xttsBlock = document.getElementById('voice-block');
  
  try {
    const res = await fetch(`${SERVER_HTTP}/voices?engine=xtts`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();
    if (stale()) return;

    // Если сервер отдал голоса XTTS — всё отлично
    if (info.engine === 'xtts' && info.voices?.length) {
      xttsVoiceSelect.replaceChildren(...info.voices.map((v) => new Option(v.label, v.file)));
      const { xttsVoice } = await chrome.storage.local.get('xttsVoice');
      if (stale()) return;
      const files = info.voices.map((v) => v.file);
      xttsVoiceSelect.value = files.includes(xttsVoice) ? xttsVoice : info.voice;
      
      xttsBlock.style.display = 'block';
      piperBlock.style.display = 'none';
      xttsWarning.style.display = 'block';
      xttsWarning.textContent = XTTS_WARNING_DEFAULT; // Возвращаем стандартное предупреждение о лицензии
      return;
    }

    // Если сервер ещё грузит XTTS (вернул piper) — показываем "Загрузку"
    xttsBlock.style.display = 'block';
    piperBlock.style.display = 'none';
    xttsWarning.style.display = 'block';
    xttsWarning.textContent = '⏳ XTTS загружается на сервере (около 20 сек). Пожалуйста, подождите...';
    xttsVoiceSelect.innerHTML = '<option value="">Загрузка...</option>';
    
    // Ждём 3 секунды и пробуем снова (если движок всё ещё XTTS)
    setTimeout(() => {
        if (document.getElementById('tts-engine').value === 'xtts') {
            loadVoices('xtts');
        }
    }, 3000);

  } catch {
    if (stale()) return;
    // Сервер недоступен
    document.getElementById('server-offline').style.display = 'block';
    xttsBlock.style.display = 'block';
    piperBlock.style.display = 'none';
    xttsWarning.style.display = 'block';
    xttsWarning.textContent = '⚠️ Сервер недоступен: список голосов не загружен. Запустите server.py.';
  }
}

uploadBtn.addEventListener('click', () => uploadInput.click());

uploadInput.addEventListener('change', async () => {
  const file = uploadInput.files?.[0];
  if (!file) return;

  uploadBtn.disabled = true;
  uploadBtn.textContent = 'Загрузка…';

  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(`${SERVER_HTTP}/upload_voice`, { method: 'POST', body: fd });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const data = await res.json();

    // Добавляем в селект и выбираем
    xttsVoiceSelect.append(new Option(data.label, data.file, true, true));
    await chrome.storage.local.set({ xttsVoice: data.file });

    chrome.runtime.sendMessage({ 
      target: 'background', type: 'set-voice', voice: data.file 
    });
  } catch (e) {
    alert('Не удалось загрузить голос: ' + e.message);
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.textContent = '📁 Загрузить свой образец (3–15 сек)';
    uploadInput.value = '';
  }
});

xttsVoiceSelect.addEventListener('change', () => {
  const voice = xttsVoiceSelect.value;
  chrome.storage.local.set({ xttsVoice: voice });
  chrome.runtime.sendMessage({ target: 'background', type: 'set-voice', voice });
});

// Старый селект для Piper (можно оставить, он всё равно скрыт)
if (voiceSelect) {
  voiceSelect.addEventListener('change', () => {
    const v = voiceSelect.value;
    chrome.storage.local.set({ voice: v });
    chrome.runtime.sendMessage({ target: 'background', type: 'set-voice', voice: v });
  });
}
// --- СОХРАНЕНИЕ НАСТРОЕК ОБЛАКА ---
function saveTranslationSettings() {
  chrome.storage.local.set({
    transMode: transMode.value,
    cloudUrl: cloudUrl.value.trim(),
    cloudKey: cloudKey.value.trim(),
    cloudModel: cloudModel.value.trim(),
    cloudVerifySsl: cloudVerifySsl.checked,
    autoFallback: autoFallback.checked	
  });
}

transMode.addEventListener('change', () => {
  cloudSettings.style.display = transMode.value === 'cloud' ? 'block' : 'none';
  saveTranslationSettings();
  
  const mode = transMode.value;
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'update-translation-mode',
    data: mode === 'cloud' ? {
        mode: 'cloud', base_url: cloudUrl.value, api_key: cloudKey.value, model: cloudModel.value, verify_ssl: cloudVerifySsl.checked, auto_fallback: autoFallback.checked
    } : { mode: 'local' }
  });
});

// Сохраняем текстовые поля при вводе
[cloudUrl, cloudKey, cloudModel].forEach(el => 
  el.addEventListener('input', saveTranslationSettings)
);

// Сохраняем галочку SSL при изменении
cloudVerifySsl.addEventListener('change', saveTranslationSettings);

subtitleOnly.addEventListener('change', () => {
  chrome.storage.local.set({ subtitleOnly: subtitleOnly.checked });
  chrome.runtime.sendMessage({ target: 'background', type: 'set-subtitle-only', value: subtitleOnly.checked });
});

// Слушаем прямые сообщения от background.js о смене статуса
chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.target === 'popup' && msg.type === 'state-changed') {
        render(msg.state);
    }
});

autoFallback.addEventListener('change', saveTranslationSettings);

glossaryText.addEventListener('input', () => {
    chrome.storage.local.set({ glossary: glossaryText.value });
    chrome.runtime.sendMessage({ target: 'background', type: 'set-glossary', value: glossaryText.value });
});

// Слушаем сообщение о падении облака
chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.target === 'popup' && msg.type === 'fallback-triggered') {
        const warningDiv = document.getElementById('fallback-warning');
        const warningText = document.getElementById('fallback-text');
        
        warningText.textContent = msg.message;
        warningDiv.style.display = 'block';
        
        // Через 5 секунд прячем плашку, чтобы не мешала
        setTimeout(() => {
            warningDiv.style.display = 'none';
        }, 5000);
    }
    if (msg?.target === 'popup' && msg.type === 'srt-data') {
        if (!msg.content) {
            alert('Субтитры пока пусты. Включите перевод и подождите немного.');
            return;
        }
        const blob = new Blob([msg.content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'SyncLingua_Subtitles.srt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
});

// Проверка статуса сервера при открытии окна
fetch(`${SERVER_HTTP}/voices`, { cache: 'no-store' })
  .then((res) => {
    if (!res.ok) throw new Error();
    document.getElementById('server-offline').style.display = 'none';
  })
  .catch(() => {
    document.getElementById('server-offline').style.display = 'block';
  });

// --- OUT channel (микрофон RU→EN) ---
const outStartBtn = document.getElementById('out-start');
const outStopBtn  = document.getElementById('out-stop');
const outStatusEl = document.getElementById('out-status');
const outVoiceSel = document.getElementById('out-voice-select');
const micDetails = document.getElementById('mic-details');
const outSummaryStatus = document.getElementById('out-summary-status');
const outVol = document.getElementById('out-vol');
const outVolVal = document.getElementById('out-vol-val');

function renderOut(st) {
  if (!outStatusEl) return;
  const active = !!st?.active;
  const error = st?.status === 'error';
  const detail = (st?.detail ?? '').trim();

  outStartBtn.disabled = active;
  outStopBtn.disabled = !active;
  outStatusEl.dataset.state = active ? 'on' : 'off';
  outStatusEl.className = 'mic-status' + (error ? ' error' : '');

  const map = {
    idle: 'Выключено', starting: 'Запуск…', running: 'Работает: перевожу вашу речь',
    reconnecting: 'Нет связи, переподключение…', error: 'Ошибка',
  };
  outStatusEl.textContent = (map[st?.status] ?? st?.status ?? 'Выключено') + (detail ? ` — ${detail}` : '');

  // показываем внутреннюю строку только при ошибке или подробностях
  const hasDetail = !!detail || error;
  outStatusEl.style.display = hasDetail ? 'flex' : 'none';

  if (outSummaryStatus) {
    outSummaryStatus.textContent = error ? 'Ошибка' : (active ? 'Работает' : 'Выключено');
    outSummaryStatus.className = 'mic-badge' + (error ? ' error' : (active ? ' on' : ''));
  }
  if (active && micDetails) micDetails.open = true;
}

chrome.storage.local.get('shared_settings').then(({ shared_settings }) => {
  if (micDetails && !shared_settings?.dual_channel_enabled) micDetails.style.display = 'none';
});

chrome.storage.local.get('channel_out_settings').then(({ channel_out_settings }) => {
  if (channel_out_settings?.voice && outVoiceSel) outVoiceSel.value = channel_out_settings.voice;
  const v = Number(channel_out_settings?.transVol ?? 100);
  if (outVol) outVol.value = v;
  if (outVolVal) outVolVal.textContent = `${v}%`;
});

chrome.storage.session.get('channels_state').then(({ channels_state }) => {
  if (channels_state?.out) renderOut(channels_state.out);
});

outVoiceSel?.addEventListener('change', () => {
  chrome.runtime.sendMessage({ target: 'background', type: 'set-voice', channel: 'out', voice: outVoiceSel.value });
});

outStartBtn?.addEventListener('click', async () => {
  outStartBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const perm = await navigator.permissions.query({ name: 'microphone' }).catch(() => ({ state: 'prompt' }));
    if (perm.state === 'denied') throw new Error('Доступ к микрофону заблокирован (chrome://settings/content/microphone).');
    if (perm.state !== 'granted') {
      await chrome.tabs.create({ url: chrome.runtime.getURL(`mic-permission.html?tabId=${tab?.id ?? 0}`) });
      window.close();
      return;
    }
    const res = await chrome.runtime.sendMessage({
      target: 'background', type: 'start',
      channel: 'out', tabId: tab?.id ?? null, captureSource: 'mic'
    });
    if (!res?.ok) throw new Error(res?.error || 'Не удалось запустить микрофон');
  } catch (err) {
    outStartBtn.disabled = false;
    renderOut({ active: false, status: 'error', detail: err.message });
  }
});

outStopBtn?.addEventListener('click', async () => {
  outStopBtn.disabled = true;
  await chrome.runtime.sendMessage({ target: 'background', type: 'stop', channel: 'out' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target === 'popup' && msg.type === 'state-changed') {
    if (msg.channels?.out) renderOut(msg.channels.out);
  }
});

// --- Громкость перевода OUT ---
function sendOutVolume() {
  if (!outVol) return;
  const t = Number(outVol.value);
  if (outVolVal) outVolVal.textContent = `${t}%`;
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'set-volume',
    channel: 'out',
    transVol: t / 100,
  });
}

outVol?.addEventListener('input', sendOutVolume);

const echoProtection = document.getElementById('echo-protection');
const outSubsCheckbox = document.getElementById('out-subs');

chrome.storage.local.get('shared_settings').then(({ shared_settings }) => {
  if (echoProtection) echoProtection.checked = shared_settings?.echo_protection !== false;
});
chrome.storage.local.get('showOutSubs').then(({ showOutSubs: v }) => {
  if (outSubsCheckbox) outSubsCheckbox.checked = v !== false;
});

echoProtection?.addEventListener('change', () => {
  chrome.runtime.sendMessage({
    target: 'background', type: 'set-echo-protection',
    enabled: echoProtection.checked,
  });
});

outSubsCheckbox?.addEventListener('change', () => {
  chrome.storage.local.set({ showOutSubs: outSubsCheckbox.checked });
});

// --- Вывод звука OUT (setSinkId) ---
const outSinkSel = document.getElementById('out-sink-select');

async function refreshOutputDevices() {
  if (!outSinkSel) return;
  const current = outSinkSel.value || 'default';
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outs = devices.filter((d) => d.kind === 'audiooutput');
    const opts = [{ value: 'default', label: 'Системное устройство (наушники / динамики)' }];
    for (const d of outs) {
      if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
      opts.push({ value: d.deviceId, label: d.label || `Устройство ${d.deviceId.slice(0, 6)}` });
    }
    outSinkSel.replaceChildren(...opts.map((o) => new Option(o.label, o.value)));
    const has = opts.some((o) => o.value === current);
    outSinkSel.value = has ? current : 'default';
  } catch (e) {
    console.warn('[popup] enumerateDevices:', e);
  }
}

chrome.storage.local.get('channel_out_settings').then(({ channel_out_settings }) => {
  const saved = channel_out_settings?.outputSinkId || 'default';
  if (outSinkSel) outSinkSel.value = saved;
  refreshOutputDevices().then(() => {
    if (outSinkSel && saved !== 'default') {
      if ([...outSinkSel.options].some((o) => o.value === saved)) outSinkSel.value = saved;
    }
  });
});

outSinkSel?.addEventListener('change', () => {
  const sinkId = outSinkSel.value || 'default';
  chrome.runtime.sendMessage({
    target: 'background', type: 'set-output-sink', channel: 'out', sinkId,
  });
});

if (navigator.mediaDevices && 'ondevicechange' in navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', refreshOutputDevices);
}
