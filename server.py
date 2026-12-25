#!/usr/bin/env python3
"""Realtime-сервер перевода аудио: WebSocket /ws/translate.

Протокол (JSON поверх WebSocket):

Клиент -> сервер:
  {"type": "config", "format": "pcm16"|"wav", "sample_rate": 16000,
   "channels": 1}                         # необязательно, до первого audio
  {"type": "audio", "data": "<base64>"}   # чанк аудио
  {"type": "flush"}                       # обработать накопленное сейчас
  {"type": "reset"}                       # сбросить буфер
  (бинарный фрейм тоже принимается как сырой чанк в текущем формате)

Сервер -> клиент:
  {"type": "ready", ...}                  # после подключения
  {"type": "audio", "seq": N, "format": "wav", "data": "<base64>"}
  {"type": "no_speech", "seq": N}         # в чанке не было речи
  {"type": "error", "seq": N|null, "message": "..."}
"""
import time
import time as _time
import threading
import inspect
from dataclasses import dataclass
from urllib.parse import urlparse
from adapters.openai_translation import OpenAITranslationAdapter, TranslationError
from adapters.errors import TTSLanguageUnsupportedError, TTSCancelledError, TTSRateLimitError
from adapters.fallback_translation import FallbackTranslationAdapter
from resource_manager import ResourceManager, DaemonThreadPoolExecutor
import os
import truststore
import certifi
import ssl
import sys
import logging
import configparser
import secrets
import shutil
import uuid
import subprocess

try:
    from transformers import logging as hf_logging
    hf_logging.set_verbosity_error()
except ImportError:
    pass  # В Lite-версии (без XTTS) библиотеки transformers нет, и это нормально

from fastapi import UploadFile, File, Request, HTTPException

# Приветственное сообщение с донатом
print("=" * 60)
print("SyncLingua Server v2.0.0")
print("Проект работает полностью локально. Спасибо, что вы с нами!")
print("Поддержать разработку: https://boosty.to/dimonyasha")
print("=" * 60)

log = logging.getLogger("server")

# Настраиваем кодировку
if sys.stdout and sys.stdout.encoding and sys.stdout.encoding.lower() != 'utf-8':
    sys.stdout.reconfigure(encoding='utf-8')

if getattr(sys, 'frozen', False):
    _source_espeak = None
    _possible_paths = [
        os.path.join(sys._MEIPASS, 'piper', 'espeak-ng-data'),
        os.path.join(sys._MEIPASS, 'piper_phonemize', 'espeak-ng-data'),
        os.path.join(sys._MEIPASS, 'espeak-ng-data'),
    ]
    for _path in _possible_paths:
        if os.path.isdir(_path):
            _source_espeak = _path
            break

    if _source_espeak:
        # Безопасная папка без кириллицы
        _safe_dir = os.path.join(os.environ.get('PROGRAMDATA', 'C:\\ProgramData'), 'SyncLingua')
        os.makedirs(_safe_dir, exist_ok=True)
        _dest_espeak = os.path.join(_safe_dir, 'espeak-ng-data')

        if not os.path.isdir(_dest_espeak) or not os.listdir(_dest_espeak):
            log.info("Копирование espeak-ng-data в безопасную директорию...")
            try:
                shutil.copytree(_source_espeak, _dest_espeak)
            except FileExistsError:
                pass

        os.environ['ESPEAK_DATA_PATH'] = _dest_espeak
        log.info("Установлен ESPEAK_DATA_PATH: %s", _dest_espeak)

# --- ПОДКЛЮЧАЕМ DLL FFMPEG ДЛЯ TORCHCODEC ---
from paths import get_base_path
from pathlib import Path

# Папка bin лежит рядом с .exe
ffmpeg_bin_path = (
    Path(sys.executable).parent / "bin"
    if getattr(sys, "frozen", False)
    else Path(__file__).resolve().parent / "bin"
)

if ffmpeg_bin_path.is_dir():
    os.add_dll_directory(str(ffmpeg_bin_path))
    os.environ["PATH"] = str(ffmpeg_bin_path) + os.pathsep + os.environ.get("PATH", "")
    print(f"[FFmpeg] DLL directory added: {ffmpeg_bin_path}")
else:
    print(f"[FFmpeg] WARNING: Path not found: {ffmpeg_bin_path}")
# --------------------------------------------

# 4. Пути к ресурсам (Argos). Должно быть ДО импорта pipeline/argostranslate
ARGOS_PACKAGES_DIR = get_base_path() / "argos_models"
os.environ["ARGOS_PACKAGES_DIR"] = str(ARGOS_PACKAGES_DIR)

# 5. Остальные импорты
import httpx
import ollama
import asyncio
import base64
import binascii
import io
import json
import tempfile
import wave
import requests
import numpy as np
import re

# Отключаем проверку SSL для HuggingFace (чтобы антивирус не мешал скачиванию моделей)
os.environ["HF_HUB_DISABLE_SSL_VERIFY"] = "1"
os.environ['REQUESTS_CA_BUNDLE'] = certifi.where()
os.environ['SSL_CERT_FILE'] = certifi.where()
os.environ['SSL_CERT_DIR'] = os.path.dirname(certifi.where())

ssl._create_default_https_context = lambda: ssl.create_default_context(cafile=certifi.where())
truststore.inject_into_ssl()

from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, WebSocket

from pipeline import TranslationPipeline
from resource_manager import ResourceManager
from adapters.ollama_translation import OllamaTranslationAdapter

# ---------------------------------------------------------------- настройки
DEFAULT_SAMPLE_RATE = int(os.getenv("SAMPLE_RATE", "16000"))
CHUNK_SECONDS = 3.0
MIN_SECONDS = float(os.getenv("MIN_SECONDS", "0.5"))
MAX_QUEUE = 3

# Читаем config.ini, если он есть (создается установщиком)
config = configparser.ConfigParser()
if os.path.exists("config.ini"):
    config.read("config.ini", encoding="utf-8")
    if "Settings" in config:
        if "asr_model" in config["Settings"]:
            os.environ["ASR_MODEL"] = config["Settings"]["asr_model"]
            print(f"[Config] Загружена модель ASR из конфига: {os.environ['ASR_MODEL']}")
        if "tts_engine" in config["Settings"]:
            os.environ["TTS_ENGINE"] = config["Settings"]["tts_engine"]
            print(f"[Config] Загружен TTS движок из конфига: {os.environ['TTS_ENGINE']}")

TTS_ENGINE = os.getenv("TTS_ENGINE", "piper").lower()
XTTS_DEVICE = os.getenv("XTTS_DEVICE", "auto")
ASR_MODEL = os.getenv("ASR_MODEL", "small")
ASR_DEVICE = os.getenv("ASR_DEVICE", "auto")
SAMPLE_WIDTH = 2  # PCM16 = 2 байта на сэмпл
OLLAMA_HOST = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "translategemma:4b")

NO_SPEECH_MARKER = "Речь"

# ---------------------------------------------------------------- пайплайн
def _app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent

# Ищем папку voices. Сначала рядом с exe, потом на уровень выше (куда кладет установщик)
VOICES_DIR = Path(os.getenv("VOICES_DIR", _app_dir() / "voices"))

if not VOICES_DIR.exists() or not list(VOICES_DIR.glob("*.wav")):
    parent_voices = _app_dir().parent / "voices"
    if parent_voices.exists() and list(parent_voices.glob("*.wav")):
        VOICES_DIR = parent_voices
        print(f"[Config] Голоса найдены в родительской папке: {VOICES_DIR}")

XTTS_DEFAULT_VOICE = os.getenv("XTTS_VOICE", "reference.wav")


# ---------------------------------------------------------------- конфиг канала
@dataclass
class ChannelConfig:
    channel: str = "in"
    legacy: bool = False
    lang_src: str = "en"
    lang_tgt: str = "ru"
    chunk_seconds: float = CHUNK_SECONDS
    subtitle_only: bool = False
    default_tts_engine: str = "piper"
    allow_dynamic_language: bool = True
    priority: str = "normal"  # "normal" | "high"
    vad_threshold: float | None = None

    @classmethod
    def for_connection(cls, channel_param: str | None) -> "ChannelConfig":
        if channel_param is None or channel_param == "":
            return cls(
                channel="in",
                legacy=True,
                lang_src="en",
                lang_tgt="ru",
                allow_dynamic_language=True,
            )
        if channel_param == "in":
            return cls(
                channel="in",
                legacy=False,
                lang_src="en",
                lang_tgt="ru",
                allow_dynamic_language=True,
            )
        if channel_param == "out":
            return cls(
                channel="out",
                legacy=False,
                lang_src="ru",
                lang_tgt="en",
                allow_dynamic_language=False,
                priority="high",
                default_tts_engine="piper",
            )
        raise ValueError(f"Неизвестный channel: {channel_param!r}")


# ---------------------------------------------------------------- TTS helpers
_TTS_LOCKS: dict[int, asyncio.Lock] = {}


def _get_tts_lock(adapter) -> asyncio.Lock:
    key = id(adapter)
    lock = _TTS_LOCKS.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _TTS_LOCKS[key] = lock
    return lock


def _supports_kwarg(func, name: str) -> bool:
    try:
        sig = inspect.signature(func)
    except (ValueError, TypeError):
        return False
    if name in sig.parameters:
        return True
    return any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())


def build_edge_tts():
    from adapters.edge_tts import EdgeTTSAdapter
    return EdgeTTSAdapter()


def build_piper_tts(lang: str = "ru", voice_type: str | None = None):
    from adapters.tts import PiperTTSAdapter
    if voice_type is None:
        voice_type = "male_1" if lang == "ru" else "en_male_1"
    return PiperTTSAdapter(voice_type=voice_type, lang=lang)


def build_xtts_tts():
    from adapters.xtts import XTTSAdapter
    return XTTSAdapter(
        voices_dir=VOICES_DIR,
        default_voice=XTTS_DEFAULT_VOICE,
        device=XTTS_DEVICE,
    )


def build_shared_models():
    from adapters import FasterWhisperASR
    asr = FasterWhisperASR(model_size=ASR_MODEL, device=ASR_DEVICE)
    piper = build_piper_tts("ru", "male_1")
    return asr, piper


def translate_pcm(
    pipeline,
    pcm,
    sample_rate,
    channels,
    subtitle_only: bool,
    lang_src: str | None = None,
    lang_tgt: str | None = None,
) -> tuple[bytes | None, str]:
    with tempfile.TemporaryDirectory(prefix="rt_translate_") as tmp:
        wav_in_path = Path(tmp) / "chunk.wav"
        wav_out_path = Path(tmp) / "chunk_translated.wav"

        with wave.open(str(wav_in_path), "wb") as w:
            w.setnchannels(channels)
            w.setsampwidth(SAMPLE_WIDTH)
            w.setframerate(sample_rate)
            w.writeframes(pcm)

        _, translated_text = pipeline.run(
            wav_in_path,
            wav_out_path,
            subtitle_only=subtitle_only,
            lang_src=lang_src,
            lang_tgt=lang_tgt,
        )

        if subtitle_only:
            return None, translated_text

        if not wav_out_path.exists():
            return b"", translated_text

        return wav_out_path.read_bytes(), translated_text


# ---------------------------------------------------------------- буфер
class AudioBuffer:
    """Накопитель PCM16-аудио. Чанки можно слать как сырой PCM или как WAV."""

    def __init__(self, sample_rate: int, channels: int) -> None:
        self.sample_rate = sample_rate
        self.channels = channels
        self._data = bytearray()
        self.taken = 0

    @property
    def frame_bytes(self) -> int:
        return self.channels * SAMPLE_WIDTH

    @property
    def seconds(self) -> float:
        return (len(self._data) // self.frame_bytes) / self.sample_rate

    def append_pcm(self, raw: bytes) -> None:
        self._data += raw

    def append_wav(self, raw: bytes) -> None:
        """Чанк — самостоятельный WAV-файл: достаём из него PCM-кадры."""
        try:
            with wave.open(io.BytesIO(raw)) as w:
                if w.getsampwidth() != SAMPLE_WIDTH:
                    raise ValueError("Поддерживается только 16-bit WAV")
                params = (w.getframerate(), w.getnchannels())
                frames = w.readframes(w.getnframes())
        except wave.Error as exc:
            raise ValueError(f"Некорректный WAV: {exc}") from exc

        if not self._data:  # пустой буфер — подстраиваемся под формат чанка
            self.sample_rate, self.channels = params
        elif params != (self.sample_rate, self.channels):
            raise ValueError("Параметры WAV изменились посреди потока")
        self._data += frames

    def take_at_pause(self, target_s, max_s, search_s=1.2, win_ms=40):
        """Возвращает (start_sec, pcm) или None, если ещё рано."""
        if self.seconds < target_s:
            return None
        x = np.frombuffer(bytes(self._data), dtype="<i2")
        if self.channels > 1:
            x = x[::self.channels]
        rate = self.sample_rate
        win = int(rate * win_ms / 1000)
        forced = self.seconds >= max_s
        end = min(len(x), int(rate * max_s))
        beg = max(0, int(rate * ((max_s if forced else target_s) - search_s)))
        cut = None
        if end - beg > 2 * win:
            seg = x[beg:end].astype(np.float32)
            n = (len(seg) // win) * win
            rms = np.sqrt((seg[:n].reshape(-1, win) ** 2).mean(axis=1))
            i = int(rms.argmin())
            noise_floor = max(150, np.percentile(rms, 10))  # Адаптивный порог
            if rms[i] <= noise_floor or forced:
                cut = beg + i * win + win // 2
        if cut is None:
            if not forced:
                return None
            cut = end
        nbytes = cut * self.frame_bytes
        chunk = bytes(self._data[:nbytes])
        del self._data[:nbytes]
        start = self.taken / rate
        self.taken += cut
        return start, chunk

    def take(self) -> bytes:
        usable = len(self._data) - (len(self._data) % self.frame_bytes)
        chunk = bytes(self._data[:usable])
        del self._data[:usable]
        return chunk

    def clear(self) -> None:
        self._data.clear()


_END = re.compile(r'[.!?…]["»)\]]?$')

# Безусловно режем: это шаблонные артефакты обучающих данных Whisper
_HARD_HALLUCINATION_FRAGMENTS = (
    "subtitles made by",
    "subtitle made by",
    "субтитры сделал",
    "субтитры создавал",
    "dimatorzok",
    "редактор субтитров",
    "корректор",
    "продолжение следует",
    "to be continued",
)

# Мягкие: отбрасываем только если тишина/короткая фраза (могут быть настоящей речью)
_SOFT_HALLUCINATIONS = {
    "thank you", "thanks for watching", "please subscribe", "subscribe",
    "bye", "bye bye", "you", "yeah", "спасибо за просмотр",
    "you understand everything so everything is great",
}


def _is_hallucination(text: str, rms: float, duration: float, lang_src: str) -> bool:
    norm = re.sub(r"[^\w\s]", "", text.lower()).strip()
    norm = re.sub(r"\s+", " ", norm)
    if not norm:
        return True
    if any(frag in norm for frag in _HARD_HALLUCINATION_FRAGMENTS):
        return True
    if norm in _SOFT_HALLUCINATIONS:
        if lang_src == "ru":
            return rms < 0.012 or duration < 4.0
        return rms < 0.006 or duration < 3.0
    return False

class SentenceJoiner:
    def __init__(self, max_chunks=2, max_words=18):
        self.parts, self.t0, self.t1 = [], None, None
        self.max_chunks, self.max_words = max_chunks, max_words

    def push(self, start, end, text):
        text = text.strip()
        if not text:
            return None

        if not self.parts:
            self.t0 = start
        self.parts.append(text)
        self.t1 = end

        joined = " ".join(self.parts)
        if (
            _END.search(joined)
            or len(self.parts) >= self.max_chunks
            or len(joined.split()) >= self.max_words
        ):
            return self.flush()
        return None

    def flush(self):
        if not self.parts:
            return None
        out = (self.t0, self.t1, " ".join(self.parts))
        self.parts = []
        return out


# ---------------------------------------------------------------- сессия
class Session:
    def __init__(
        self,
        ws,
        pipeline,
        config: ChannelConfig,
        app_state,
    ) -> None:
        self.ws = ws
        self.pipeline = pipeline
        self.config = config
        self.app_state = app_state
        self.channel = config.channel
        self.legacy = config.legacy
        self.session_id = uuid.uuid4().hex
        self.generation = 1

        self.closed = False
        self.cancel_event = threading.Event()

        self.executor = app_state.executor
        self.rm = app_state.resource_manager
        self.warmup_executor = app_state.warmup_executor
        self._warmup_task = None
        self._tr_disabled = False

        self.lang_src = config.lang_src
        self.lang_tgt = config.lang_tgt
        self.format = "pcm16"
        self.buffer = AudioBuffer(DEFAULT_SAMPLE_RATE, 1)

        self.asr_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.trans_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.tts_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.seq = 0
        self._send_lock = asyncio.Lock()

        self.chunk_seconds = config.chunk_seconds
        self.subtitle_only = config.subtitle_only
        self.srt_data = []
        self.glossary = ""
        self.joiner = SentenceJoiner()
        self.context_history = []

        self.piper_tts = app_state.piper_tts
        self.edge_tts = app_state.edge_tts
        self.xtts_tts = app_state.xtts_tts
        self._loading_xtts = False

        self.tts_engine = config.default_tts_engine
        self.voice = getattr(self.current_tts, "current_voice", None)
        self._warned_tts: set[str] = set()

        self.current_translation_config = {"mode": "local"}

    @property
    def current_tts(self):
        lang = self.lang_tgt
        if self.tts_engine == "edge":
            return self.edge_tts
        if self.tts_engine == "xtts":
            return self.xtts_tts or self.app_state.piper_by_lang.get(lang)
        return self.app_state.piper_by_lang.get(lang)

    def begin_shutdown(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.cancel_event.set()
        if self._warmup_task and not self._warmup_task.done():
            self._warmup_task.cancel()

    async def shutdown(self) -> None:
        self.begin_shutdown()
        for q in (self.asr_queue, self.trans_queue, self.tts_queue):
            while True:
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    break
        translator = self.pipeline._translator
        if hasattr(translator, "close"):
            try:
                translator.close()
            except Exception as exc:
                log.warning("[%s] Ошибка закрытия переводчика: %s", self.channel, exc)

    async def send(self, payload: dict) -> None:
        if self.closed:
            return
        async with self._send_lock:
            try:
                await self.ws.send_json(payload)
            except Exception as exc:
                log.warning("[%s] Не удалось отправить клиенту: %s", self.channel, exc)

    async def send_error(self, message: str, seq: int | None = None) -> None:
        log.error("[%s] Ошибка (seq=%s): %s", self.channel, seq, message)
        await self.send({"type": "error", "seq": seq, "message": message})

    # ------------------------------------------------------------ TTS voice
    def _voice_matches(self, adapter, voice: str) -> bool:
        if not hasattr(adapter, "list_voices"):
            return True
        try:
            if _supports_kwarg(adapter.list_voices, "lang"):
                voices = adapter.list_voices(lang=self.lang_tgt)
            else:
                voices = adapter.list_voices()
        except Exception as exc:
            log.warning("[%s] Не удалось получить список голосов: %s", self.channel, exc)
            return True
        if not voices:
            return True
        for v in voices:
            if isinstance(v, str) and v == voice:
                return True
            if isinstance(v, dict):
                if any(v.get(k) == voice for k in ("id", "voice", "name", "file", "value", "label")):
                    return True
        return False

    async def _on_set_voice(self, voice: object) -> None:
        adapter = self.current_tts
        if adapter is None:
            await self.send_error("Текущий TTS-движок недоступен")
            return
        supports_voice_arg = _supports_kwarg(adapter.synthesize, "voice")
        if not hasattr(adapter, "change_voice") and not supports_voice_arg:
            await self.send_error("Текущий TTS-движок не поддерживает смену голоса")
            return
        if not isinstance(voice, str) or not voice.strip():
            await self.send_error("Не указано имя голоса")
            return
        voice = voice.strip()
        if not self._voice_matches(adapter, voice):
            log.info("[%s] Голос %r не подходит для языка %s, оставляю текущий", self.channel, voice, self.lang_tgt)
            await self.send({
                "type": "info",
                "message": f"Голос {voice} не подходит для языка {self.lang_tgt}, используется голос по умолчанию.",
            })
            return
        self.voice = voice
        await self.send({"type": "voice_changed", "voice": self.voice})

    async def _synthesize_with(
        self,
        adapter,
        text: str,
        out_path: Path,
        scale: float,
        *,
        language: str | None = None,
        pass_scale: bool = True,
    ):
        if adapter is None:
            raise RuntimeError("TTS-адаптер не инициализирован")

        kwargs = {}
        if self.voice and _supports_kwarg(adapter.synthesize, "voice"):
            kwargs["voice"] = self.voice
        if language and _supports_kwarg(adapter.synthesize, "language"):
            kwargs["language"] = language
        if self.cancel_event and _supports_kwarg(adapter.synthesize, "cancel_event"):
            kwargs["cancel_event"] = self.cancel_event

        args = (text, out_path, scale) if pass_scale else (text, out_path)
        lock = _get_tts_lock(adapter)

        async with self.rm.tts_slot(self.config.priority):
            async with lock:
                if (
                    "voice" not in kwargs
                    and self.voice
                    and hasattr(adapter, "change_voice")
                    and getattr(adapter, "current_voice", None) != self.voice
                ):
                    try:
                        adapter.change_voice(self.voice)
                    except Exception as exc:
                        log.warning(
                            "[%s] Не удалось применить голос %r для %s: %s",
                            self.channel,
                            self.voice,
                            type(adapter).__name__,
                            exc,
                        )
                res = adapter.synthesize(*args, **kwargs)
                if inspect.isawaitable(res):
                    return await res
                return res

    # ------------------------------------------------------------ translation
    def _build_translator_for_config(self, cfg: dict):
        mode = cfg.get("mode", "local")
        if mode == "cloud":
            base_url = (cfg.get("base_url") or "").strip()
            api_key = (cfg.get("api_key") or "").strip()
            model = (cfg.get("model") or "").strip()

            if not api_key or not model or not base_url:
                raise ValueError("Для облака укажите URL, ключ и модель")

            u = urlparse(base_url)
            is_local = u.hostname in ("127.0.0.1", "localhost", "::1")
            if not (u.scheme == "https" or (u.scheme == "http" and is_local)):
                raise ValueError("Для облака нужен https:// (безопасное соединение)")

            cloud = OpenAITranslationAdapter(
                source=self.lang_src,
                target=self.lang_tgt,
                model=model,
                base_url=base_url,
                api_key=api_key,
                verify_ssl=cfg.get("verify_ssl", True),
                soft_timeout=(3.0, 6.0),
            )
            if cfg.get("auto_fallback"):
                local = OpenAITranslationAdapter(
                    source=self.lang_src,
                    target=self.lang_tgt,
                    model=OLLAMA_MODEL,
                    base_url="http://127.0.0.1:11434/v1",
                    api_key="ollama",
                )
                return FallbackTranslationAdapter(cloud, local)
            return cloud

        return OpenAITranslationAdapter(
            source=self.lang_src,
            target=self.lang_tgt,
            model=OLLAMA_MODEL,
            base_url="http://127.0.0.1:11434/v1",
            api_key="ollama",
        )

    async def _on_set_translation(self, data: dict) -> None:
        self.current_translation_config = dict(data)
        if self._warmup_task and not self._warmup_task.done():
            self._warmup_task.cancel()
            self._warmup_task = None

        try:
            old_translator = self.pipeline._translator
            self._tr_disabled = False
            self.pipeline._translator = self._build_translator_for_config(
                self.current_translation_config
            )

            mode = self.current_translation_config.get("mode", "local")
            if mode == "cloud":
                log.info(
                    "[%s] Режим: ОБЛАКО%s. Модель=%s, URL=%s",
                    self.channel,
                    " + FALLBACK" if self.current_translation_config.get("auto_fallback") else "",
                    self.current_translation_config.get("model"),
                    self.current_translation_config.get("base_url"),
                )
            else:
                log.info(
                    "[%s] Режим: ЛОКАЛЬНО. Модель=%s, URL=http://127.0.0.1:11434/v1",
                    self.channel,
                    OLLAMA_MODEL,
                )

            async def _do_warmup():
                loop = asyncio.get_running_loop()
                try:
                    await loop.run_in_executor(
                        self.warmup_executor, self.pipeline._translator.warmup
                    )
                except Exception as exc:
                    log.warning("[%s] Ошибка в задаче прогрева: %s", self.channel, exc)

            self._warmup_task = asyncio.create_task(_do_warmup())
            self._warmup_task.add_done_callback(
                lambda t: t.exception() if not t.cancelled() else None
            )
            log.info("[%s] Задача прогрева запущена в фоновом режиме.", self.channel)

            if hasattr(old_translator, "close"):
                asyncio.get_running_loop().call_later(10.0, old_translator.close)

            await self.send({"type": "info", "message": "Настройки перевода применены"})
        except Exception as exc:
            await self.send_error(f"Ошибка смены перевода: {exc}")

    # ------------------------------------------------------------ messages
    async def handle_message(self, msg: dict) -> None:
        if self.closed:
            return
        if msg.get("bytes") is not None:
            await self._on_audio(msg["bytes"])
            return

        text = msg.get("text")
        if text is None:
            return
        try:
            data = json.loads(text)
            if not isinstance(data, dict):
                raise ValueError("ожидался JSON-объект")
            mtype = data.get("type")
        except ValueError as exc:
            await self.send_error(f"Некорректный JSON: {exc}")
            return

        if mtype == "audio":
            try:
                raw = base64.b64decode(data.get("data", ""), validate=True)
            except (binascii.Error, ValueError, TypeError):
                await self.send_error("Битый base64 в аудио-чанке")
                return
            await self._on_audio(raw)

        elif mtype == "set-chunk":
            try:
                val = float(data.get("value"))
                if 0.5 <= val <= 10.0:
                    self.chunk_seconds = val
                    await self.send({"type": "info", "message": f"chunk set to {val}"})
                else:
                    await self.send_error("Недопустимое значение chunk_seconds")
            except (ValueError, TypeError):
                await self.send_error("Некорректное значение chunk_seconds")

        elif mtype == "set-subtitle-only":
            self.subtitle_only = bool(data.get("value", False))
            log.info("[%s] Режим 'Только субтитры': %s", self.channel, self.subtitle_only)
            await self.send({"type": "info", "message": f"Subtitle only: {self.subtitle_only}"})

        elif mtype in ("set-voice", "set-xtts-voice"):
            await self._on_set_voice(data.get("voice"))

        elif mtype == "set-tts-engine":
            engine = data.get("engine", "piper")
            voice = data.get("voice")

            if engine == "edge":
                self.tts_engine = "edge"

            elif engine == "xtts":
                if not self.xtts_tts:
                    if self._loading_xtts:
                        await self.send_error("XTTS уже загружается, подождите...")
                        return
                    self._loading_xtts = True
                    await self.send({
                        "type": "info",
                        "message": "Первый запуск XTTS. Загрузка модели в память (около 20 секунд)...",
                    })
                    try:
                        loop = asyncio.get_running_loop()
                        async with self.app_state.xtts_lock:
                            if not self.app_state.xtts_tts:
                                new_xtts = await loop.run_in_executor(
                                    self.executor, build_xtts_tts
                                )
                                self.app_state.xtts_tts = new_xtts
                            self.xtts_tts = self.app_state.xtts_tts
                        log.info("[%s] XTTS успешно загружен на лету!", self.channel)
                    except Exception as exc:
                        log.error("[%s] Ошибка ленивой загрузки XTTS: %s", self.channel, exc)
                        await self.send_error(f"Не удалось загрузить XTTS: {exc}")
                        return
                    finally:
                        self._loading_xtts = False
                self.tts_engine = "xtts"

            else:
                self.tts_engine = "piper"

            if voice:
                await self._on_set_voice(voice)
            else:
                adapter = self.current_tts
                self.voice = getattr(adapter, "current_voice", None) if adapter else None

            await self.send({"type": "info", "message": f"TTS engine set to {engine}"})

        elif mtype == "flush":
            await self._flush()

        elif mtype == "reset":
            self.buffer.clear()
            await self.send({"type": "info", "message": "buffer reset"})

        elif mtype == "export-srt":
            await self._export_srt()

        elif mtype == "config":
            await self._on_config(data)

        elif mtype == "set-translation":
            await self._on_set_translation(data)

        elif mtype == "set-language-mode":
            if not self.config.allow_dynamic_language:
                await self.send(
                    {
                        "type": "info",
                        "message": "Направление перевода фиксировано для этого канала",
                    }
                )
                return

            mode = data.get("mode", "en-ru")
            if mode == "ru-en":
                self.lang_src, self.lang_tgt = "ru", "en"
            else:
                self.lang_src, self.lang_tgt = "en", "ru"

            log.info(
                "[%s] Режим языка изменен: %s -> %s",
                self.channel,
                self.lang_src,
                self.lang_tgt,
            )

            self.voice = None
            adapter = self.current_tts
            if adapter is not None and hasattr(adapter, "current_voice"):
                self.voice = getattr(adapter, "current_voice", None)

            try:
                old_translator = self.pipeline._translator
                self.pipeline._translator = self._build_translator_for_config(
                    self.current_translation_config
                )
                if hasattr(old_translator, "close"):
                    asyncio.get_running_loop().call_later(10.0, old_translator.close)
                await self.send({"type": "info", "message": f"Режим языка изменен на {mode}"})
            except Exception as exc:
                await self.send_error(f"Ошибка смены языка: {exc}")

        elif mtype == "set-glossary":
            self.glossary = data.get("glossary", "").strip()
            log.info("[%s] Глоссарий обновлен (символов: %d)", self.channel, len(self.glossary))
            await self.send({"type": "info", "message": "Glossary updated"})

        else:
            await self.send_error(f"Неизвестный тип сообщения: {mtype!r}")

    async def _on_config(self, data: dict) -> None:
        try:
            fmt = data.get("format", self.format)
            if fmt not in ("pcm16", "wav"):
                raise ValueError("format должен быть 'pcm16' или 'wav'")
            rate = int(data.get("sample_rate", self.buffer.sample_rate))
            channels = int(data.get("channels", self.buffer.channels))
            if not (8000 <= rate <= 96000) or channels not in (1, 2):
                raise ValueError("недопустимые sample_rate/channels")
        except (ValueError, TypeError) as exc:
            await self.send_error(f"Неверный config: {exc}")
            return
        self.format = fmt
        self.buffer = AudioBuffer(rate, channels)
        await self.send({"type": "info", "message": "config applied"})

    async def _on_audio(self, raw: bytes) -> None:
        if not raw or self.closed:
            return
        try:
            if self.format == "wav":
                self.buffer.append_wav(raw)
            else:
                self.buffer.append_pcm(raw)
        except ValueError as exc:
            await self.send_error(str(exc))
            return

        res = self.buffer.take_at_pause(self.chunk_seconds, self.chunk_seconds + 3.0)
        if res:
            start_sec, pcm = res
            self.seq += 1
            job = (self.seq, start_sec, pcm, self.buffer.sample_rate, self.buffer.channels)
            if not self.asr_queue.full():
                self.asr_queue.put_nowait(job)
            else:
                log.warning(
                    "[%s] Очередь ASR переполнена. Сбрасываем очередь для догона.",
                    self.channel,
                )
                while not self.asr_queue.empty():
                    try:
                        self.asr_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                self.asr_queue.put_nowait(job)

    async def _flush(self) -> None:
        if self.buffer.seconds < MIN_SECONDS:
            await self.send({"type": "info", "message": "buffer too short, skipped"})
            return

        pcm = self.buffer.take()
        start_sec = self.buffer.taken / self.buffer.sample_rate
        self.buffer.taken += len(pcm) // self.buffer.frame_bytes

        self.seq += 1
        job = (self.seq, start_sec, pcm, self.buffer.sample_rate, self.buffer.channels)
        if not self.asr_queue.full():
            self.asr_queue.put_nowait(job)
        else:
            log.warning("[%s] Очередь ASR переполнена, чанк seq=%d потерян", self.channel, self.seq)

    # ------------------------------------------------------------ workers
    async def asr_worker(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            seq, start_sec, pcm, rate, channels = await self.asr_queue.get()
            try:
                if self.closed:
                    continue

                # --- энергетический фильтр (особенно для микрофона RU→EN) ---
                rms = 0.0
                if pcm:
                    x = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
                    if x.size:
                        rms = float(np.sqrt(np.mean(x * x)) / 32768.0)
                duration = len(pcm) / (rate * channels * SAMPLE_WIDTH) if rate and channels else 0.0
                min_rms = float(os.getenv("MIC_SILENCE_RMS", "0.0035" if self.lang_src == "ru" else "0.0012"))
                if self.lang_src == "ru" and rms < min_rms:
                    log.debug("[%s] seq=%s silence skip rms=%.5f", self.channel, seq, rms)
                    flushed = self.joiner.flush()
                    if flushed:
                        t0, t1, text = flushed
                        if not self.closed:
                            await self.trans_queue.put((seq, t0, t1, text))
                    else:
                        await self.send({"type": "no_speech", "seq": seq})
                    continue

                with tempfile.TemporaryDirectory(prefix="rt_asr_") as tmp:
                    wav_path = Path(tmp) / "chunk.wav"
                    with wave.open(str(wav_path), "wb") as w:
                        w.setnchannels(channels)
                        w.setsampwidth(SAMPLE_WIDTH)
                        w.setframerate(rate)
                        w.writeframes(pcm)

                    segments = await self.rm.run_asr(
                        self.pipeline._asr.transcribe,
                        wav_path,
                        self.lang_src,
                        priority=self.config.priority,
                    )

                if self.closed:
                    continue

                end_sec = start_sec + (len(pcm) / (rate * channels * SAMPLE_WIDTH))

                if not segments:
                    flushed = self.joiner.flush()
                    if flushed:
                        t0, t1, text = flushed
                        if not self.closed:
                            await self.trans_queue.put((seq, t0, t1, text))
                    else:
                        await self.send({"type": "no_speech", "seq": seq})
                    continue

                source_text = " ".join(s.text for s in segments)
                if len(source_text.strip()) < 2:
                    await self.send({"type": "no_speech", "seq": seq})
                    continue

                if _is_hallucination(source_text, rms, duration, self.lang_src):
                    log.info("[%s] seq=%s drop hallucination: %r (rms=%.4f, dur=%.2f)",
                             self.channel, seq, source_text, rms, duration)
                    flushed = self.joiner.flush()
                    if flushed:
                        t0, t1, text = flushed
                        if not self.closed:
                            await self.trans_queue.put((seq, t0, t1, text))
                    else:
                        await self.send({"type": "no_speech", "seq": seq})
                    continue

                joined = self.joiner.push(start_sec, end_sec, source_text)
                if joined and not self.closed:
                    t0, t1, text = joined
                    await self.trans_queue.put((seq, t0, t1, text))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.error("[%s] Ошибка ASR: %s", self.channel, exc)
            finally:
                self.asr_queue.task_done()

    async def translation_worker(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            seq, start_sec, end_sec, source_text = await self.trans_queue.get()
            try:
                if self.closed or self._tr_disabled:
                    continue

                context_str = ""
                if self.context_history:
                    context_str = (
                        "Предыдущий контекст (для связности):\n"
                        + "\n".join(self.context_history[-2:])
                        + "\n\n"
                    )

                translated = await self.rm.run_translation(
                    self.pipeline._translator.translate,
                    source_text,
                    context_str,
                    self.glossary,
                    priority=self.config.priority,
                )

                if self.closed:
                    continue

                pending = self.pipeline.take_pending_message()
                if pending:
                    await self.send(pending)

                self.context_history.append(source_text)
                if len(self.context_history) > 5:
                    self.context_history.pop(0)

                if not self.closed:
                    await self.tts_queue.put(
                        (seq, start_sec, end_sec, source_text, translated)
                    )
            except asyncio.CancelledError:
                raise
            except TranslationError as exc:
                log.warning("[%s] Ошибка перевода: %s", self.channel, exc)
                await self.send_error(f"Ошибка перевода: {exc}", seq)
            except Exception as exc:
                log.error("[%s] Ошибка перевода: %s", self.channel, exc)
            finally:
                self.trans_queue.task_done()

    async def tts_worker(self) -> None:
        while True:
            seq, start_sec, end_sec, source_text, translated_text = await self.tts_queue.get()
            out_path = None
            try:
                if self.closed:
                    continue

                self.srt_data.append((start_sec, end_sec, translated_text))

                if self.subtitle_only or len(translated_text.strip()) < 3:
                    await self.send({
                        "type": "subtitle",
                        "seq": seq,
                        "text": translated_text,
                        "original": source_text,
                    })
                    continue

                scale = 1.0
                if len(source_text) > 0:
                    ratio = len(translated_text) / len(source_text)
                    if ratio > 1.3:
                        scale = 0.8
                    elif ratio > 1.15:
                        scale = 0.9

                tmp_dir = Path(tempfile.gettempdir())
                out_path = tmp_dir / f"rt_tts_{uuid.uuid4().hex}.wav"
                audio_format = "wav"
                lang = self.lang_tgt
                piper_adapter = self.app_state.piper_by_lang.get(lang)

                async def _fallback_subtitle(reason: str):
                    if reason not in self._warned_tts:
                        self._warned_tts.add(reason)
                        await self.send({
                            "type": "info",
                            "message": f"Озвучка недоступна для языка {lang} ({reason}). Включены субтитры.",
                        })
                    await self.send({
                        "type": "subtitle",
                        "seq": seq,
                        "text": translated_text,
                        "original": source_text,
                    })

                async def _try_piper() -> bool:
                    nonlocal out_path, audio_format
                    if not piper_adapter:
                        return False
                    try:
                        out_path = out_path.with_suffix(".wav")
                        audio_format = "wav"
                        await self._synthesize_with(
                            piper_adapter, translated_text, out_path, scale,
                            language=lang,
                        )
                        return out_path.exists()
                    except TTSCancelledError:
                        raise
                    except Exception as exc:
                        log.warning("[%s] Piper(%s) упал: %s", self.channel, lang, exc)
                        return False

                synthesized = False
                engine = self.tts_engine

                if engine == "xtts" and self.xtts_tts is not None:
                    try:
                        out_path = out_path.with_suffix(".wav")
                        audio_format = "wav"
                        await self._synthesize_with(
                            self.xtts_tts, translated_text, out_path, scale,
                            language=lang,
                        )
                        synthesized = out_path.exists()
                    except TTSCancelledError:
                        raise
                    except Exception as exc:
                        log.warning("[%s] XTTS упал: %s. Fallback на Piper(%s).", self.channel, exc, lang)
                        synthesized = await _try_piper()

                elif engine == "edge" and self.edge_tts is not None:
                    if self.edge_tts.is_available(lang):
                        try:
                            out_path = out_path.with_suffix(".mp3")
                            audio_format = "mp3"
                            await self._synthesize_with(
                                self.edge_tts, translated_text, out_path, scale,
                                language=lang,
                            )
                            if out_path.exists():
                                synthesized = True
                                self.edge_tts.register_success()
                        except TTSCancelledError:
                            raise
                        except TTSLanguageUnsupportedError as exc:
                            log.warning("[%s] Edge TTS не поддерживает %s: %s", self.channel, lang, exc)
                            synthesized = await _try_piper()
                        except Exception as exc:
                            log.warning("[%s] Ошибка Edge TTS: %s. Fallback на Piper(%s).", self.channel, exc, lang)
                            triggered = self.edge_tts.register_failure()
                            if triggered:
                                await self.send({
                                    "type": "info",
                                    "message": "Облачная озвучка временно недоступна (лимит Microsoft). Работаем локально.",
                                })
                            synthesized = await _try_piper()
                    else:
                        log.info("[%s] Edge TTS недоступен для %s. Fallback на Piper.", self.channel, lang)
                        synthesized = await _try_piper()

                else:
                    synthesized = await _try_piper()

                if self.closed:
                    continue

                if synthesized and out_path.exists():
                    audio_bytes = out_path.read_bytes()
                    payload = base64.b64encode(audio_bytes).decode("ascii")
                    await self.send({
                        "type": "audio",
                        "seq": seq,
                        "format": audio_format,
                        "data": payload,
                        "text": translated_text,
                        "original": source_text,
                    })
                else:
                    await _fallback_subtitle("no-voice")

            except TTSCancelledError:
                log.info("[%s] Синтез отменён (seq=%s)", self.channel, seq)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.error("[%s] Глобальная ошибка TTS: %s", self.channel, exc)
            finally:
                if out_path and out_path.exists():
                    try:
                        out_path.unlink()
                    except Exception:
                        pass
                self.tts_queue.task_done()

    async def _export_srt(self) -> None:
        if not self.srt_data:
            await self.send({"type": "srt-data", "content": ""})
            return

        def format_time(seconds: float) -> str:
            hrs = int(seconds // 3600)
            mins = int((seconds % 3600) // 60)
            secs = int(seconds % 60)
            ms = int((seconds - int(seconds)) * 1000)
            return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"

        lines = []
        for i, (start, end, text) in enumerate(self.srt_data, 1):
            start_str = format_time(start)
            end_str = format_time(end)
            lines.append(f"{i}\n{start_str} --> {end_str}\n{text}\n")

        srt_content = "\n".join(lines)
        await self.send({"type": "srt-data", "content": srt_content})


class SessionFactory:
    @staticmethod
    def create(ws, app_state, config: ChannelConfig) -> Session:
        local_translator = OpenAITranslationAdapter(
            source=config.lang_src,
            target=config.lang_tgt,
            model=OLLAMA_MODEL,
            base_url="http://127.0.0.1:11434/v1",
            api_key="ollama",
        )
        session_pipeline = TranslationPipeline(
            asr=app_state.asr,
            translator=local_translator,
            tts=app_state.tts,
        )
        return Session(ws, session_pipeline, config, app_state)


# ---------------------------------------------------------------- Ollama
class OllamaSetupError(RuntimeError):
    """Ollama недоступна или модель не удалось подготовить."""


def _normalize(name: str) -> str:
    return name if ":" in name else f"{name}:latest"


def _installed_models(client: ollama.Client) -> set[str]:
    resp = client.list()
    names = set()
    for m in resp["models"]:
        name = m.get("model") or m.get("name")
        if name:
            names.add(_normalize(name))
    return names


def _pull_with_progress(client: ollama.Client, model: str) -> None:
    last_status: str | None = None
    last_pct = -1
    line_open = False

    for p in client.pull(model, stream=True):
        status = p.get("status") or ""
        total, done = p.get("total"), p.get("completed")

        if total and done is not None:
            pct = int(done * 100 / total)
            if status == last_status and pct == last_pct:
                continue
            sys.stdout.write(
                f"\r{status[:24]:<24} {pct:3d}%  "
                f"({done / 1e9:.2f} / {total / 1e9:.2f} ГБ)"
            )
            sys.stdout.flush()
            line_open = True
            last_pct = pct
        elif status != last_status:
            if line_open:
                sys.stdout.write("\n")
                line_open = False
            print(status, flush=True)
            last_pct = -1
        last_status = status

    if line_open:
        sys.stdout.write("\n")
        sys.stdout.flush()


def init_ollama(model: str = OLLAMA_MODEL, host: str = OLLAMA_HOST) -> None:
    model = _normalize(model)
    try:
        installed = _installed_models(ollama.Client(host=host, timeout=5))
    except (ConnectionError, httpx.ConnectError, httpx.TimeoutException):
        raise OllamaSetupError(
            f"\nНе удалось подключиться к Ollama по адресу {host}.\n"
            "  1) Установите Ollama: https://ollama.com/download\n"
            "  2) Запустите её: приложение Ollama или команда `ollama serve`\n"
            "  3) Перезапустите этот сервер.\n"
        ) from None
    except ollama.ResponseError as exc:
        raise OllamaSetupError(f"Ollama ответила ошибкой: {exc}") from exc

    if model in installed:
        log.info("Ollama: модель %s уже установлена", model)
        return

    log.warning(
        "Ollama: модель %s не найдена, начинаю загрузку (это может занять время)...",
        model,
    )
    try:
        _pull_with_progress(ollama.Client(host=host, timeout=None), model)
    except ollama.ResponseError as exc:
        raise OllamaSetupError(
            f"Не удалось скачать модель {model}: {exc}\n"
            "Проверьте интернет-соединение и название модели."
        ) from exc
    except (ConnectionError, httpx.HTTPError) as exc:
        raise OllamaSetupError(
            f"Соединение с Ollama прервалось во время загрузки: {exc}"
        ) from exc

    if model not in _installed_models(ollama.Client(host=host, timeout=5)):
        raise OllamaSetupError(f"Модель {model} не появилась в списке после загрузки.")
    log.info("Ollama: модель %s готова", model)


# ---------------------------------------------------------------- приложение
def handle_exception(loop, context):
    msg = context.get("exception", context["message"])
    if "ConnectionResetError" in str(msg) or "WinError 10054" in str(msg):
        return
    loop.default_exception_handler(context)


@asynccontextmanager
async def lifespan(app: FastAPI):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(handle_exception)

    app.state.xtts_lock = asyncio.Lock()

    try:
        await loop.run_in_executor(None, init_ollama)
    except OllamaSetupError as exc:
        log.warning("Ollama не запущена (это нормально, если вы используете облачный режим).")
        log.warning("Детали: %s", exc)

    rm = ResourceManager()
    app.state.resource_manager = rm
    default_executor = DaemonThreadPoolExecutor(max_workers=4, thread_name_prefix="default")
    loop.set_default_executor(default_executor)
    executor = rm.aux_executor
    warmup_executor = DaemonThreadPoolExecutor(max_workers=1, thread_name_prefix="warmup")
    log.info("Загрузка моделей...")
    app.state.asr, app.state.piper_tts = await loop.run_in_executor(
        executor, build_shared_models
    )
    app.state.piper_by_lang = {"ru": app.state.piper_tts, "en": None}
    try:
        app.state.piper_by_lang["en"] = await loop.run_in_executor(
            executor, build_piper_tts, "en", "en_male_1"
        )
        log.info("Английский Piper TTS загружен")
    except Exception as exc:
        log.warning("Английский Piper TTS недоступен (fallback в субтитры): %s", exc)

    app.state.edge_tts = await loop.run_in_executor(executor, build_edge_tts)

    if TTS_ENGINE == "xtts":
        try:
            app.state.xtts_tts = await loop.run_in_executor(executor, build_xtts_tts)
            app.state.tts = app.state.xtts_tts
            log.info("XTTS загружен и выбран основным движком")
        except Exception as exc:
            log.error("Не удалось загрузить XTTS: %s. Откат на Piper.", exc)
            app.state.xtts_tts = None
            app.state.tts = app.state.piper_tts
    else:
        app.state.xtts_tts = None
        app.state.tts = app.state.piper_tts

    app.state.executor = executor
    app.state.warmup_executor = warmup_executor
    log.info("Сервер готов")
    yield
    rm.shutdown()
    default_executor.shutdown(wait=False, cancel_futures=True)
    warmup_executor.shutdown(wait=False, cancel_futures=True)


def voices_info(tts_adapter, lang: str | None = None) -> dict:
    if tts_adapter is None:
        return {"engine": TTS_ENGINE, "voices": [], "voice": None, "lang": lang}
    if hasattr(tts_adapter, "list_voices"):
        try:
            if _supports_kwarg(tts_adapter.list_voices, "lang"):
                voices = tts_adapter.list_voices(lang=lang)
            else:
                voices = tts_adapter.list_voices()
        except TypeError:
            voices = tts_adapter.list_voices()
        engine = getattr(tts_adapter, "ENGINE_NAME", TTS_ENGINE)

        current = getattr(tts_adapter, "current_voice", None)
        if lang:
            if hasattr(tts_adapter, "voice_for_lang"):
                v = tts_adapter.voice_for_lang(lang)
                if v:
                    current = v
            elif voices and current:
                # общий fallback для адаптеров, где голос помечен языком (напр. "en-US-...")
                cur_lang = current.split("-", 1)[0].lower() if "-" in current else None
                if cur_lang and cur_lang != lang.lower():
                    first = voices[0]
                    if isinstance(first, dict):
                        current = first.get("file") or first.get("id") or current
        return {
            "engine": engine,
            "voices": voices,
            "voice": current,
            "lang": getattr(tts_adapter, "_lang", lang),
        }
    return {"engine": "piper", "voices": [], "voice": None, "lang": lang}


app = FastAPI(title="Realtime audio translator", lifespan=lifespan)

# Хранилище активных токенов (в памяти)
active_tokens: dict[str, float] = {}
TOKEN_TTL_SECONDS = 60.0


def _cleanup_tokens() -> None:
    now = _time.monotonic()
    expired = [t for t, exp in active_tokens.items() if exp <= now]
    for t in expired:
        active_tokens.pop(t, None)


def _consume_token(token: str | None) -> bool:
    _cleanup_tokens()
    if not token:
        return False
    exp = active_tokens.pop(token, None)
    if exp is None or exp <= _time.monotonic():
        return False
    return True

@app.get("/auth")
async def get_auth_token(request: Request):
    origin = request.headers.get("origin", "")
    allowed_prefixes = (
        "chrome-extension://",
        "opera-extension://",
        "extension://",
        "moz-extension://",
        "browser-extension://",
    )
    if origin != "" and not origin.startswith(allowed_prefixes):
        raise HTTPException(status_code=403, detail="Invalid Origin")

    _cleanup_tokens()
    token = secrets.token_hex(16)
    active_tokens[token] = _time.monotonic() + TOKEN_TTL_SECONDS
    return {"token": token}


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.get("/voices")
async def get_voices(engine: str | None = None, lang: str | None = None) -> dict:
    if engine == "xtts":
        tts = app.state.xtts_tts or app.state.piper_by_lang.get(lang or "ru") or app.state.tts
    elif engine == "edge":
        tts = app.state.edge_tts
    elif engine == "piper":
        tts = app.state.piper_by_lang.get(lang or "ru") or app.state.piper_tts
    else:
        tts = app.state.tts
    return voices_info(tts, lang=lang)


@app.post("/upload_voice")
async def upload_voice(request: Request, file: UploadFile = File(...)):
    origin = request.headers.get("origin", "")
    if origin and not origin.startswith(
        (
            "chrome-extension://",
            "opera-extension://",
            "extension://",
            "moz-extension://",
        )
    ):
        raise HTTPException(403, "Invalid Origin")

    raw = await file.read()
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(413, "Файл больше 10 МБ")

    tmp_in = Path(tempfile.mktemp(suffix=Path(file.filename).suffix or ".bin"))
    tmp_out = Path(tempfile.mktemp(suffix=".wav"))
    tmp_in.write_bytes(raw)

    ffmpeg = (
        str(ffmpeg_bin_path / "ffmpeg.exe")
        if (ffmpeg_bin_path / "ffmpeg.exe").exists()
        else "ffmpeg"
    )
    try:
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-i",
                str(tmp_in),
                "-ar",
                "24000",
                "-ac",
                "1",
                "-sample_fmt",
                "s16",
                "-t",
                "15",
                str(tmp_out),
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
    except subprocess.CalledProcessError as e:
        raise HTTPException(400, f"ffmpeg не смог обработать файл: {e.stderr.decode()[:200]}")
    finally:
        tmp_in.unlink(missing_ok=True)

    with wave.open(str(tmp_out)) as w:
        duration = w.getnframes() / w.getframerate()
    if duration < 3.0:
        tmp_out.unlink(missing_ok=True)
        raise HTTPException(400, "Слишком короткий образец (минимум 3 секунды)")

    voice_id = f"user_{uuid.uuid4().hex[:8]}.wav"
    dest = VOICES_DIR / voice_id
    VOICES_DIR.mkdir(parents=True, exist_ok=True)
    shutil.move(str(tmp_out), str(dest))
    return {"file": voice_id, "label": f"Мой голос ({int(duration)} с)"}


@app.websocket("/ws/translate")
async def ws_translate(ws: WebSocket) -> None:
    # --- проверяем Origin и токен ДО рукопожатия ---
    origin = ws.headers.get("origin", "")
    allowed_prefixes = (
        "chrome-extension://",
        "opera-extension://",
        "extension://",
        "moz-extension://",
        "browser-extension://",
    )
    if origin != "" and not origin.startswith(allowed_prefixes):
        log.warning(f"Отклонено подключение с недопустимым Origin: {origin}")
        await ws.close(code=1008)
        return

    token = ws.query_params.get("token")
    if not _consume_token(token):
        log.warning("Отклонено подключение: неверный или отсутствующий токен.")
        await ws.close(code=1008)
        return

    # --- проверки пройдены, принимаем соединение ---
    await ws.accept()

    channel_param = ws.query_params.get("channel")
    try:
        config = ChannelConfig.for_connection(channel_param)
    except ValueError as exc:
        log.warning("Отклонено подключение: %s", exc)
        await ws.close(code=1008)
        return

    session = SessionFactory.create(ws, app.state, config)
    worker_asr = asyncio.create_task(session.asr_worker())
    worker_trans = asyncio.create_task(session.translation_worker())
    worker_tts = asyncio.create_task(session.tts_worker())
    log.info(
        "Клиент подключён: %s (channel=%s, legacy=%s, session=%s)",
        ws.client,
        session.channel,
        session.legacy,
        session.session_id,
    )

    await session.send(
        {
            "type": "ready",
            "format": session.format,
            "sample_rate": session.buffer.sample_rate,
            "channels": session.buffer.channels,
            "chunk_seconds": session.chunk_seconds,
            "channel": session.channel,
            **voices_info(session.current_tts or session.pipeline._tts, lang=session.lang_tgt),
        }
    )

    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            try:
                await session.handle_message(msg)
            except Exception as exc:
                log.exception("Сбой обработки сообщения")
                await session.send_error(f"Внутренняя ошибка: {exc}")
    except Exception:
        log.exception("Соединение прервано")
    finally:
        session.begin_shutdown()
        worker_asr.cancel()
        worker_trans.cancel()
        worker_tts.cancel()

        try:
            await asyncio.wait_for(
                asyncio.gather(worker_asr, worker_trans, worker_tts, return_exceptions=True),
                timeout=1.5,
            )
        except asyncio.TimeoutError:
            log.warning("[%s] Таймаут ожидания воркеров при закрытии", session.channel)

        if session._warmup_task and not session._warmup_task.done():
            session._warmup_task.cancel()
            try:
                await asyncio.wait_for(session._warmup_task, timeout=0.5)
            except (asyncio.CancelledError, asyncio.TimeoutError):
                pass
            except Exception:
                pass

        try:
            await asyncio.wait_for(session.shutdown(), timeout=1.5)
        except asyncio.TimeoutError:
            log.warning("[%s] Таймаут session.shutdown()", session.channel)

        try:
            await ws.close()
        except Exception:
            pass

        log.info(
            "Клиент отключён: %s (channel=%s, session=%s)",
            ws.client,
            session.channel,
            session.session_id,
        )


if __name__ == "__main__":
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpx2").setLevel(logging.WARNING)

def _start_exit_watchdog(timeout: float = 5.0) -> None:
    def _watch():
        time.sleep(timeout)
        try:
            logging.shutdown()
        finally:
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            except Exception:
                pass
            os._exit(0)
    threading.Thread(target=_watch, name="exit-watchdog", daemon=True).start()


class SyncLinguaServer(uvicorn.Server):
    def handle_exit(self, sig, frame):
        super().handle_exit(sig, frame)
        if not getattr(self, "_watchdog_started", False):
            self._watchdog_started = True
            _start_exit_watchdog(5.0)


if __name__ == "__main__":
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpx2").setLevel(logging.WARNING)

    config = uvicorn.Config(
        app,
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "8000")),
        workers=1,
        timeout_graceful_shutdown=2,
    )
    server = SyncLinguaServer(config)
    try:
        server.run()
    except KeyboardInterrupt:
        pass