// Offscreen-документ: тут живёт весь звук.
//
//   вкладка ─ getUserMedia ─► MediaStreamSource ─┬─► originalGain ─► динамики (оригинал)
//                                                └─► AudioWorklet (16 кГц PCM16) ─► WebSocket
//   WebSocket ─► mp3 (base64) ─► decodeAudioData ─► translationGain ─► динамики (перевод)

const WS_URL = 'ws://127.0.0.1:8000/ws/translate';
const TARGET_RATE = 16000;     // то, что ждёт сервер
const CHUNK_MS = 160;          // размер чанка: 2560 сэмплов = 5120 байт
const ORIGINAL_GAIN = 1.0;     // сюда позже добавим приглушение оригинала (ducking)
const TRANSLATION_GAIN = 1.0;
const MAX_BUFFERED = 1_000_000; // если сокет «забит» больше 1 МБ, чанки отбрасываем

// --- НОВЫЕ КОНСТАНТЫ ДЛЯ ПЛАВНОГО ВОСПРОИЗВЕДЕНИЯ ---
const LEAD = 0.08;            // Запас перед стартом первого куска (сек)
const PAUSE = 0.06;           // Естественная пауза между кусками
const FADE = 0.015;           // Плавное появление/затухание (против щелчков)
const SILENCE_THR = 0.01;     // Порог для обрезки тишины по краям
const CATCHUP_FROM = 1.5;     // С какого отставания (сек) начинаем ускорять
const MAX_RATE = 1.25;        // Максимальное ускорение (1.25 = на 25% быстрее)
const MAX_BACKLOG = 8.0;      // Если отстали на 8 сек — сбрасываем очередь
const DUCK_LEVEL = 0.15;      // Приглушение оригинала (15% от текущей громкости)
const DUCK_RELEASE_MS = 350;  // Задержка перед возвратом звука (чтобы не «качало»)

// --- Режим «экран»: защита от петли ---
// Системный звук (loopback) включает всё, что играет Chrome, в том числе озвучку перевода.
// Если включить флаг, пока играет озвучка, чанки на сервер не отправляются (петля исключена,
// но речь оригинала в эти моменты тоже не переводится). По умолчанию выключено.
const SCREEN_GATE_WHILE_TTS = false;
const TTS_TAIL_MS = 400;

let currentTranslation = { mode: 'local' };
let ctx = null;
let stream = null;
let captureMode = 'tab';     // 'tab' | 'screen' | 'mic'
let sessionId = 0;           // метка сессии для конспекта
let lastLogged = { text: '', at: 0 };
const loggedKeysSeen = new Set();
let pcmChannel = null;       // режим экрана: PCM приходит из окна screen-capture
const PCM_CHANNEL = 'synclingua-pcm';
let workletNode = null;
let levelTimer = null;       // следит, что из источника идёт не нулевой сигнал
let originalGain = null;
let translationGain = null;
let ws = null;
let preferredVoice = null; // Голос, который выбрал пользователь
let serverEngine = null;   // 'xtts' или 'piper'
let serverVoice = null;    // Голос, который сейчас активен на сервере
let active = false;
let preferredChunkSeconds = 4.0;
let reconnectTimer = null;
let reconnectAttempts = 0;
let nextPlayTime = 0;          // когда закончится последний запланированный кусок перевода
let playChain = Promise.resolve(); // сохраняет порядок воспроизведения
let currentTransVol = 1.0;
let currentOrigVol = 1.0;
let currentSubtitleOnly = false;
let currentGlossary = "";
let currentTtsEngine = "piper";
let currentEdgeVoice = "ru-RU-DmitryNeural";

// ------------------------------------------------------------ связь с background
function report(status, detail = '') {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'status', status, detail })
    .catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'start-capture') {
        preferredVoice = msg.voice ?? null;
        preferredChunkSeconds = msg.chunkSeconds ?? 4.0;
        currentTranslation = msg.translation || { mode: 'local' };
        currentSubtitleOnly = msg.subtitleOnly ?? false;
        currentGlossary = msg.glossary ?? "";
        currentTtsEngine = msg.ttsEngine ?? "piper";
        await startCapture(msg.streamId, msg.captureSource ?? 'tab');
      }
      else if (msg.type === 'stop-capture') await stopCapture();
      else if (msg.type === 'set-voice') {
        preferredVoice = msg.voice;
        applyPreferredVoice();
      }
      else if (msg.type === 'set-chunk') {
        preferredChunkSeconds = msg.value;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'set-chunk', value: preferredChunkSeconds }));
        }
      }
      else if (msg.type === 'set-subtitle-only') {
        currentSubtitleOnly = msg.value;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'set-subtitle-only', value: currentSubtitleOnly }));
        }
      }      
	  else if (msg.type === 'set-glossary') {
          currentGlossary = msg.glossary;
          if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'set-glossary', glossary: currentGlossary }));
          }
      }
	  else if (msg.type === 'set-tts-engine') {
          currentTtsEngine = msg.engine;
          currentEdgeVoice = msg.voice;
          if (msg.voice) preferredVoice = msg.voice; // после переподключения вернётся именно этот голос
          if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'set-tts-engine', engine: currentTtsEngine, voice: currentEdgeVoice }));
          }
      }
	  else if (msg.type === 'set-volume') {
        currentTransVol = msg.transVol;
        currentOrigVol = msg.origVol;
        
        applyOriginalGain(); // Применяем громкость с учетом ducking
        if (translationGain) {
            translationGain.gain.setTargetAtTime(currentTransVol, ctx.currentTime, 0.05);
        }
      }
      else if (msg.type === 'set-translation') {
        currentTranslation = msg; // сохраняем на случай переподключения
        delete currentTranslation.type;
        delete currentTranslation.target;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ 
            type: 'set-translation', 
            ...currentTranslation 
          }));
        }
      }
      else if (msg.type === 'request-srt') {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'export-srt' }));
        }
      }
      sendResponse({ ok: true });
      
    } catch (err) {
      console.error('[offscreen]', err);
      await stopCapture();
      sendResponse({ ok: false, error: String(err?.message ?? err) });
    }
  })();
  
  return true;
});

// ------------------------------------------------------------ захват
// Вкладка: оставлено ровно как было (работает).
// Сначала документированная форма с mandatory: она гарантированно привязывается к вкладке.
// Плоский синтаксис Chrome мог молча «не заметить» и открыть микрофон по умолчанию (без ошибки):
// отсюда «шип» и тишина на сервере. Плоский оставлен как запасной вариант; ошибки доступа не маскируем.
async function getTabStream(streamId) {
  const src = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { mandatory: src }, video: false });
  } catch (err) {
    if (!['OverconstrainedError', 'TypeError', 'NotFoundError'].includes(err?.name)) throw err;
    console.warn('[offscreen] mandatory не принят, пробую плоский синтаксис:', err);
    return navigator.mediaDevices.getUserMedia({ audio: { ...src }, video: false });
  }
}

// Диагностика: если Chrome вместо вкладки открыл микрофон, это видно по deviceId 'default'.
function checkTabTrack(track) {
  const st = track?.getSettings?.() ?? {};
  console.info('[offscreen] Дорожка захвата вкладки:', { label: track?.label, deviceId: st.deviceId, sampleRate: st.sampleRate, channelCount: st.channelCount });
  if (st.deviceId === 'default' || st.deviceId === 'communications') {
    throw new Error('Chrome открыл микрофон вместо звука вкладки. Обновите страницу вкладки (F5) и запустите снова.');
  }
}

// Если из источника 8 секунд подряд идёт абсолютная тишина, пишем об этом в статус попапа.
function startLevelWatch(source, isMic = false) {
  stopLevelWatch();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser); // выход не подключаем: анализатор работает и так
  const buf = new Float32Array(analyser.fftSize);
  const t0 = performance.now();
  let heard = false, warned = false;
  levelTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > peak) peak = v; }
    if (peak > 0.0005) {
      if (!heard) console.info('[offscreen] Звук из источника есть, пик:', peak.toFixed(4));
      heard = true;
      if (warned) { warned = false; report('running', ''); }
    } else if (!heard && !warned && performance.now() - t0 > 8000) {
      warned = true;
      console.warn('[offscreen] Источник отдаёт абсолютную тишину уже 8 секунд.');
      report('running', isMic
        ? 'С микрофона идёт тишина: проверьте, что выбран правильный микрофон и он не выключен.'
        : 'Из вкладки идёт тишина: звук включён, видео не на паузе?');
    }
  }, 500);
}

function stopLevelWatch() {
  clearInterval(levelTimer);
  levelTimer = null;
}

function describeCaptureError(err, source) {
  if (source === 'mic') {
    switch (err?.name) {
      case 'NotAllowedError':
        return 'Нет доступа к микрофону. Выберите «Микрофон» в попапе ещё раз и разрешите доступ на открывшейся странице.';
      case 'NotFoundError':
        return 'Микрофон не найден. Подключите устройство ввода.';
      case 'NotReadableError':
        return 'Микрофон занят другим приложением.';
      default:
        return `Не удалось включить микрофон (${err?.name ?? 'Error'}${err?.message ? ': ' + err.message : ''}).`;
    }
  }
  const isScreen = source === 'screen';
  const what = isScreen ? 'экран' : 'вкладку';
  switch (err?.name) {
    case 'NotAllowedError':
      return isScreen
        ? `Chrome не дал доступ к захвату (${what}). Выберите источник заново.`
        : 'Chrome не дал доступ к звуку вкладки. Откройте нужную вкладку, нажмите значок расширения на ней и запустите снова.';
    case 'AbortError':
      return `Chrome не смог запустить захват (${what}). Выберите источник заново.`;
    case 'NotReadableError':
      return `Источник (${what}) занят или недоступен. Выберите его заново.`;
    default:
      return `Не удалось захватить ${what} (${err?.name ?? 'Error'}${err?.message ? ': ' + err.message : ''}).`;
  }
}

function releaseStream() {
  if (!stream) return;
  stream.getTracks().forEach((t) => {
    t.onended = null;
    try { t.stop(); } catch { /* ignore */ }
  });
  stream = null;
}

async function startCapture(streamId, captureSource) {
  if (active) await stopCapture();

  const isScreen = captureSource === 'screen';
  const isMic = captureSource === 'mic';
  console.info('[offscreen] startCapture, captureSource =', captureSource);
  captureMode = isScreen ? 'screen' : (isMic ? 'mic' : 'tab');
  sessionId = Date.now();

  if (isMic) {
    // Захват микрофона
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      });
    } catch (err) {
      console.error('[offscreen] Ошибка getUserMedia (mic):', err);
      throw new Error(describeCaptureError(err, 'mic'));
    }
    if (!stream.getAudioTracks().length) {
      releaseStream();
      throw new Error('Микрофон не передаёт аудиодорожку.');
    }
  } else if (isScreen) {
    // Экран: stream открывается в окне screen-capture (через BroadcastChannel)
    // Здесь мы ничего не запрашиваем.
  } else {
    // Захват вкладки
    if (!streamId) throw new Error('Не получен идентификатор источника (streamId).');
    try {
      stream = await getTabStream(streamId); // <--- ВОТ ЭТА СТРОКА БЫЛА ПОТЕРЯНА
    } catch (err) {
      console.error('[offscreen] Ошибка getUserMedia (tab):', err);
      throw new Error(describeCaptureError(err, 'tab'));
    }
    if (!stream.getAudioTracks().length) {
      releaseStream();
      throw new Error('В выбранном источнике нет звука.');
    }
    try {
      checkTabTrack(stream.getAudioTracks()[0]);
    } catch (err) {
      releaseStream();
      throw err;
    }
  }

  ctx = new AudioContext(); // родная частота устройства
  await ctx.resume();

  originalGain = ctx.createGain();
  translationGain = ctx.createGain();
  translationGain.gain.value = TRANSLATION_GAIN;
  translationGain.connect(ctx.destination);

  if (isScreen) {
    originalGain.gain.value = 0;
    pcmChannel = new BroadcastChannel(PCM_CHANNEL);
    pcmChannel.onmessage = (e) => { if (active) sendChunk(e.data); };
  } else {
    await ctx.audioWorklet.addModule('audio-processor.js');
    const source = ctx.createMediaStreamSource(stream);

    if (isMic) {
      // Микрофон: свой голос в динамики не выводим (чтобы не было эха)
      originalGain.gain.value = 0;
    } else {
      // Вкладка: возвращаем звук в динамики
      originalGain.gain.value = ORIGINAL_GAIN;
      source.connect(originalGain).connect(ctx.destination);
    }

    workletNode = new AudioWorkletNode(ctx, 'pcm16-processor', {
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { targetRate: TARGET_RATE, chunkMs: CHUNK_MS },
    });
    workletNode.port.onmessage = (e) => sendChunk(e.data);
    source.connect(workletNode);
    workletNode.connect(ctx.destination);
    startLevelWatch(source, isMic);
  }

  active = true;
  nextPlayTime = 0;
  reconnectAttempts = 0;
  connectWs();
}

async function stopCapture() {
  active = false;
  clearTimeout(reconnectTimer);
    // --- НОВОЕ ---
  clearTimeout(duckTimer);
  scheduled.clear();
  ducked = false;
  // ------------
  serverEngine = serverVoice = null;
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  if (workletNode) {
    workletNode.port.onmessage = null;
    workletNode.disconnect();
    workletNode = null;
  }
  stopLevelWatch();
  releaseStream(); // звук вкладки возвращается в норму
  if (pcmChannel) { pcmChannel.onmessage = null; pcmChannel.close(); pcmChannel = null; }
  if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => {});
  ctx = originalGain = translationGain = null;
  playChain = Promise.resolve();
}

// ------------------------------------------------------------ WebSocket
async function connectWs() {
    // Запрашиваем токен у сервера перед подключением
    let token = "";
    let success = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetch('http://127.0.0.1:8000/auth');
            const data = await res.json();
            token = data.token;
            success = true;
            break; // Успех, выходим из цикла
        } catch (e) {
            console.warn(`[offscreen] Попытка ${attempt} получить токен провалилась: ${e.message}`);
            if (attempt < 3) await new Promise(r => setTimeout(r, 1000)); // Ждем 1 сек перед повтором
        }
    }

    if (!success) {
        console.error("[offscreen] Не удалось получить токен авторизации после 3 попыток");
        report('reconnecting', 'Ошибка авторизации');
        return; 
    }

    const sock = new WebSocket(`${WS_URL}?token=${token}`);
    ws = sock;
    
    sock.onopen = () => {
      if (sock !== ws) return;
      reconnectAttempts = 0;
      
      // Отправляем команду серверу о выборе языка
      const mode = captureMode === 'mic' ? 'ru-en' : 'en-ru';
      sock.send(JSON.stringify({ type: 'set-language-mode', mode: mode }));

      sock.send(JSON.stringify({
        type: 'config', format: 'pcm16', sample_rate: TARGET_RATE, channels: 1,
      }));
      console.log(`[offscreen] Отправляем subtitle_only = ${currentSubtitleOnly}`);
      sock.send(JSON.stringify({ type: 'set-subtitle-only', value: currentSubtitleOnly }));
      sock.send(JSON.stringify({ type: 'set-chunk', value: preferredChunkSeconds }));
      sock.send(JSON.stringify({ 
          type: 'set-translation', 
          ...currentTranslation 
      }));
      sock.send(JSON.stringify({ type: 'set-glossary', glossary: currentGlossary }));
      sock.send(JSON.stringify({ type: 'set-tts-engine', engine: currentTtsEngine }));
      report('running');
    };

  sock.onmessage = (ev) => {
    if (sock === ws) handleServerMessage(ev.data);
  };

  sock.onerror = () => { /* подробности придут в onclose */ };

  sock.onclose = () => {
    if (sock !== ws || !active) return;
    // Экспоненциальная пауза: 1, 2, 4, 8, 10, 10... секунд
    const delay = Math.min(1000 * 2 ** reconnectAttempts++, 10000);
    report('reconnecting', `повтор через ${Math.round(delay / 1000)} с`);
    reconnectTimer = setTimeout(() => active && connectWs(), delay);
  };
}

function sendChunk(buffer) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return; 
  if (ws.bufferedAmount > MAX_BUFFERED) return;
  if (SCREEN_GATE_WHILE_TTS && captureMode === 'screen' && ttsIsPlaying()) return;
  ws.send(buffer); // Отправляем сырые байты, сервер уже умеет их принимать!
}

// Отправляем голос на сервер, если он изменился
function applyPreferredVoice() {
  if (!preferredVoice) return;
  if (preferredVoice === serverVoice) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  
  // Всегда отправляем set-xtts-voice, сервер обработает его для любого движка
  ws.send(JSON.stringify({ type: 'set-xtts-voice', voice: preferredVoice }));
  console.log(`[offscreen] Отправлена смена голоса: ${preferredVoice}`);
}

function handleServerMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  switch (msg.type) {
    case 'audio':
      logFieldsOnce(msg);
      // ДОБАВЛЯЕМ .catch(), чтобы ошибка не ломала всю очередь
      playChain = playChain
        .then(() => playMp3(msg.data, msg.seq))
        .catch(err => console.error('[offscreen] Ошибка очереди аудио:', err));
        
      if (msg.text) {
          chrome.runtime.sendMessage({ target: 'background', type: 'show-subtitle', text: msg.text }).catch(() => {});
          logPhrase(msg);
      }
      break;
    case 'error':
      console.warn('[server error]', msg.message);
      if (msg.fatal) {
          chrome.runtime.sendMessage({ target: 'background', type: 'fatal-error', detail: msg.message }).catch(() => {});
      } else {
          report('running', `Сервер: ${msg.message}`);
      }
      break;
    case 'ready':
      serverEngine = msg.engine ?? null;
      serverVoice = msg.voice ?? null;
      applyPreferredVoice();
      // Отправляем команду в background, чтобы сбросить LOC при успешном подключении
      chrome.runtime.sendMessage({ target: 'background', type: 'clear-badge' }).catch(() => {});
      break;
    case 'voice_changed':
      serverVoice = msg.voice;
      report('running', `Голос: ${msg.voice}`);
      break;
    case 'no_speech':
    case 'subtitle':
      if (msg.text) {
          chrome.runtime.sendMessage({ target: 'background', type: 'show-subtitle', text: msg.text }).catch(() => {});
          if (msg.type === 'subtitle') {
            logFieldsOnce(msg);
            logPhrase(msg);
          }
      }
      break;    
    case 'srt-data':
        chrome.runtime.sendMessage({ target: 'background', type: 'srt-data', content: msg.content }).catch(() => {});
        break;
	case 'info':
      if (msg.message === "Настройки перевода применены") {
          // Если это просто смена режима — принудительно гасим бейдж
          chrome.runtime.sendMessage({ target: 'background', type: 'clear-badge' }).catch(() => {});
      } else {
          // Если это сообщение от Fallback (упало/восстановилось) — показываем в попапе и на иконке
          chrome.runtime.sendMessage({ 
            target: 'background', 
            type: 'show-fallback-info', 
            message: msg.message 
          }).catch(() => {});
      }
      break;
    default:
      console.debug('[server]', msg);
  }
}

// ------------------------------------------------------------ конспект
// Каждая фраза уходит в background (он хранит журнал), оттуда её показывает окно «Конспект».
// Текст оригинала берётся из любого из этих полей сообщения сервера, если сервер его присылает.
const ORIGINAL_KEYS = ['original', 'original_text', 'source_text', 'text_original', 'orig', 'transcript', 'src_text', 'text_src'];

function logFieldsOnce(msg) {
  // Один раз на тип сообщения пишем в консоль список полей: видно, есть ли в нём оригинал.
  if (loggedKeysSeen.has(msg.type)) return;
  loggedKeysSeen.add(msg.type);
  console.info(`[offscreen] поля сообщения "${msg.type}":`, Object.keys(msg).filter((k) => k !== 'data').join(', '));
}

function pickOriginal(msg) {
  for (const k of ORIGINAL_KEYS) {
    if (typeof msg[k] === 'string' && msg[k].trim()) return msg[k].trim();
  }
  return '';
}

function logPhrase(msg) {
  const text = String(msg.text ?? '').trim();
  if (!text) return;
  const now = Date.now();
  if (text === lastLogged.text && now - lastLogged.at < 2500) return; // дубль (audio + subtitle)
  lastLogged = { text, at: now };

  const entry = {
    id: now.toString(36) + Math.random().toString(36).slice(2, 7),
    t: now,
    session: sessionId || now,
    seq: msg.seq ?? null,
    text,
    original: pickOriginal(msg),
    starred: false,
  };
  chrome.runtime.sendMessage({ target: 'background', type: 'transcript-add', entry }).catch(() => {});
}

// ------------------------------------------------------------ воспроизведение
// --- НОВАЯ ФУНКЦИЯ ДЛЯ ПРИГЛУШЕНИЯ ---
let scheduled = new Set();
let ducked = false;
let duckTimer = null;
let ttsQuietUntil = 0;

function ttsIsPlaying() {
  return scheduled.size > 0 || performance.now() < ttsQuietUntil;
}

function applyOriginalGain() {
  if (!originalGain || !ctx) return;
  const target = currentOrigVol * (ducked ? DUCK_LEVEL : 1);
  originalGain.gain.setTargetAtTime(target, ctx.currentTime, 0.1);
}

function setDuck(on) {
  clearTimeout(duckTimer);
  if (on) {
    ducked = true;
    applyOriginalGain();
  } else {
    duckTimer = setTimeout(() => {
      ducked = false;
      applyOriginalGain();
    }, DUCK_RELEASE_MS);
  }
}

function trimSilence(buf) {
  const d = buf.getChannelData(0);
  const sampleRate = buf.sampleRate;
  const SILENCE_THR = 0.01; // Порог тишины
  const MIN_PAUSE = 0.3;    // Вырезаем паузы дольше 300 мс
  
  const minPauseSamples = MIN_PAUSE * sampleRate;
  const pad = Math.round(0.02 * sampleRate);

  // 1. Находим границы речи (начало и конец)
  let a = 0, b = d.length - 1;
  while (a < b && Math.abs(d[a]) < SILENCE_THR) a++;
  while (b > a && Math.abs(d[b]) < SILENCE_THR) b--;
  a = Math.max(0, a - pad);
  b = Math.min(d.length - 1, b + pad);

  // 2. Ищем длинные паузы внутри и склеиваем речь
  const newLength = b - a + 1;
  const out = new Float32Array(newLength);
  let outIdx = 0;
  let silenceCount = 0;
  let inSpeech = false;

  for (let i = a; i <= b; i++) {
    const isSilent = Math.abs(d[i]) < SILENCE_THR;

    if (isSilent) {
      silenceCount++;
      // Если пауза превысила лимит, не копируем её (вырезаем)
      if (silenceCount > minPauseSamples) {
        inSpeech = false;
        continue; 
      }
    } else {
      silenceCount = 0;
      inSpeech = true;
    }
    
    out[outIdx++] = d[i];
  }

  // Создаем новый буфер
  const result = ctx.createBuffer(1, outIdx, sampleRate);
  result.getChannelData(0).set(out.subarray(0, outIdx));

  return { buffer: result, offset: 0, duration: result.duration };
}

function dropScheduled() {
  for (const s of scheduled) { try { s.stop(); } catch {} }
  scheduled.clear();
  nextPlayTime = 0;
}

async function playMp3(b64, seq) {
  if (!ctx || !active) return;
  
  // ДОБАВЛЯЕМ: Принудительно будим аудиоконтекст, если браузер его усыпил
  if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch (e) { console.warn("Не удалось разбудить AudioContext", e); }
  }

  let audioBuffer;
  try {
    audioBuffer = await ctx.decodeAudioData(base64ToBytes(b64).buffer);
  } catch (err) {
    console.error(`[offscreen] decode seq=${seq}`, err);
    return;
  }
  if (!ctx || !active) return; 

  const now = ctx.currentTime;
  let backlog = Math.max(0, nextPlayTime - now);

  // Если отстали слишком сильно, сбрасываем накопленное
  if (backlog > MAX_BACKLOG) {
    dropScheduled();
    backlog = 0;
  }

  // Плавное ускорение при отставании
  const rate = 1.0; // Всегда играем с нормальной скоростью, никакого ускорения
  const { buffer: trimmedBuffer, offset, duration } = trimSilence(audioBuffer);
  const realDur = duration / rate;

  const src = ctx.createBufferSource();
  src.buffer = trimmedBuffer; // используем обрезанный буфер
  src.playbackRate.value = rate; 

  const env = ctx.createGain(); // Огибающая для фейдов
  src.connect(env).connect(translationGain);

  const startAt = backlog > 0 ? nextPlayTime + PAUSE : now + LEAD;

  // Настраиваем плавное появление и затухание
  env.gain.setValueAtTime(0, startAt);
  env.gain.linearRampToValueAtTime(1, startAt + FADE);
  env.gain.setValueAtTime(1, Math.max(startAt + FADE, startAt + realDur - FADE));
  env.gain.linearRampToValueAtTime(0, startAt + realDur);

  scheduled.add(src);
  setDuck(true); // Приглушаем оригинал
  
  src.onended = () => {
    scheduled.delete(src);
    ttsQuietUntil = performance.now() + TTS_TAIL_MS;
    if (scheduled.size === 0) setDuck(false); // Возвращаем звук, только когда всё доиграло
  };

  src.start(startAt, offset, duration);
  nextPlayTime = startAt + realDur;
}

// ------------------------------------------------------------ base64
function bytesToBase64(bytes) {
  let bin = '';
  const STEP = 0x8000; // по кускам, чтобы не упереться в лимит аргументов apply()
  for (let i = 0; i < bytes.length; i += STEP) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}