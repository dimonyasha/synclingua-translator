// Одноразовая страница: запрашивает разрешение на микрофон для расширения.
// После выдачи разрешения offscreen-документ сможет вызвать getUserMedia без диалога.
const msgEl = document.getElementById('msg');
const tabId = Number(new URLSearchParams(location.search).get('tabId')) || null;

(async () => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop()); // нужен только факт разрешения
  } catch (err) {
    msgEl.classList.add('err');
    msgEl.textContent = err?.name === 'NotAllowedError'
      ? 'Доступ к микрофону не выдан. Разрешите его (значок замка слева от адреса или chrome://settings/content/microphone) и обновите страницу.'
      : `Не удалось открыть микрофон: ${err?.name ?? 'Error'} ${err?.message ?? ''}`;
    return;
  }

  msgEl.textContent = 'Доступ выдан. Запускаю перевод…';
  const res = await chrome.runtime.sendMessage({
    target: 'background', type: 'start', tabId, streamId: null, captureSource: 'mic'
  }).catch((e) => ({ ok: false, error: String(e) }));

  if (res?.ok) {
    window.close();
  } else {
    msgEl.classList.add('err');
    msgEl.textContent = 'Доступ выдан, но запуск не удался: ' + (res?.error ?? 'неизвестная ошибка');
  }
})();
