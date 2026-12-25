// Окно SyncLingua: захват звука экрана + конспект (журнал фраз и перевода).
//
// Захват (режим по умолчанию):
//   экран ─ getDisplayMedia ─► AudioWorklet (PCM16, 16 кГц) ─► BroadcastChannel ─► offscreen ─► сервер
//   Окно должно оставаться открытым, пока идёт перевод (его можно свернуть): stream,
//   полученный на странице, нельзя передать в offscreen-документ.
//
// Конспект: фразы приходят из offscreen через background, который хранит журнал в
// chrome.storage.local. Режим ?mode=log открывает только конспект, без захвата.

const MODE = new URLSearchParams(location.search).get('mode') === 'log' ? 'log' : 'capture';
const tabId = Number(new URLSearchParams(location.search).get('tabId')) || null;

const PCM_CHANNEL = 'synclingua-pcm:in';   // тот же, что в offscreen.js
const TARGET_RATE = 16000;
const CHUNK_MS = 160;
const START_TIMEOUT_MS = 45000;
const ERROR_CLOSE_SEC = 12;
const PREFS_KEY = 'logPrefs';

const $ = (id) => document.getElementById(id);

// Тема ставится сразу (до чтения chrome.storage), чтобы окно не мигало светлым/тёмным.
try {
  document.documentElement.dataset.theme = localStorage.getItem('sl-theme') === 'light' ? 'light' : 'dark';
} catch { /* тёмная по умолчанию */ }
const root = $('root'), titleEl = $('title'), detailEl = $('detail'), tipEl = $('tip');
const goBtn = $('go'), stopBtn = $('stop'), closeBtn = $('close'), timerEl = $('timer');

// ============================================================ захват
let phase = 'idle';        // idle | busy | running | closing
let stream = null, ctx = null, worklet = null, channel = null;
let countdownId = null;

function setUi(kind, title, detail = '') {
  root.dataset.kind = kind;
  titleEl.textContent = title;
  detailEl.textContent = detail;
  detailEl.hidden = !detail;
  goBtn.hidden = !(kind === 'idle' || kind === 'error');
  stopBtn.hidden = kind !== 'ok';
  closeBtn.hidden = kind === 'ok' || kind === 'busy';
  tipEl.hidden = !(kind === 'idle' || kind === 'error');
  goBtn.textContent = kind === 'error' ? 'Выбрать снова' : 'Выбрать экран';
}

function stopCountdown() {
  clearInterval(countdownId);
  countdownId = null;
  timerEl.textContent = '';
}

function closeSelf() {
  phase = 'closing';
  stopCountdown();
  try {
    chrome.windows.getCurrent((w) => {
      if (w?.id != null) chrome.windows.remove(w.id).catch(() => window.close());
      else window.close();
    });
  } catch { window.close(); }
  setTimeout(() => window.close(), 300);
}

function showError(message) {
  setUi('error', 'Не удалось запустить', message);
  let left = ERROR_CLOSE_SEC;
  timerEl.textContent = `Закроется через ${left} с`;
  countdownId = setInterval(() => {
    if (--left <= 0) return closeSelf();
    timerEl.textContent = `Закроется через ${left} с`;
  }, 1000);
}

// Современный API: выбор экрана и «Также предоставить доступ к аудиоданным системы» делает сам Chrome.
// Вызывать нужно из обработчика клика. Видео обязательно, но никуда не подключается.
async function openStream() {
  const s = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: true,
    systemAudio: 'include',
  });
  for (const v of s.getVideoTracks()) v.applyConstraints({ frameRate: { max: 2 } }).catch(() => {});
  return s;
}

function describeError(err) {
  switch (err?.name) {
    case 'NotAllowedError': return 'Доступ не выдан или выбор отменён. Нажмите «Выбрать снова».';
    case 'NotReadableError': return 'Windows или Chrome не смогли начать захват экрана. Нажмите «Выбрать снова».';
    case 'AbortError': return 'Chrome прервал запуск захвата экрана. Нажмите «Выбрать снова».';
    default: return `${err?.name ?? 'Error'}: ${err?.message ?? err}`;
  }
}

async function startPipeline() {
  ctx = new AudioContext();
  await ctx.resume();
  if (ctx.state !== 'running') throw new Error('Не удалось запустить обработку звука (AudioContext).');
  await ctx.audioWorklet.addModule('audio-processor.js');

  // Только аудиодорожки: видео остаётся неподключённым.
  const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
  channel = new BroadcastChannel(PCM_CHANNEL);
  worklet = new AudioWorkletNode(ctx, 'pcm16-processor', {
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { targetRate: TARGET_RATE, chunkMs: CHUNK_MS },
  });
  worklet.port.onmessage = (e) => { try { channel?.postMessage(e.data); } catch { /* канал закрыт */ } };
  source.connect(worklet);
  worklet.connect(ctx.destination); // тихий выход, чтобы нода не «выключилась»
}

function teardown() {
  if (worklet) { worklet.port.onmessage = null; try { worklet.disconnect(); } catch {} worklet = null; }
  if (channel) { try { channel.close(); } catch {} channel = null; }
  if (stream) {
    stream.getTracks().forEach((t) => { t.onended = null; try { t.stop(); } catch {} });
    stream = null;
  }
  if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  ctx = null;
}

function watchSource() {
  stream.getTracks().forEach((t) => {
    t.onended = () => {
      if (phase !== 'running') return;
      // Пользователь нажал «Прекратить доступ» в Chrome
      phase = 'closing';
      chrome.runtime.sendMessage({ target: 'background', type: 'capture-ended' }).catch(() => {});
      teardown();
      closeSelf();
    };
  });
}

function withTimeout(promise, ms, message) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function run() {
  if (phase === 'busy' || phase === 'running' || phase === 'closing') return;
  phase = 'busy';
  stopCountdown();
  teardown();

  try {
    setUi('busy', 'Выбор источника…', 'Выберите «Весь экран» и включите «Также предоставить доступ к аудиоданным системы».');
    try {
      stream = await openStream();
    } catch (err) {
      console.error('[screen-capture] getDisplayMedia:', err);
      throw new Error(describeError(err));
    }
    setUi('busy', 'Запуск перевода…', 'Подключаю захват звука.');
    if (!stream.getAudioTracks().length) {
      throw new Error('В захвате нет звука. В окне выбора выберите «Весь экран» и включите «Также предоставить доступ к аудиоданным системы».');
    }

    await startPipeline();

    let res;
    try {
      res = await withTimeout(
        chrome.runtime.sendMessage({
          target: 'background',
          type: 'start-screen-capture',
          tabId,
          channel: 'in',
        }),
        START_TIMEOUT_MS,
        'Перевод не запустился за 45 секунд.'
      );
    } catch (err) {
      chrome.runtime.sendMessage({ target: 'background', type: 'stop' }).catch(() => {});
      throw err;
    }
    if (!res?.ok) throw new Error(res?.error || 'Фоновая страница не ответила.');

    phase = 'running';
    watchSource();
    if (stream.getAudioTracks().every((t) => t.readyState === 'ended')) {
      // источник пропал, пока шёл запуск
      chrome.runtime.sendMessage({ target: 'background', type: 'capture-ended' }).catch(() => {});
      teardown();
      return closeSelf();
    }
    setUi('ok', 'Идёт перевод звука экрана', 'Не закрывайте это окно: оно держит захват. Его можно свернуть.');
  } catch (err) {
    console.error('[screen-capture]', err);
    teardown();
    phase = 'idle';
    const text = String(err?.message ?? err);
    chrome.runtime.sendMessage({ target: 'background', type: 'screen-error', detail: text }).catch(() => {});
    showError(text);
  }
}

goBtn.addEventListener('click', run);
closeBtn.addEventListener('click', closeSelf);
stopBtn.addEventListener('click', async () => {
  phase = 'closing';
  await chrome.runtime.sendMessage({ target: 'background', type: 'stop' }).catch(() => {});
  teardown();
  closeSelf();
});
document.querySelector('.top').addEventListener('pointerdown', stopCountdown);

// Окно закрыто руками: останавливаем перевод
window.addEventListener('pagehide', () => {
  if (phase === 'running') {
    chrome.runtime.sendMessage({ target: 'background', type: 'capture-ended' }).catch(() => {});
  }
  teardown();
});

// ============================================================ конспект
const listEl = $('list'), qEl = $('q'), countEl = $('count'), noteEl = $('note'), jumpBtn = $('jump'), toastEl = $('toast');
const tOrig = $('tOrig'), tTrans = $('tTrans'), tTime = $('tTime'), fStar = $('fStar'), themeBtn = $('theme');

let entries = [];
const ids = new Set();
const TRANS_COLORS = ['auto', 'yellow', 'green', 'blue', 'pink'];
let prefs = { showOrig: true, showTrans: true, showTime: true, fontSize: 15, onlyStarred: false, theme: 'dark', transColor: 'auto' };
let stick = true;           // прокручено до конца: новые фразы листают список сами
let lastSession = null;     // для разделителей между сессиями при добавлении
let clearArmed = null;

const fmtTime = (t) => new Date(t).toLocaleTimeString('ru-RU', { hour12: false });
const fmtDateTime = (t) => new Date(t).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const pad = (n) => String(n).padStart(2, '0');

function showToast(text) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(showToast.t);
  showToast.t = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

function savePrefs() {
  chrome.storage.local.set({ [PREFS_KEY]: prefs }).catch(() => {});
}

function hasOriginal() { return entries.some((e) => e.original); }

function applyPrefs() {
  listEl.dataset.orig = prefs.showOrig ? '1' : '0';
  listEl.dataset.trans = prefs.showTrans ? '1' : '0';
  listEl.dataset.time = prefs.showTime ? '1' : '0';
  listEl.style.setProperty('--fs', `${prefs.fontSize}px`);
  tOrig.setAttribute('aria-pressed', String(prefs.showOrig));
  tTrans.setAttribute('aria-pressed', String(prefs.showTrans));
  tTime.setAttribute('aria-pressed', String(prefs.showTime));
  fStar.setAttribute('aria-pressed', String(prefs.onlyStarred));

  document.documentElement.dataset.theme = prefs.theme;
  try { localStorage.setItem('sl-theme', prefs.theme); } catch { /* ignore */ }
  const toLight = prefs.theme === 'dark';
  themeBtn.textContent = toLight ? '☀️' : '🌙';
  themeBtn.title = toLight ? 'Светлая тема' : 'Тёмная тема';

  listEl.dataset.tcolor = prefs.transColor;
  document.querySelectorAll('.sw').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.c === prefs.transColor)));
}

function visibleEntries() {
  const q = qEl.value.trim().toLowerCase();
  return entries.filter((e) => {
    if (prefs.onlyStarred && !e.starred) return false;
    if (!q) return true;
    return e.text.toLowerCase().includes(q) || (e.original || '').toLowerCase().includes(q);
  });
}

function makeEntryEl(e) {
  const el = document.createElement('article');
  el.className = 'entry' + (e.starred ? ' starred' : '');
  el.dataset.id = e.id;

  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = fmtTime(e.t);

  const body = document.createElement('div');
  if (e.original) {
    const o = document.createElement('div');
    o.className = 'orig';
    o.textContent = e.original;
    body.append(o);
  }
  const tr = document.createElement('div');
  tr.className = 'trans';
  tr.textContent = e.text;
  body.append(tr);

  const acts = document.createElement('div');
  acts.className = 'acts';
  const star = document.createElement('button');
  star.type = 'button';
  star.className = 'star';
  star.textContent = '★';
  star.title = 'Отметить фразу';
  star.setAttribute('aria-label', 'Отметить фразу');
  star.setAttribute('aria-pressed', String(!!e.starred));
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'copy';
  copy.textContent = '⧉';
  copy.title = 'Копировать фразу';
  copy.setAttribute('aria-label', 'Копировать фразу');
  acts.append(star, copy);

  el.append(time, body, acts);
  return el;
}

function makeDivider(session) {
  const d = document.createElement('div');
  d.className = 'divider';
  d.textContent = `Сессия ${fmtDateTime(session)}`;
  return d;
}

function updateFooter() {
  const vis = visibleEntries().length;
  const starred = entries.filter((e) => e.starred).length;
  countEl.textContent = `Фраз: ${vis === entries.length ? entries.length : `${vis} из ${entries.length}`} · отмечено: ${starred}`;
  const noOrig = entries.length > 0 && !hasOriginal();
  noteEl.textContent = noOrig ? 'Сервер не присылает текст оригинала: показан только перевод.' : '';
  tOrig.disabled = noOrig;
  tOrig.title = noOrig ? 'Сервер не присылает текст оригинала' : 'Показывать оригинал';
}

function render() {
  const list = visibleEntries();
  const frag = document.createDocumentFragment();
  let prevSession = null;
  for (const e of list) {
    if (e.session !== prevSession) { frag.append(makeDivider(e.session)); prevSession = e.session; }
    frag.append(makeEntryEl(e));
  }
  lastSession = prevSession;
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = entries.length
      ? 'Ничего не найдено.'
      : 'Здесь появятся услышанные фразы и их перевод.';
    frag.append(empty);
  }
  listEl.replaceChildren(frag);
  updateFooter();
  if (stick) listEl.scrollTop = listEl.scrollHeight;
}

function passesFilter(e) {
  if (prefs.onlyStarred && !e.starred) return false;
  const q = qEl.value.trim().toLowerCase();
  return !q || e.text.toLowerCase().includes(q) || (e.original || '').toLowerCase().includes(q);
}

function addEntry(e) {
  if (ids.has(e.id)) return;
  ids.add(e.id);
  entries.push(e);
  if (!passesFilter(e)) return updateFooter();

  listEl.querySelector('.empty')?.remove();
  if (e.session !== lastSession) { listEl.append(makeDivider(e.session)); lastSession = e.session; }
  listEl.append(makeEntryEl(e));
  const wasNoOrig = tOrig.disabled;
  updateFooter();
  if (wasNoOrig && !tOrig.disabled) updateFooter();
  if (stick) listEl.scrollTop = listEl.scrollHeight;
  else jumpBtn.hidden = false;
}

function setStar(id, starred, fromRemote = false) {
  const e = entries.find((x) => x.id === id);
  if (!e || e.starred === starred) return;
  e.starred = starred;
  if (prefs.onlyStarred) return render();
  const el = listEl.querySelector(`.entry[data-id="${CSS.escape(id)}"]`);
  if (el) {
    el.classList.toggle('starred', starred);
    el.querySelector('.star')?.setAttribute('aria-pressed', String(starred));
  }
  updateFooter();
  if (!fromRemote) chrome.runtime.sendMessage({ target: 'background', type: 'transcript-star', id, starred }).catch(() => {});
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    showToast('Не удалось скопировать');
  }
}

// ---- форматы экспорта (экспортируется то, что сейчас в списке) ----
function plainLine(e) { return e.original ? `${e.original}\n${e.text}` : e.text; }

function buildTxt(list) {
  const out = [];
  let prev = null;
  for (const e of list) {
    if (e.session !== prev) {
      if (out.length) out.push('');
      out.push(`=== Сессия ${fmtDateTime(e.session)} ===`);
      prev = e.session;
    }
    const star = e.starred ? '★ ' : '';
    if (e.original) {
      out.push(`[${fmtTime(e.t)}] ${star}${e.original}`);
      out.push(`           ${e.text}`);
    } else {
      out.push(`[${fmtTime(e.t)}] ${star}${e.text}`);
    }
  }
  return out.join('\n') + '\n';
}

function buildMd(list) {
  const out = [`# Конспект SyncLingua`, '', `Экспорт: ${fmtDateTime(Date.now())}`];
  let prev = null;
  for (const e of list) {
    if (e.session !== prev) {
      out.push('', `## Сессия ${fmtDateTime(e.session)}`, '');
      prev = e.session;
    }
    const star = e.starred ? '⭐ ' : '';
    if (e.original) out.push(`- **${fmtTime(e.t)}** ${star}${e.original}  `, `  ${e.text}`);
    else out.push(`- **${fmtTime(e.t)}** ${star}${e.text}`);
  }
  return out.join('\n') + '\n';
}

// Anki: «Обычный» тип заметки, поля через табуляцию: лицо (оригинал) → оборот (перевод).
function buildAnki(list) {
  const clean = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  return list.map((e) => (e.original ? `${clean(e.original)}\t${clean(e.text)}` : clean(e.text))).join('\n') + '\n';
}

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

function download(name, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportList(kind) {
  const list = visibleEntries();
  if (!list.length) return showToast('Нечего сохранять');
  if (kind === 'txt') download(`SyncLingua_${stamp()}.txt`, buildTxt(list), 'text/plain');
  else if (kind === 'md') download(`SyncLingua_${stamp()}.md`, buildMd(list), 'text/markdown');
}

// ---- обработчики ----
listEl.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  const el = btn.closest('.entry');
  const e = entries.find((x) => x.id === el?.dataset.id);
  if (!e) return;
  if (btn.classList.contains('star')) setStar(e.id, !e.starred);
  else if (btn.classList.contains('copy')) copyText(plainLine(e), 'Фраза скопирована');
});

listEl.addEventListener('scroll', () => {
  stick = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 40;
  if (stick) jumpBtn.hidden = true;
});
jumpBtn.addEventListener('click', () => {
  stick = true;
  jumpBtn.hidden = true;
  listEl.scrollTop = listEl.scrollHeight;
});

qEl.addEventListener('input', render);
fStar.addEventListener('click', () => { prefs.onlyStarred = !prefs.onlyStarred; applyPrefs(); savePrefs(); render(); });

tOrig.addEventListener('click', () => {
  if (prefs.showOrig && !prefs.showTrans) return; // хотя бы одно должно остаться
  prefs.showOrig = !prefs.showOrig; applyPrefs(); savePrefs();
});
tTrans.addEventListener('click', () => {
  if (prefs.showTrans && !prefs.showOrig) return;
  prefs.showTrans = !prefs.showTrans; applyPrefs(); savePrefs();
});
tTime.addEventListener('click', () => { prefs.showTime = !prefs.showTime; applyPrefs(); savePrefs(); });
$('fsMinus').addEventListener('click', () => { prefs.fontSize = Math.max(11, prefs.fontSize - 1); applyPrefs(); savePrefs(); });
$('fsPlus').addEventListener('click', () => { prefs.fontSize = Math.min(28, prefs.fontSize + 1); applyPrefs(); savePrefs(); });

themeBtn.addEventListener('click', () => {
  prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark';
  applyPrefs(); savePrefs();
});
document.querySelector('.swatches').addEventListener('click', (ev) => {
  const b = ev.target.closest('.sw');
  if (!b || !TRANS_COLORS.includes(b.dataset.c)) return;
  prefs.transColor = b.dataset.c;
  applyPrefs(); savePrefs();
});

$('expTxt').addEventListener('click', () => exportList('txt'));
$('expMd').addEventListener('click', () => exportList('md'));
$('expAnki').addEventListener('click', () => {
  const starred = entries.filter((e) => e.starred);
  if (!starred.length) return showToast('Сначала отметьте фразы звёздочкой ★');
  download(`SyncLingua_Anki_${stamp()}.tsv`, buildAnki(starred), 'text/tab-separated-values');
  showToast(`Карточек: ${starred.length}`);
});
$('copyAll').addEventListener('click', () => {
  const list = visibleEntries();
  if (!list.length) return showToast('Нечего копировать');
  copyText(buildTxt(list), 'Скопировано');
});

const clearBtn = $('clear');
clearBtn.addEventListener('click', async () => {
  if (!clearArmed) {
    // Подтверждение без confirm(): второй клик в течение 3 секунд
    clearBtn.textContent = 'Точно очистить?';
    clearArmed = setTimeout(() => { clearArmed = null; clearBtn.textContent = 'Очистить'; }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  clearBtn.textContent = 'Очистить';
  await chrome.runtime.sendMessage({ target: 'background', type: 'transcript-clear' }).catch(() => {});
});

// Живые обновления
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target === 'screen-capture') {
    // Остановка из попапа / панели на странице / ошибки сервера.
    // Пока идёт запуск, 'stop' игнорируем: его шлёт startTranslation, сбрасывая прошлую сессию.
    if (msg.type === 'stop' && phase === 'running') {
      phase = 'closing';
      teardown();
      closeSelf();
    }
    return false;
  }
  if (msg?.target !== 'transcript-view') return false;
  console.log('[log] msg', msg.type, msg.entry?.text ?? '');
  if (msg.type === 'add' && msg.entry) addEntry(msg.entry);
  else if (msg.type === 'star') setStar(msg.id, msg.starred, true);
  else if (msg.type === 'clear') { entries = []; ids.clear(); lastSession = null; jumpBtn.hidden = true; render(); }
  return false;
});

async function initLog() {
  try {
    const stored = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
    if (stored && typeof stored === 'object') prefs = { ...prefs, ...stored };
    if (prefs.theme !== 'light') prefs.theme = 'dark';
    if (!TRANS_COLORS.includes(prefs.transColor)) prefs.transColor = 'auto';
    prefs.fontSize = Math.min(28, Math.max(11, Number(prefs.fontSize) || 15));
  } catch { /* настройки по умолчанию */ }
  applyPrefs();

  try {
    const res = await chrome.runtime.sendMessage({ target: 'background', type: 'transcript-get' });
    const incoming = Array.isArray(res?.entries) ? res.entries : [];
    // записи, пришедшие по живому каналу до ответа, не теряем
    const live = entries.filter((e) => !incoming.some((x) => x.id === e.id));
    entries = [...incoming, ...live];
    ids.clear();
    entries.forEach((e) => ids.add(e.id));
  } catch { /* журнал пуст */ }
  render();
}

// ============================================================ старт
if (MODE === 'log') {
  document.title = 'SyncLingua: конспект';
  setUi('idle', 'Конспект', 'Здесь собираются услышанные фразы и их перевод. Новые появляются, пока идёт перевод.');
  goBtn.hidden = true;
  tipEl.hidden = true;
} else {
  setUi('idle', 'Звук экрана', 'Нажмите «Выбрать экран». Клик нужен Chrome, чтобы разрешить обработку звука.');
}
initLog();
