import asyncio
import logging
import re
import threading
import time
from pathlib import Path
import edge_tts
from .base import TTSAdapter
from .errors import TTSCancelledError, TTSLanguageUnsupportedError, TTSRateLimitError

log = logging.getLogger(__name__)

EDGE_VOICES = {
    # RU
    "ru-RU-DmitryNeural": "Дмитрий (RU, муж.)",
    "ru-RU-SvetlanaNeural": "Светлана (RU, жен.)",
    # EN
    "en-US-GuyNeural": "Guy (EN, male)",
    "en-US-AriaNeural": "Aria (EN, female)",
    "en-US-JennyNeural": "Jenny (EN, female)",
}


def _voice_lang(voice: str) -> str:
    return voice.split("-", 1)[0].lower()


class EdgeTTSAdapter(TTSAdapter):
    ENGINE_NAME = "edge"

    def __init__(self, voice: str = "ru-RU-DmitryNeural") -> None:
        self._voice_name = voice if voice in EDGE_VOICES else "ru-RU-DmitryNeural"
        self._failures = 0
        self._cooldown_until = 0.0
        self._state_lock = threading.Lock()
        log.info("Edge TTS инициализирован с голосом %s", self._voice_name)

    @property
    def current_voice(self) -> str:
        return self._voice_name

    def change_voice(self, voice: str) -> bool:
        if voice in EDGE_VOICES:
            self._voice_name = voice
            log.info("Edge TTS: голос изменен на %s", voice)
            return True
        log.warning("Edge TTS: голос %s не найден", voice)
        return False

    def voice_for_lang(self, lang: str | None) -> str | None:
        if not lang:
            return self._voice_name
        lang_l = lang.lower()
        if _voice_lang(self._voice_name) == lang_l:
            return self._voice_name
        for v in EDGE_VOICES:
            if _voice_lang(v) == lang_l:
                return v
        return None

    def list_voices(self, lang: str | None = None) -> list[dict]:
        if lang:
            return [
                {"label": label, "file": v}
                for v, label in EDGE_VOICES.items()
                if _voice_lang(v) == lang
            ]
        return [{"label": label, "file": v} for v, label in EDGE_VOICES.items()]

    def supports_language(self, lang: str | None) -> bool:
        if not lang:
            return True
        return any(_voice_lang(v) == lang for v in EDGE_VOICES)

    def is_available(self, lang: str | None = None) -> bool:
        with self._state_lock:
            if time.monotonic() < self._cooldown_until:
                return False
        if lang and not self.supports_language(lang):
            return False
        return True

    def register_success(self) -> None:
        with self._state_lock:
            self._failures = 0

    def register_failure(self) -> bool:
        """Возвращает True, если только что включился глобальный cooldown."""
        with self._state_lock:
            self._failures += 1
            if self._failures >= 3:
                self._cooldown_until = time.monotonic() + 30.0
                log.warning("Edge TTS: 3 ошибки подряд, cooldown 30 сек.")
                return True
            return False

    async def synthesize(
        self,
        text: str,
        output_path: Path,
        scale: float = 1.0,
        language: str | None = None,
        voice: str | None = None,
        cancel_event=None,
    ) -> Path:
        if cancel_event and cancel_event.is_set():
            raise TTSCancelledError("Синтез отменён")

        if language and not self.supports_language(language):
            raise TTSLanguageUnsupportedError(f"Edge TTS не поддерживает язык {language}")

        if not self.is_available(language):
            if language and not self.supports_language(language):
                raise TTSLanguageUnsupportedError(f"Edge TTS не поддерживает язык {language}")
            raise TTSRateLimitError("Edge TTS на cooldown")

        chosen_voice = None
        if voice and voice in EDGE_VOICES and (not language or _voice_lang(voice) == language):
            chosen_voice = voice
        elif language:
            chosen_voice = next((v for v in EDGE_VOICES if _voice_lang(v) == language), None)
            if not chosen_voice:
                raise TTSLanguageUnsupportedError(f"Нет голоса Edge TTS для языка {language}")
        else:
            chosen_voice = self._voice_name

        clean_text = re.sub(r"[^\w\s.,!?-]", "", text).strip()
        if not clean_text:
            return output_path

        rate_pct = 0
        if scale and scale > 0 and abs(scale - 1.0) > 0.01:
            rate_pct = int(round((1.0 / scale - 1.0) * 100))
            rate_pct = max(-50, min(50, rate_pct))
        rate = f"{rate_pct:+d}%" if rate_pct else "+0%"

        log.info("Edge TTS синтез: '%s' (voice=%s, rate=%s)", clean_text, chosen_voice, rate)

        try:
            communicate = edge_tts.Communicate(clean_text, chosen_voice, rate=rate)
            await asyncio.wait_for(communicate.save(str(output_path)), timeout=10.0)

            if cancel_event and cancel_event.is_set():
                raise TTSCancelledError("Синтез отменён")

            if not output_path.exists() or output_path.stat().st_size < 100:
                log.error("Edge TTS сгенерировал пустой файл")
                raise RuntimeError("Edge TTS generated empty file")

            return output_path
        except asyncio.TimeoutError:
            log.warning("Edge TTS: Таймаут")
            raise RuntimeError("Edge TTS timeout")
        except TTSCancelledError:
            raise
        except Exception as e:
            log.error("Ошибка Edge TTS: %s", e)
            raise RuntimeError(f"Edge TTS error: {e}") from e