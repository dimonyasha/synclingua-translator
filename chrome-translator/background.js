const OFFSCREEN_PATH = 'offscreen.html';
const IDLE = { active: false, status: 'idle', detail: '', tabId: null, captureSource: 'tab', generation: 0 };

const OLD_KEYS = [
  'xttsVoice', 'voice', 'chunkSeconds', 'transMode', 'cloudUrl', 'cloudKey', 'cloudModel',
  'cloudVerifySsl', 'subtitleOnly', 'autoFallback', 'glossary', 'ttsEngine', 'edgeVoice',
  'transVol', 'origVol', 'captureSource', 'keepAlive'
];

// ---- состояние (два уровня) ----
async function getChannelsState() {
  const { channels_state } = await chrome.storage.session.get('channels_state');
  return channels_state || { in: { ...IDLE }, out: { ...IDLE } };
}
async function getState() {
  return (await getChannelsState()).in;
}
async function setChannelState(channel, patch) {
  const gs = await getChannelsState();
  const prev = gs[channel] || { ...IDLE };
  const next = { ...prev, ...patch };
  gs[channel] = next;
  await chrome.storage.session.set({ channels_state: gs });

  // Совместимость со старым popup
  const gsSnapshot = await getChannelsState();
  await chrome.storage.session.set({ channels_state: gsSnapshot, state: gsSnapshot.in });
  chrome.runtime.sendMessage({
    target: 'popup', type: 'state-changed',
    state: gsSnapshot.in,
    channels: gsSnapshot,
  }).catch(() => {});
  if (gsSnapshot.in.tabId) {
    chrome.tabs.sendMessage(gsSnapshot.in.tabId, {
      target: 'content', type: 'update-status', active: gsSnapshot.in.active
    }).catch(() => {});
  }
  return next;
}
async function setState(patch) { return setChannelState('in', patch); }

// ---- миграция storage v1.9.0 -> v2.0 ----
let _migratedPromise = null;
async function ensureMigrated() {
  if (!_migratedPromise) _migratedPromise = migrateStorage();
  return _migratedPromise;
}
async function migrateStorage() {
  const { schema_version } = await chrome.storage.local.get('schema_version');
  if ((schema_version || 0) >= 2) return;

  const old = await chrome.storage.local.get(OLD_KEYS);
  const shared = { dual_channel_enabled: true, echo_protection: true };
  const inSettings = { ...old };
  const outSettings = {
    ttsEngine: 'piper',
    voice: 'en_male_1',
    chunkSeconds: 4.0,
    subtitleOnly: false,
    glossary: '',
    transMode: 'local',
    autoFallback: false,
    transVol: 100,
    origVol: 100,
    keepAlive: true,
    captureSource: 'mic',
    outputSinkId: 'default',
  };
  await chrome.storage.local.set({
    schema_version: 2,
    shared_settings: shared,
    channel_in_settings: inSettings,
    channel_out_settings: outSettings,
  });
}
chrome.runtime.onInstalled.addListener(() => { ensureMigrated().catch(() => {}); });

async function isDualEnabled() {
  await ensureMigrated();
  const { shared_settings } = await chrome.storage.local.get('shared_settings');
  return !!shared_settings?.dual_channel_enabled;
}
async function getChannelSettings(channel) {
  await ensureMigrated();
  const key = channel === 'in' ? 'channel_in_settings' : 'channel_out_settings';
  const { [key]: s } = await chrome.storage.local.get(key);
  if (channel === 'in') {
    const old = await chrome.storage.local.get(OLD_KEYS);
    return { ...old, ...(s || {}) };
  }
  return { ...(s || {}) };
}
async function updateChannelSetting(channel, patch) {
  await ensureMigrated();
  const key = channel === 'in' ? 'channel_in_settings' : 'channel_out_settings';
  const { [key]: cur } = await chrome.storage.local.get(key);
  await chrome.storage.local.set({ [key]: { ...(cur || {}), ...patch } });
  if (channel === 'in') {
    const oldPatch = {};
    for (const k of Object.keys(patch)) {
      if (OLD_KEYS.includes(k)) oldPatch[k] = patch[k];
    }
    if (Object.keys(oldPatch).length) await chrome.storage.local.set(oldPatch);
  }
}

// ---- журнал ----
const LOG_KEY = 'transcriptLog';
const LOG_MAX = 5000;
let logQueue = Promise.resolve();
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
    channel: e.channel === 'out' ? 'out' : 'in',
  };
}

// ---- OffscreenManager ----
class OffscreenManager {
  constructor() { this._ensurePromise = null; this._active = new Set(); }
  async has() {
    const ctxs = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    return ctxs.length > 0;
  }
  async ensure(captureSource) {
    if (this._ensurePromise) return this._ensurePromise;
    this._ensurePromise = (async () => {
      if (await this.has()) return;
      const reasons = captureSource === 'screen'
        ? ['USER_MEDIA']
        : ['USER_MEDIA', 'AUDIO_PLAYBACK'];
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons,
        justification: 'Захват звука вкладки, системного звука и микрофона для перевода',
      });
    })().finally(() => { this._ensurePromise = null; });
    return this._ensurePromise;
  }
  async acquire(channel, captureSource) {
    await this.ensure(captureSource);
    this._active.add(channel);
  }
  async release(channel) {
    this._active.delete(channel);
    if (this._active.size === 0 && await this.has()) {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  }
}
const offscreenManager = new OffscreenManager();

// ---- MicrophoneManager (учёт потребителей; реальный поток — в offscreen) ----
class MicrophoneManager {
  constructor() { this._consumers = new Set(); }
  async acquire(channel) { this._consumers.add(channel); }
  async release(channel) { this._consumers.delete(channel); }
}
const micManager = new MicrophoneManager();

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
async function startTranslation({ channel = 'in', tabId, streamId, captureSource = 'tab' }) {
  await ensureMigrated();
  if (channel === 'out' && !(await isDualEnabled())) {
    return { ok: false, error: 'Двусторонний режим выключен' };
  }
  const gs = await getChannelsState();
  if (gs[channel]?.active) await stopTranslation(channel);

  chrome.action.setBadgeText({ text: '' });

  const gen = ((gs[channel]?.generation) || 0) + 1;
  await setChannelState(channel, {
    active: true, status: 'starting', detail: '', tabId: tabId ?? null,
    captureSource, generation: gen,
  });

  try {
    if (captureSource !== 'screen' && captureSource !== 'mic' && !streamId) {
      throw new Error('Не получен идентификатор источника звука (streamId).');
    }
    await offscreenManager.acquire(channel, captureSource);
    if (captureSource === 'mic') await micManager.acquire(channel);

    const s = await getChannelSettings(channel);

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
        auto_fallback: s.autoFallback ?? false,
      };
    } else {
      translation = { mode: 'local' };
    }

    const engine = s.ttsEngine ?? 'piper';
    let voice;
    if (engine === 'xtts') voice = s.xttsVoice ?? 'reference.wav';
    else if (channel === 'out') voice = s.voice ?? 'en_male_1';
    else voice = s.voice ?? 'male_1';

    const { shared_settings } = await chrome.storage.local.get('shared_settings');
    const echoProtection = shared_settings?.echo_protection !== false;

    const res = await sendToOffscreen({
      type: 'start-capture',
      channel,
      generation: gen,
      streamId,
      captureSource,
      voice,
      chunkSeconds: s.chunkSeconds ?? 4.0,
      translation,
      subtitleOnly: s.subtitleOnly ?? false,
      glossary: s.glossary ?? '',
      ttsEngine: engine,
      echoProtection,
      outputSinkId: channel === 'out' ? (s.outputSinkId || 'default') : undefined,
    });
    if (!res?.ok) throw new Error(res?.error || 'Offscreen-документ не запустил захват');

    const transVol = Number(s.transVol ?? 100) / 100;
    const origVol = Number(s.origVol ?? 100) / 100;
    await sendToOffscreen({ type: 'set-volume', channel, transVol, origVol }, 1).catch(() => {});

    return { ok: true };
  } catch (err) {
    await stopTranslation(channel);
    await setChannelState(channel, { status: 'error', detail: err.message });
    return { ok: false, error: err.message };
  }
}

async function stopTranslation(channel = 'in') {
  const gs = await getChannelsState();
  const st = gs[channel] || { ...IDLE };
  const gen = (st.generation || 0) + 1;

  if (st.captureSource === 'mic') await micManager.release(channel).catch(() => {});

  if (await offscreenManager.has()) {
    try { await sendToOffscreen({ type: 'stop-capture', channel }, 1); } catch {}
  }

  if (channel === 'in' && st.captureSource === 'screen') {
    chrome.runtime.sendMessage({ target: 'screen-capture', type: 'stop' }).catch(() => {});
  }

  await offscreenManager.release(channel);
  await setChannelState(channel, { ...IDLE, generation: gen });

  const gs2 = await getChannelsState();
  if (!gs2.in.active && !gs2.out.active) {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ---- сообщения ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'background') return false;

  (async () => {
    await ensureMigrated();
    const channel = msg.channel === 'out' ? 'out' : 'in';

    switch (msg.type) {
      case 'start': {
        if (channel === 'out' && !(await isDualEnabled())) {
          return { ok: false, error: 'Двусторонний режим выключен' };
        }
        let streamId = msg.streamId;
        const source = channel === 'out'
          ? 'mic'
          : (msg.captureSource === 'mic' ? 'tab' : (msg.captureSource ?? 'tab'));
        if (!streamId && source === 'tab') {
          streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: msg.tabId });
        }
        return startTranslation({ channel, tabId: msg.tabId, streamId, captureSource: source });
      }
      case 'stop':
        await stopTranslation(channel);
        return { ok: true };
      case 'stop-all':
        await stopTranslation('in');
        await stopTranslation('out');
        return { ok: true };
      case 'start-from-content':
        try {
          const tabId = _sender.tab.id;
          const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
          return await startTranslation({ channel: 'in', tabId, streamId, captureSource: 'tab' });
        } catch (err) {
          return { ok: false, error: err.message };
        }
      case 'start-screen-capture':
        try {
          return await startTranslation({
            channel,
            tabId: msg.tabId ?? null,
            streamId: null,
            captureSource: 'screen',
          });
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      case 'transcript-add': {
        const entry = cleanEntry(msg.entry);
        if (!entry) {
          console.warn('[bg] transcript-add: invalid entry', msg.entry);
          return { ok: false };
        }
        const gs = await getChannelsState();
        const stGen = gs[entry.channel]?.generation;
        if (stGen !== msg.generation) {
          console.warn('[bg] transcript-add skipped: gen mismatch', {
            channel: entry.channel,
            stateGen: stGen,
            msgGen: msg.generation,
            text: entry.text,
          });
          return { ok: true };
        }
        await logOp((es) => {
          es.push(entry);
          if (es.length > LOG_MAX) es.splice(0, es.length - LOG_MAX);
          return es;
        });
        console.log('[bg] transcript-add saved', entry.id, entry.text);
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
      case 'screen-error': {
        const gs = await getChannelsState();
        if (!gs[channel]?.active) {
          await setChannelState(channel, { ...IDLE, status: 'error', detail: msg.detail ?? '' });
          chrome.action.setBadgeText({ text: '!' });
          chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
        }
        return { ok: true };
      }
      case 'capture-ended': {
        const gs = await getChannelsState();
        if (gs[channel]?.active) await stopTranslation(channel);
        return { ok: true };
      }
      case 'fatal-error': {
        const gs = await getChannelsState();
        if (gs[channel]?.generation !== msg.generation) return { ok: true };
        await stopTranslation(channel);
        await setChannelState(channel, { status: 'error', detail: msg.detail });
        return { ok: true };
      }
      case 'request-srt': {
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'request-srt', channel }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'srt-data':
        if (channel === 'in') {
          chrome.runtime.sendMessage({ target: 'popup', type: 'srt-data', content: msg.content }).catch(() => {});
        }
        return { ok: true };
      case 'show-fallback-info': {
        const gs = await getChannelsState();
        if (gs[channel]?.generation !== msg.generation) return { ok: true };
        if (channel === 'in') {
          chrome.runtime.sendMessage({ target: 'popup', type: 'fallback-triggered', message: msg.message }).catch(() => {});
        }
        if (msg.message.includes('восстановлен')) {
          chrome.action.setBadgeText({ text: '' });
        } else {
          chrome.action.setBadgeText({ text: 'LOC' });
          chrome.action.setBadgeBackgroundColor({ color: '#ff9800' });
        }
        return { ok: true };
      }
      case 'status': {
        const gs = await getChannelsState();
        if (gs[channel]?.generation !== msg.generation) return { ok: true };
        if (gs[channel]?.active) {
          await setChannelState(channel, { status: msg.status, detail: msg.detail ?? '' });
        }
        return { ok: true };
      }
      case 'clear-badge':
        chrome.action.setBadgeText({ text: '' });
        return { ok: true };
      case 'set-echo-protection': {
        const { shared_settings } = await chrome.storage.local.get('shared_settings');
        await chrome.storage.local.set({
          shared_settings: { ...(shared_settings || {}), echo_protection: msg.enabled !== false }
        });
        if (await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-echo-protection', enabled: msg.enabled !== false }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-output-sink': {
        await updateChannelSetting(channel, { outputSinkId: msg.sinkId || 'default' });
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-output-sink', channel, sinkId: msg.sinkId || 'default' }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-volume': {
        const patch = {};
        if (msg.transVol !== undefined) patch.transVol = Math.round(msg.transVol * 100);
        if (msg.origVol !== undefined) patch.origVol = Math.round(msg.origVol * 100);
        if (Object.keys(patch).length) await updateChannelSetting(channel, patch);

        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          const forward = { type: 'set-volume', channel };
          if (msg.transVol !== undefined) forward.transVol = msg.transVol;
          if (msg.origVol !== undefined) forward.origVol = msg.origVol;
          try { await sendToOffscreen(forward, 1); } catch {}
        }
        if (channel === 'in' && gs.in.tabId && msg.transVol !== undefined) {
          chrome.tabs.sendMessage(gs.in.tabId, {
            target: 'content', type: 'update-volume', transVol: msg.transVol
          }).catch(() => {});
        }
        return { ok: true };
      }
      case 'set-voice': {
        const s = await getChannelSettings(channel);
        const patch = (s.ttsEngine === 'xtts') ? { xttsVoice: msg.voice } : { voice: msg.voice };
        await updateChannelSetting(channel, patch);
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-voice', channel, voice: msg.voice }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'update-sub-settings': {
        const gs = await getChannelsState();
        if (channel === 'in' && gs.in.active && gs.in.tabId) {
          chrome.tabs.sendMessage(gs.in.tabId, {
            target: 'content', type: 'update-sub-settings',
            show: msg.show, size: msg.size, opacity: msg.opacity, color: msg.color,
          }).catch(() => {});
        }
        return { ok: true };
      }
      case 'update-translation-mode': {
        const d = msg.data || {};
        const patch = d.mode === 'cloud'
          ? { transMode: 'cloud', cloudUrl: d.base_url, cloudKey: d.api_key, cloudModel: d.model, cloudVerifySsl: d.verify_ssl, autoFallback: d.auto_fallback }
          : { transMode: 'local' };
        await updateChannelSetting(channel, patch);
        chrome.action.setBadgeText({ text: '' });
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-translation', channel, ...d }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-chunk': {
        await updateChannelSetting(channel, { chunkSeconds: msg.value });
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-chunk', channel, value: msg.value }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-subtitle-only': {
        await updateChannelSetting(channel, { subtitleOnly: msg.value });
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-subtitle-only', channel, value: msg.value }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-glossary': {
        await updateChannelSetting(channel, { glossary: msg.value });
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-glossary', channel, glossary: msg.value }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-tts-engine': {
        const patch = { ttsEngine: msg.engine };
        if (msg.engine === 'xtts') patch.xttsVoice = msg.voice;
        else patch.voice = msg.voice;
        await updateChannelSetting(channel, patch);
        const gs = await getChannelsState();
        if (gs[channel]?.active && await offscreenManager.has()) {
          try { await sendToOffscreen({ type: 'set-tts-engine', channel, engine: msg.engine, voice: msg.voice }, 1); } catch {}
        }
        return { ok: true };
      }
      case 'set-keep-alive':
        await updateChannelSetting('in', { keepAlive: msg.value });
        return { ok: true };
      case 'show-subtitle': {
        const gs = await getChannelsState();
        if (gs[channel]?.generation !== msg.generation) return { ok: true };
        const targetTab = gs.in.tabId || gs.out.tabId;
        if (targetTab) {
          chrome.tabs.sendMessage(targetTab, {
            target: 'content', type: 'subtitle', text: msg.text, channel
          }).catch(() => {});
        }
        return { ok: true };
      }
      case 'get-state':
        return await getState();
      case 'get-channels-state':
        return await getChannelsState();
      default:
        return { ok: false, error: `unknown type ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));

  return true;
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const gs = await getChannelsState();
  const st = gs.in;
  if (st.active && st.captureSource === 'tab' && st.tabId !== activeInfo.tabId) {
    const s = await getChannelSettings('in');
    if (!(s.keepAlive ?? true)) {
      await stopTranslation('in');
    }
  }
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const gs = await getChannelsState();
  if (gs.in.active && gs.in.tabId === tabId) {
    await stopTranslation('in');
  }
});
