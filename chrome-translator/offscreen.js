const WS_URL = 'ws://127.0.0.1:8000/ws/translate';
const TARGET_RATE = 16000;
const CHUNK_MS = 160;
const ORIGINAL_GAIN = 1.0;
const TRANSLATION_GAIN = 1.0;
const MAX_BUFFERED = 1_000_000;

const LEAD = 0.08;
const PAUSE = 0.06;
const FADE = 0.015;
const SILENCE_THR = 0.01;
const CATCHUP_FROM = 1.5;
const MAX_RATE = 1.25;
const MAX_BACKLOG = 8.0;
const DUCK_LEVEL = 0.15;
const DUCK_RELEASE_MS = 350;

const SCREEN_GATE_WHILE_TTS = false;
const TTS_TAIL_MS = 400;
const ACOUSTIC_TAIL_MS = 400;

const acousticPolicy = {
  mode: 'auto',
  gateUntilMs: new Map(),
  setMode(mode) {
    this.mode = mode === 'off' ? 'off' : 'auto';
    if (this.mode === 'off') this.gateUntilMs.clear();
  },
  extendGate(channel, untilMs) {
    if (this.mode !== 'auto') return;
    const cur = this.gateUntilMs.get(channel) || 0;
    if (untilMs > cur) this.gateUntilMs.set(channel, untilMs);
  },
  isGated(channel) {
    if (this.mode !== 'auto') return false;
    return performance.now() < (this.gateUntilMs.get(channel) || 0);
  },
  clear() { this.gateUntilMs.clear(); }
};

const PCM_CHANNEL = 'synclingua-pcm:in';
const ORIGINAL_KEYS = ['original', 'original_text', 'source_text', 'text_original', 'orig', 'transcript', 'src_text', 'text_src'];

function getTabStream(streamId) {
  const src = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  return navigator.mediaDevices.getUserMedia({ audio: { mandatory: src }, video: false })
    .catch((err) => {
      if (!['OverconstrainedError', 'TypeError', 'NotFoundError'].includes(err?.name)) throw err;
      return navigator.mediaDevices.getUserMedia({ audio: { ...src }, video: false });
    });
}
function checkTabTrack(track) {
  const st = track?.getSettings?.() ?? {};
  if (st.deviceId === 'default' || st.deviceId === 'communications') {
    throw new Error('Chrome открыл микрофон вместо звука вкладки. Обновите страницу вкладки (F5) и запустите снова.');
  }
}
function describeCaptureError(err, source) {
  if (source === 'mic') {
    switch (err?.name) {
      case 'NotAllowedError': return 'Нет доступа к микрофону. Выберите «Микрофон» в попапе ещё раз и разрешите доступ.';
      case 'NotFoundError': return 'Микрофон не найден.';
      case 'NotReadableError': return 'Микрофон занят другим приложением.';
      default: return `Не удалось включить микрофон (${err?.name ?? 'Error'}).`;
    }
  }
  const isScreen = source === 'screen';
  const what = isScreen ? 'экран' : 'вкладку';
  switch (err?.name) {
    case 'NotAllowedError':
      return isScreen ? 'Chrome не дал доступ к захвату экрана.' : 'Chrome не дал доступ к звуку вкладки.';
    case 'AbortError': return `Chrome не смог запустить захват (${what}).`;
    case 'NotReadableError': return `Источник (${what}) занят или недоступен.`;
    default: return `Не удалось захватить ${what} (${err?.name ?? 'Error'}).`;
  }
}
function bytesToBase64(bytes) {
  let bin = '';
  const STEP = 0x8000;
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
function pickOriginal(msg) {
  for (const k of ORIGINAL_KEYS) {
    if (typeof msg[k] === 'string' && msg[k].trim()) return msg[k].trim();
  }
  return '';
}

class MicrophoneManager {
  constructor() { this._stream = null; this._consumers = new Set(); this._pending = null; }
  async acquire(channel, constraints) {
    this._consumers.add(channel);
    if (this._stream && this._stream.getAudioTracks().some((t) => t.readyState === 'live')) return this._stream;
    if (this._pending) { await this._pending; return this._stream; }
    this._pending = navigator.mediaDevices.getUserMedia({ audio: constraints, video: false })
      .then((s) => { this._stream = s; return s; })
      .finally(() => { this._pending = null; });
    return this._pending;
  }
  release(channel) {
    this._consumers.delete(channel);
    if (this._consumers.size === 0 && this._stream) {
      this._stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      this._stream = null;
    }
  }
}
const micManager = new MicrophoneManager();

class Channel {
  constructor(name) {
    this.name = name;
    this.generation = 0;
    this.active = false;
    this._startToken = 0;

    this.ctx = null;
    this.stream = null;
    this.captureMode = 'tab';
    this.sessionId = 0;
    this.lastLogged = { text: '', at: 0 };
    this.loggedKeysSeen = new Set();
    this.pcmChannel = null;
    this.workletNode = null;
    this.levelTimer = null;
    this.originalGain = null;
    this.translationGain = null;
    this.ws = null;
    this.preferredVoice = null;
    this.serverEngine = null;
    this.serverVoice = null;
    this.preferredChunkSeconds = 4.0;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.nextPlayTime = 0;
    this.playChain = Promise.resolve();
    this.currentTransVol = 1.0;
    this.currentOrigVol = 1.0;
    this.currentSubtitleOnly = false;
    this.currentGlossary = '';
    this.currentTtsEngine = 'piper';
    this.currentEdgeVoice = 'ru-RU-DmitryNeural';
    this.currentTranslation = { mode: 'local' };

    this.scheduled = new Set();
    this.ducked = false;
    this.duckTimer = null;
    this.ttsQuietUntil = 0;

    this.outputSinkId = null;
    this._outDest = null;
    this._outAudio = null;
  }

  report(status, detail = '') {
    chrome.runtime.sendMessage({
      target: 'background', type: 'status',
      channel: this.name, generation: this.generation, status, detail,
    }).catch(() => {});
  }
  showSubtitle(text) {
    chrome.runtime.sendMessage({
      target: 'background', type: 'show-subtitle',
      channel: this.name, generation: this.generation, text,
    }).catch(() => {});
  }
  fatalError(detail) {
    chrome.runtime.sendMessage({
      target: 'background', type: 'fatal-error',
      channel: this.name, generation: this.generation, detail,
    }).catch(() => {});
  }
  clearBadge() {
    chrome.runtime.sendMessage({ target: 'background', type: 'clear-badge' }).catch(() => {});
  }
  sendSrtData(content) {
    chrome.runtime.sendMessage({
      target: 'background', type: 'srt-data',
      channel: this.name, generation: this.generation, content,
    }).catch(() => {});
  }
  sendFallbackInfo(message) {
    chrome.runtime.sendMessage({
      target: 'background', type: 'show-fallback-info',
      channel: this.name, generation: this.generation, message,
    }).catch(() => {});
  }

  async handleMessage(msg) {
    try {
      if (msg.type === 'start-capture') {
        acousticPolicy.setMode(msg.echoProtection === false ? 'off' : 'auto');
        this.outputSinkId = msg.outputSinkId || null;
        this.preferredVoice = msg.voice ?? this.preferredVoice;
        this.preferredChunkSeconds = msg.chunkSeconds ?? 4.0;
        this.currentTranslation = msg.translation || { mode: 'local' };
        this.currentSubtitleOnly = msg.subtitleOnly ?? false;
        this.currentGlossary = msg.glossary ?? '';
        this.currentTtsEngine = msg.ttsEngine ?? 'piper';
        try {
          await this.startCapture(msg.streamId, msg.captureSource ?? 'tab', msg.generation);
        } catch (err) {
          await this.stopCapture();
          throw err;
        }
      }
      else if (msg.type === 'stop-capture') await this.stopCapture();
      else if (msg.type === 'set-voice') {
        this.preferredVoice = msg.voice;
        this.applyPreferredVoice();
      }
      else if (msg.type === 'set-chunk') {
        this.preferredChunkSeconds = msg.value;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'set-chunk', value: this.preferredChunkSeconds }));
        }
      }
      else if (msg.type === 'set-subtitle-only') {
        this.currentSubtitleOnly = msg.value;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'set-subtitle-only', value: this.currentSubtitleOnly }));
        }
      }
      else if (msg.type === 'set-glossary') {
        this.currentGlossary = msg.glossary;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'set-glossary', glossary: this.currentGlossary }));
        }
      }
      else if (msg.type === 'set-tts-engine') {
        this.currentTtsEngine = msg.engine;
        if (msg.voice) this.preferredVoice = msg.voice;
        this.currentEdgeVoice = msg.voice;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({
            type: 'set-tts-engine', engine: this.currentTtsEngine, voice: this.preferredVoice,
          }));
        }
      }
      else if (msg.type === 'set-volume') {
        if (msg.transVol !== undefined) this.currentTransVol = msg.transVol;
        if (msg.origVol !== undefined) this.currentOrigVol = msg.origVol;
        this.applyOriginalGain();
        if (this.translationGain && this.ctx) {
          this.translationGain.gain.setTargetAtTime(this.currentTransVol, this.ctx.currentTime, 0.05);
        }
      }
      else if (msg.type === 'set-output-sink') {
        this.outputSinkId = msg.sinkId || null;
        if (this._outAudio) {
          const target = this.outputSinkId && this.outputSinkId !== 'default' ? this.outputSinkId : '';
          try {
            if (target) await this._outAudio.setSinkId(target);
            else await this._outAudio.setSinkId('');
            this.report('running', `Вывод: ${target ? 'внешнее устройство' : 'системное'}`);
          } catch (err) {
            console.warn('[offscreen:out] setSinkId:', err);
            this.report('running', `Не удалось переключить устройство: ${err?.message || err}`);
          }
        }
      }
      else if (msg.type === 'set-translation') {
        this.currentTranslation = msg;
        delete this.currentTranslation.type;
        delete this.currentTranslation.target;
        delete this.currentTranslation.channel;
        delete this.currentTranslation.generation;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'set-translation', ...this.currentTranslation }));
        }
      }
      else if (msg.type === 'request-srt') {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'export-srt' }));
        }
      }
    } catch (err) {
      console.error(`[offscreen:${this.name}]`, err);
      throw err;
    }
  }

  startLevelWatch(source, isMic = false) {
    this.stopLevelWatch();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const t0 = performance.now();
    let heard = false, warned = false;
    this.levelTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > peak) peak = v; }
      if (peak > 0.0005) {
        heard = true;
        if (warned) { warned = false; this.report('running', ''); }
      } else if (!heard && !warned && performance.now() - t0 > 8000) {
        warned = true;
        this.report('running', isMic
          ? 'С микрофона идёт тишина: проверьте, что выбран правильный микрофон и он не выключен.'
          : 'Из вкладки идёт тишина: звук включён, видео не на паузе?');
      }
    }, 500);
  }
  stopLevelWatch() {
    clearInterval(this.levelTimer);
    this.levelTimer = null;
  }
  releaseStream() {
    if (!this.stream) return;
    this.stream.getTracks().forEach((t) => {
      t.onended = null;
      try { t.stop(); } catch {}
    });
    this.stream = null;
  }

  async startCapture(streamId, captureSource, generation) {
    if (this.active) await this.stopCapture();
    const startToken = ++this._startToken;
    this.generation = generation ?? (this.generation + 1);

    const isScreen = captureSource === 'screen';
    const isMic = captureSource === 'mic';
    const isOut = this.name === 'out';

    if (isOut && !isMic) throw new Error('Канал out поддерживает только микрофон');

    this.captureMode = isScreen ? 'screen' : (isMic ? 'mic' : 'tab');
    this.sessionId = Date.now();

    if (isMic) {
      try {
        this.stream = await micManager.acquire(this.name, {
          echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        });
      } catch (err) {
        throw new Error(describeCaptureError(err, 'mic'));
      }
      if (this._startToken !== startToken) {
        micManager.release(this.name); this.stream = null; return;
      }
      if (!this.stream.getAudioTracks().length) {
        micManager.release(this.name); this.stream = null;
        throw new Error('Микрофон не передаёт аудиодорожку.');
      }
    } else if (!isScreen) {
      if (!streamId) throw new Error('Не получен идентификатор источника (streamId).');
      try {
        this.stream = await getTabStream(streamId);
      } catch (err) {
        throw new Error(describeCaptureError(err, 'tab'));
      }
      if (this._startToken !== startToken) { this.releaseStream(); return; }
      if (!this.stream.getAudioTracks().length) { this.releaseStream(); throw new Error('В источнике нет звука.'); }
      try { checkTabTrack(this.stream.getAudioTracks()[0]); } catch (err) { this.releaseStream(); throw err; }
    }

    this.ctx = new AudioContext();
    await this.ctx.resume();
    if (this._startToken !== startToken) {
      await this.ctx.close().catch(() => {});
      this.ctx = null;
      if (isMic) { micManager.release(this.name); this.stream = null; } else this.releaseStream();
      return;
    }

    this.originalGain = this.ctx.createGain();
    this.translationGain = this.ctx.createGain();
    this.translationGain.gain.value = TRANSLATION_GAIN;

    if (this.name === 'out') {
      // TTS канала out идёт через <audio> с setSinkId (можно направить в виртуальный кабель).
      this._outDest = this.ctx.createMediaStreamDestination();
      this.translationGain.connect(this._outDest);
      this._outAudio = new Audio();
      this._outAudio.srcObject = this._outDest.stream;
      this._outAudio.autoplay = true;
      if (this.outputSinkId && this.outputSinkId !== 'default') {
        try { await this._outAudio.setSinkId(this.outputSinkId); }
        catch (err) { console.warn('[offscreen:out] setSinkId на старте не сработал:', err); }
      }
      this._outAudio.play().catch((err) => console.warn('[offscreen:out] play():', err));
    } else {
      this.translationGain.connect(this.ctx.destination);
    }

    if (isScreen) {
      this.originalGain.gain.value = 0;
      this.pcmChannel = new BroadcastChannel(PCM_CHANNEL);
      this.pcmChannel.onmessage = (e) => {
        if (this.active && this._startToken === startToken) this.sendChunk(e.data);
      };
    } else {
      await this.ctx.audioWorklet.addModule('audio-processor.js');
      const source = this.ctx.createMediaStreamSource(this.stream);
      if (isMic || isOut) {
        this.originalGain.gain.value = 0;
      } else {
        this.originalGain.gain.value = ORIGINAL_GAIN;
        source.connect(this.originalGain).connect(this.ctx.destination);
      }
      this.workletNode = new AudioWorkletNode(this.ctx, 'pcm16-processor', {
        channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { targetRate: TARGET_RATE, chunkMs: CHUNK_MS },
      });
      this.workletNode.port.onmessage = (e) => {
        if (this.active && this._startToken === startToken) this.sendChunk(e.data);
      };
      source.connect(this.workletNode);
      this.workletNode.connect(this.ctx.destination);
      this.startLevelWatch(source, isMic || isOut);
    }

    if (this._startToken !== startToken) {
      await this.stopCapture();
      return;
    }

    this.active = true;
    this.nextPlayTime = 0;
    this.reconnectAttempts = 0;
    this.connectWs(startToken);
  }

  async stopCapture() {
    const mode = this.captureMode;
    this._startToken++;
    this.active = false;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = null;
    clearTimeout(this.duckTimer); this.duckTimer = null;
    this.stopLevelWatch();

    if (this.ws) {
      const w = this.ws; this.ws = null;
      w.onopen = w.onmessage = w.onclose = w.onerror = null;
      try { w.close(); } catch {}
    }
    this.dropScheduled();

    if (mode === 'mic') {
      micManager.release(this.name);
      this.stream = null;
    } else {
      this.releaseStream();
    }
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try { this.workletNode.disconnect(); } catch {}
      this.workletNode = null;
    }
    if (this.pcmChannel) {
      this.pcmChannel.onmessage = null;
      try { this.pcmChannel.close(); } catch {}
      this.pcmChannel = null;
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      const c = this.ctx; this.ctx = null;
      try { await Promise.race([c.close(), new Promise((r) => setTimeout(r, 500))]); } catch {}
    }
    this.ctx = null;
    this.originalGain = null;
    this.translationGain = null;
    this.playChain = Promise.resolve();
    this.nextPlayTime = 0;
    this.ducked = false;
    this.scheduled.clear();
    this.serverEngine = this.serverVoice = null;
    if (this._outAudio) {
      try { this._outAudio.pause(); } catch {}
      this._outAudio.srcObject = null;
      this._outAudio = null;
    }
    this._outDest = null;
    this.captureMode = 'tab';
  }

  async connectWs(startToken) {
    let token = '';
    let success = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!this.active || this._startToken !== startToken) return;
      try {
        const res = await fetch('http://127.0.0.1:8000/auth');
        const data = await res.json();
        token = data.token; success = true; break;
      } catch (e) {
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!success) { this.report('reconnecting', 'Ошибка авторизации'); return; }
    if (!this.active || this._startToken !== startToken) return;

    const sock = new WebSocket(`${WS_URL}?token=${token}&channel=${this.name}`);
    this.ws = sock;

    sock.onopen = () => {
      if (sock !== this.ws || !this.active || this._startToken !== startToken) return;
      this.reconnectAttempts = 0;
      if (this.name === 'in') {
        const mode = this.captureMode === 'mic' ? 'ru-en' : 'en-ru';
        sock.send(JSON.stringify({ type: 'set-language-mode', mode }));
      }
      sock.send(JSON.stringify({ type: 'config', format: 'pcm16', sample_rate: TARGET_RATE, channels: 1 }));
      sock.send(JSON.stringify({ type: 'set-subtitle-only', value: this.currentSubtitleOnly }));
      sock.send(JSON.stringify({ type: 'set-chunk', value: this.preferredChunkSeconds }));
      sock.send(JSON.stringify({ type: 'set-translation', ...this.currentTranslation }));
      sock.send(JSON.stringify({ type: 'set-glossary', glossary: this.currentGlossary }));
      sock.send(JSON.stringify({
        type: 'set-tts-engine',
        engine: this.currentTtsEngine,
        voice: (this.name === 'in' && this.captureMode === 'mic') ? undefined : this.preferredVoice,
      }));
      this.report('running');
    };

    sock.onmessage = (ev) => {
      if (sock === this.ws && this.active) this.handleServerMessage(ev.data);
    };
    sock.onerror = () => {};

    sock.onclose = () => {
      if (sock !== this.ws || !this.active) return;
      const delay = Math.min(1000 * 2 ** this.reconnectAttempts++, 10000);
      this.report('reconnecting', `повтор через ${Math.round(delay / 1000)} с`);
      this.reconnectTimer = setTimeout(() => {
        if (this.active && this._startToken === startToken) this.connectWs(startToken);
      }, delay);
    };
  }

  sendChunk(buffer) {
    if (!this.active) return;
    if (this.name === 'out' && acousticPolicy.isGated('out')) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > MAX_BUFFERED) return;
    if (this.name === 'in' && SCREEN_GATE_WHILE_TTS && this.captureMode === 'screen' && this.ttsIsPlaying()) return;
    this.ws.send(buffer);
  }

  applyPreferredVoice() {
    if (!this.preferredVoice || this.preferredVoice === this.serverVoice) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: 'set-xtts-voice', voice: this.preferredVoice }));
  }

  handleServerMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.type) {
      case 'audio':
        this.logFieldsOnce(msg);
        this.playChain = this.playChain
          .then(() => this.playMp3(msg.data, msg.seq))
          .catch((err) => console.error(`[offscreen:${this.name}] Ошибка очереди аудио:`, err));
        if (msg.text) {
          this.showSubtitle(msg.text);
          this.logPhrase(msg);
        }
        break;
      case 'error':
        if (msg.fatal) this.fatalError(msg.message);
        else this.report('running', `Сервер: ${msg.message}`);
        break;
      case 'ready':
        this.serverEngine = msg.engine ?? null;
        this.serverVoice = msg.voice ?? null;
        this.applyPreferredVoice();
        this.clearBadge();
        break;
      case 'voice_changed':
        this.serverVoice = msg.voice;
        this.report('running', `Голос: ${msg.voice}`);
        break;
      case 'no_speech':
        break;
      case 'subtitle':
        if (msg.text) {
          this.showSubtitle(msg.text);
          this.logFieldsOnce(msg);
          this.logPhrase(msg);
        }
        break;
      case 'srt-data':
        this.sendSrtData(msg.content);
        break;
      case 'info':
        if (msg.message === 'Настройки перевода применены') this.clearBadge();
        else this.sendFallbackInfo(msg.message);
        break;
      default:
        console.debug(`[server:${this.name}]`, msg);
    }
  }

  logFieldsOnce(msg) {
    if (this.loggedKeysSeen.has(msg.type)) return;
    this.loggedKeysSeen.add(msg.type);
    console.info(`[offscreen:${this.name}] поля "${msg.type}":`, Object.keys(msg).filter((k) => k !== 'data').join(', '));
  }

  logPhrase(msg) {
    const text = String(msg.text ?? '').trim();
    if (!text) return;
    const now = Date.now();
    if (text === this.lastLogged.text && now - this.lastLogged.at < 2500) return;
    this.lastLogged = { text, at: now };
    const entry = {
      id: now.toString(36) + Math.random().toString(36).slice(2, 7),
      t: now,
      session: this.sessionId || now,
      seq: msg.seq ?? null,
      text,
      original: pickOriginal(msg),
      starred: false,
      channel: this.name,
    };
    chrome.runtime.sendMessage({
      target: 'background', type: 'transcript-add',
      entry, channel: this.name, generation: this.generation,
    }).catch(() => {});
  }

  ttsIsPlaying() {
    return this.scheduled.size > 0 || performance.now() < this.ttsQuietUntil;
  }
  applyOriginalGain() {
    if (!this.originalGain || !this.ctx) return;
    const target = this.currentOrigVol * (this.ducked ? DUCK_LEVEL : 1);
    this.originalGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.1);
  }
  setDuck(on) {
    clearTimeout(this.duckTimer);
    if (on) { this.ducked = true; this.applyOriginalGain(); }
    else {
      this.duckTimer = setTimeout(() => {
        this.ducked = false; this.applyOriginalGain();
      }, DUCK_RELEASE_MS);
    }
  }
  trimSilence(buf) {
    const d = buf.getChannelData(0);
    const sampleRate = buf.sampleRate;
    const minPauseSamples = 0.3 * sampleRate;
    const pad = Math.round(0.02 * sampleRate);
    let a = 0, b = d.length - 1;
    while (a < b && Math.abs(d[a]) < SILENCE_THR) a++;
    while (b > a && Math.abs(d[b]) < SILENCE_THR) b--;
    a = Math.max(0, a - pad); b = Math.min(d.length - 1, b + pad);
    const out = new Float32Array(b - a + 1);
    let outIdx = 0, silenceCount = 0;
    for (let i = a; i <= b; i++) {
      const isSilent = Math.abs(d[i]) < SILENCE_THR;
      if (isSilent) {
        silenceCount++;
        if (silenceCount > minPauseSamples) continue;
      } else {
        silenceCount = 0;
      }
      out[outIdx++] = d[i];
    }
    const result = this.ctx.createBuffer(1, outIdx, sampleRate);
    result.getChannelData(0).set(out.subarray(0, outIdx));
    return { buffer: result, offset: 0, duration: result.duration };
  }
  dropScheduled() {
    for (const s of this.scheduled) { try { s.stop(); } catch {} }
    this.scheduled.clear();
    this.nextPlayTime = 0;
  }
  async playMp3(b64, seq) {
    if (!this.ctx || !this.active) return;
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch {}
    }
    let audioBuffer;
    try {
      audioBuffer = await this.ctx.decodeAudioData(base64ToBytes(b64).buffer);
    } catch (err) {
      console.error(`[offscreen:${this.name}] decode seq=${seq}`, err);
      return;
    }
    if (!this.ctx || !this.active) return;

    const now = this.ctx.currentTime;
    let backlog = Math.max(0, this.nextPlayTime - now);
    if (backlog > MAX_BACKLOG) { this.dropScheduled(); backlog = 0; }

    const { buffer: trimmedBuffer, offset, duration } = this.trimSilence(audioBuffer);
    const src = this.ctx.createBufferSource();
    src.buffer = trimmedBuffer;
    const env = this.ctx.createGain();
    src.connect(env).connect(this.translationGain);
    const startAt = backlog > 0 ? this.nextPlayTime + PAUSE : now + LEAD;
    env.gain.setValueAtTime(0, startAt);
    env.gain.linearRampToValueAtTime(1, startAt + FADE);
    env.gain.setValueAtTime(1, Math.max(startAt + FADE, startAt + duration - FADE));
    env.gain.linearRampToValueAtTime(0, startAt + duration);
    this.scheduled.add(src);
    this.setDuck(true);
    src.onended = () => {
      this.scheduled.delete(src);
      this.ttsQuietUntil = performance.now() + TTS_TAIL_MS;
      if (this.scheduled.size === 0) this.setDuck(false);
    };
    src.start(startAt, offset, duration);
    this.nextPlayTime = startAt + duration;
    if (this.name === 'in') {
      const gateUntil = performance.now() + (startAt - now) * 1000 + duration * 1000 + ACOUSTIC_TAIL_MS;
      acousticPolicy.extendGate('out', gateUntil);
    }
  }
}

const channels = { in: new Channel('in'), out: new Channel('out') };

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'stop-all') {
        acousticPolicy.clear();
        await Promise.all([channels.in.stopCapture(), channels.out.stopCapture()]);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'set-echo-protection') {
        acousticPolicy.setMode(msg.enabled === false ? 'off' : 'auto');
        sendResponse({ ok: true });
        return;
      }
      const chName = msg.channel === 'out' ? 'out' : 'in';
      const ch = channels[chName];
      await ch.handleMessage(msg);
      sendResponse({ ok: true });
    } catch (err) {
      console.error('[offscreen]', err);
      sendResponse({ ok: false, error: String(err?.message ?? err) });
    }
  })();

  return true;
});
