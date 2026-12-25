import asyncio
import logging
import urllib.request
import wave
import sys
import os
import threading
import io
from pathlib import Path
from paths import get_base_path
from piper.voice import PiperVoice
from .base import TTSAdapter
from .errors import TTSCancelledError, TTSLanguageUnsupportedError

log = logging.getLogger(__name__)

MODELS = {
    # RU
    "male_1": "https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx",
    "female_1": "https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx",
    "male_2": "https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx",
    "male_3": "https://huggingface.co/rhasspy/piper-voices/resolve/main/ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx",
    # EN
    "en_male_1": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
    "en_female_1": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium/en_US-amy-medium.onnx",
    "en_male_2": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx",
}

VOICE_LABELS = {
    "male_1": "Дмитрий (RU, муж.)",
    "female_1": "Ирина (RU, жен.)",
    "male_2": "Руслан (RU, муж.)",
    "male_3": "Денис (RU, муж.)",
    "en_male_1": "Lessac (EN, male)",
    "en_female_1": "Amy (EN, female)",
    "en_male_2": "Ryan (EN, male)",
}


def _voice_lang(voice_type: str) -> str:
    return "en" if voice_type.startswith("en_") else "ru"


class PiperTTSAdapter(TTSAdapter):
    ENGINE_NAME = "piper"

    def __init__(self, voice_type: str = "male_1", lang: str | None = None) -> None:
        self._lock = threading.Lock()
        self._voices: dict[str, PiperVoice] = {}
        self._lang = lang or _voice_lang(voice_type)

        if _voice_lang(voice_type) != self._lang:
            fallback = next((k for k in MODELS if _voice_lang(k) == self._lang), voice_type)
            log.warning("Piper: голос %s не для языка %s, беру %s", voice_type, self._lang, fallback)
            voice_type = fallback

        self._voice_name = voice_type

        if getattr(sys, "frozen", False):
            safe_dir = os.path.join(os.environ.get("PROGRAMDATA", "C:\\ProgramData"), "SyncLingua", "piper_models")
            os.makedirs(safe_dir, exist_ok=True)
            self._model_dir = Path(safe_dir)
        else:
            self._model_dir = get_base_path() / "piper_models"
            self._model_dir.mkdir(exist_ok=True)

        self._voice = self._get_or_load_voice(self._voice_name)

    def _onnx_path(self, voice_type: str) -> Path:
        return self._model_dir / f"{voice_type}.onnx"

    def _ensure_model(self, voice_type: str) -> Path:
        url = MODELS.get(voice_type, MODELS["male_1"])
        onnx_path = self._onnx_path(voice_type)
        json_path = self._model_dir / f"{voice_type}.onnx.json"

        if not onnx_path.exists() or onnx_path.stat().st_size < 1000:
            log.info("Скачивание локальной модели голоса %s (около 60 МБ)...", voice_type)
            urllib.request.urlretrieve(url, onnx_path)
            urllib.request.urlretrieve(url + ".json", json_path)
            log.info("Модель %s успешно скачана.", voice_type)
        return onnx_path

    def _get_or_load_voice(self, voice_type: str) -> PiperVoice:
        with self._lock:
            voice = self._voices.get(voice_type)
            if voice is not None:
                return voice
            onnx_path = self._ensure_model(voice_type)
            log.info("Загрузка Piper TTS в память: %s", voice_type)
            voice = PiperVoice.load(str(onnx_path))
            self._voices[voice_type] = voice
            return voice

    def change_voice(self, voice_type: str) -> bool:
        if voice_type not in MODELS:
            log.warning("Piper: голос %s не найден", voice_type)
            return False
        if _voice_lang(voice_type) != self._lang:
            log.warning("Piper(%s): голос %s относится к языку %s", self._lang, voice_type, _voice_lang(voice_type))
            return False
        try:
            voice = self._get_or_load_voice(voice_type)
            with self._lock:
                self._voice = voice
                self._voice_name = voice_type
            log.info("Голос %s успешно загружен", voice_type)
            return True
        except Exception as e:
            log.error("Ошибка смены голоса %s: %s", voice_type, e)
            return False

    @property
    def current_voice(self) -> str:
        return self._voice_name

    def list_voices(self, lang: str | None = None) -> list[dict]:
        target = lang or self._lang
        return [
            {"file": k, "label": VOICE_LABELS.get(k, k)}
            for k in MODELS
            if _voice_lang(k) == target
        ]

    async def synthesize(
        self,
        text: str,
        output_path: Path,
        length_scale: float = 1.0,
        language: str | None = None,
        voice: str | None = None,
        cancel_event=None,
    ) -> Path:
        if language and language != self._lang:
            raise TTSLanguageUnsupportedError(
                f"Piper({self._lang}) не поддерживает язык {language}"
            )

        clean_text = text.strip(" .,!?-—\n\t")
        if not clean_text:
            return output_path

        if cancel_event and cancel_event.is_set():
            raise TTSCancelledError("Синтез отменён")

        target_voice = self._voice_name
        if voice and voice in MODELS and _voice_lang(voice) == self._lang:
            target_voice = voice
        elif voice:
            log.warning("Piper(%s): игнорирую несовместимый голос %s", self._lang, voice)

        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(
            None,
            self._sync_synthesize,
            clean_text,
            output_path,
            length_scale,
            target_voice,
            cancel_event,
        )

    def _sync_synthesize(
        self,
        clean_text: str,
        output_path: Path,
        length_scale: float,
        voice_type: str,
        cancel_event,
    ) -> Path:
        if cancel_event and cancel_event.is_set():
            raise TTSCancelledError("Синтез отменён")

        voice = self._get_or_load_voice(voice_type)

        with self._lock:
            try:
                from piper.voice import SynthesisConfig
                syn_config = SynthesisConfig(length_scale=length_scale)
                chunks = list(voice.synthesize(clean_text, syn_config=syn_config))
                if not chunks:
                    return output_path
                sample_rate = chunks[0].sample_rate
                sample_width = chunks[0].sample_width
                channels = chunks[0].sample_channels

                wav_buffer = io.BytesIO()
                with wave.open(wav_buffer, "wb") as wav_file:
                    wav_file.setnchannels(channels)
                    wav_file.setsampwidth(sample_width)
                    wav_file.setframerate(sample_rate)
                    for chunk in chunks:
                        wav_file.writeframes(chunk.audio_int16_bytes)

            except (ImportError, AttributeError):
                wav_buffer = io.BytesIO()
                with wave.open(wav_buffer, "wb") as wav_file:
                    wav_file.setnchannels(1)
                    wav_file.setsampwidth(2)
                    wav_file.setframerate(voice.config.sample_rate)
                    if hasattr(voice, "synthesize_wav"):
                        voice.synthesize_wav(clean_text, wav_file)
                    else:
                        voice.synthesize(clean_text, wav_file)

        if cancel_event and cancel_event.is_set():
            raise TTSCancelledError("Синтез отменён")

        wav_bytes = wav_buffer.getvalue()
        if len(wav_bytes) < 100:
            log.error("ВНИМАНИЕ: Piper TTS сгенерировал пустой файл!")
        output_path.write_bytes(wav_bytes)
        return output_path