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
from urllib.parse import urlparse
from adapters.openai_translation import OpenAITranslationAdapter, TranslationError
from adapters.fallback_translation import FallbackTranslationAdapter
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
import logging

try:
    from transformers import logging as hf_logging
    hf_logging.set_verbosity_error()
except ImportError:
    pass # В Lite-версии (без XTTS) библиотеки transformers нет, и это нормально

from fastapi import UploadFile, File, Request, HTTPException

# Приветственное сообщение с донатом
print("=" * 60)
print("SyncLingua Server v1.9.0")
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
ffmpeg_bin_path = Path(sys.executable).parent / "bin" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent / "bin"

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
from adapters.ollama_translation import OllamaTranslationAdapter

log = logging.getLogger("server")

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

def build_edge_tts():
    from adapters.edge_tts import EdgeTTSAdapter
    return EdgeTTSAdapter()

def build_piper_tts():
    from adapters.tts import PiperTTSAdapter
    return PiperTTSAdapter(voice_type="male_1")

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
    piper = build_piper_tts()
    return asr, piper



def translate_pcm(pipeline, pcm, sample_rate, channels, subtitle_only: bool) -> tuple[bytes | None, str]:
    with tempfile.TemporaryDirectory(prefix="rt_translate_") as tmp:
        wav_in_path = Path(tmp) / "chunk.wav"
        wav_out_path = Path(tmp) / "chunk_ru.wav"

        with wave.open(str(wav_in_path), "wb") as w:
            w.setnchannels(channels)
            w.setsampwidth(SAMPLE_WIDTH)
            w.setframerate(sample_rate)
            w.writeframes(pcm)

        # Получаем и файл, и текст
        _, translated_text = pipeline.run(wav_in_path, wav_out_path, subtitle_only=subtitle_only) # <--- Убрана лишняя скобка
        
        # Если режим только субтитров, файл не создается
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
            noise_floor = max(150, np.percentile(rms, 10)) # Адаптивный порог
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

class SentenceJoiner:
    def __init__(self, max_chunks=2, max_words=18):
        self.parts, self.t0, self.t1 = [], None, None
        self.max_chunks, self.max_words = max_chunks, max_words

    def push(self, start, end, text):
        text = text.strip()
        if not text:
            return None

        # Никакой дедупликации по тексту, только накопление
        if not self.parts:
            self.t0 = start
        self.parts.append(text)
        self.t1 = end
        
        joined = " ".join(self.parts)
        # Если накопили много слов или предложение закончилось — отдаем
        if (_END.search(joined) or len(self.parts) >= self.max_chunks
                or len(joined.split()) >= self.max_words):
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
    def __init__(self, ws, pipeline, executor, warmup_executor, piper_tts, edge_tts, xtts_tts=None) -> None:
        self.warmup_executor = warmup_executor # <-- ДОБАВИТЬ
        self._warmup_task = None # <-- ДОБАВИТЬ
        self._tr_disabled = False        
        self.ws = ws
        self.pipeline = pipeline
        self.executor = executor
        self.lang_src = "en" # Язык оригинала (по умолчанию английский)
        self.lang_tgt = "ru" # Язык перевода (по умолчанию русский)        
        self.format = "pcm16"
        self.buffer = AudioBuffer(DEFAULT_SAMPLE_RATE, 1)
        self.asr_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.trans_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.tts_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
        self.seq = 0
        self._send_lock = asyncio.Lock()
        self.chunk_seconds = CHUNK_SECONDS
        self.subtitle_only = False
        self.srt_data = []
        self.glossary = ""
        self.joiner = SentenceJoiner()
        self.context_history = []  # Здесь будем хранить последние фразы
        self.piper_tts = piper_tts
        self.edge_tts = edge_tts    
        self.xtts_tts = xtts_tts
        self._loading_xtts = False
        self.tts_engine = "piper"
        self.current_tts = pipeline._tts  # это Piper по умолчанию
        # --- ПРЕДОХРАНИТЕЛЬ ДЛЯ EDGE TTS ---
        self.edge_failures = 0
        self.edge_cooldown_until = 0.0
        self.lang_src = "en"
        self.lang_tgt = "ru"
        self.current_translation_config = {"mode": "local"}         
        # ------------------------------------

    async def send(self, payload: dict) -> None:
        async with self._send_lock:
            try:
                await self.ws.send_json(payload)
            except Exception as exc:
                log.warning("Не удалось отправить клиенту: %s", exc)

    async def send_error(self, message: str, seq: int | None = None) -> None:
        log.error("Ошибка (seq=%s): %s", seq, message)
        await self.send({"type": "error", "seq": seq, "message": message})

    async def _on_set_voice(self, voice: object) -> None:
        tts = self.current_tts
        if not hasattr(tts, "change_voice"):
            await self.send_error("Текущий TTS-движок не поддерживает смену голоса")
            return
        if not isinstance(voice, str):
            await self.send_error("Не указано имя голоса")
            return
        if tts.change_voice(voice):
            await self.send({"type": "voice_changed", "voice": tts.current_voice})
        else:
            await self.send_error(f"Голос не найден: {voice}")
    
    async def _on_set_translation(self, data: dict) -> None:
        self.current_translation_config = data
        verify_ssl = data.get("verify_ssl", True)
        auto_fallback = data.get("auto_fallback", False)
        
        if self._warmup_task and not self._warmup_task.done():
            self._warmup_task.cancel()
            self._warmup_task = None

        try:
            mode = data.get("mode", "local")
            old_translator = self.pipeline._translator
            self._tr_disabled = False

            if mode == "cloud":
                base_url = data.get("base_url", "").strip()
                api_key = data.get("api_key", "").strip()
                model = data.get("model", "").strip()
                
                if not api_key or not model or not base_url:
                    raise ValueError("Для облака укажите URL, ключ и модель")
                
                u = urlparse(base_url)
                is_local = u.hostname in ("127.0.0.1", "localhost", "::1")
                if not (u.scheme == "https" or (u.scheme == "http" and is_local)):
                    raise ValueError("Для облака нужен https:// (безопасное соединение)")
                
                cloud = OpenAITranslationAdapter(
                    source=self.lang_src, target=self.lang_tgt, model=model, base_url=base_url, api_key=api_key,
                    verify_ssl=verify_ssl,
                    soft_timeout=(3.0, 6.0)  # <--- УВЕЛИЧИВАЕМ ТАЙМАУТ
                )
                
                if auto_fallback:
                    local = OpenAITranslationAdapter(
                        source=self.lang_src, target=self.lang_tgt, model=OLLAMA_MODEL, 
                        base_url="http://127.0.0.1:11434/v1", api_key="ollama"
                    )
                    self.pipeline._translator = FallbackTranslationAdapter(cloud, local)
                    log.info("Режим: ОБЛАКО + FALLBACK. Модель=%s, URL=%s", model, base_url)
                else:
                    self.pipeline._translator = cloud
                    log.info("Режим: ОБЛАКО. Модель=%s, URL=%s", model, base_url)
                                # Запускаем фоновый прогрев для облака
                if not self._warmup_task or self._warmup_task.done():
                    async def _do_warmup():
                        loop = asyncio.get_running_loop()
                        try:
                            await loop.run_in_executor(self.warmup_executor, self.pipeline._translator.warmup)
                        except Exception as e:
                            log.warning("Ошибка в задаче прогрева: %s", e)
    
                    self._warmup_task = asyncio.create_task(_do_warmup())
                    log.info("Задача прогрева облака запущена.")

            else:
                self.pipeline._translator = OpenAITranslationAdapter(
                    source=self.lang_src, target=self.lang_tgt, model=OLLAMA_MODEL, 
                    base_url="http://127.0.0.1:11434/v1", api_key="ollama"
                )
                log.info("Режим: ЛОКАЛЬНО. Модель=%s, URL=http://127.0.0.1:11434/v1", OLLAMA_MODEL)
                
                if not self._warmup_task or self._warmup_task.done():
                    async def _do_warmup():
                        loop = asyncio.get_running_loop()
                        try:
                            await loop.run_in_executor(self.warmup_executor, self.pipeline._translator.warmup)
                        except Exception as e:
                            log.warning("Ошибка в задаче прогрева: %s", e)
                    
                    self._warmup_task = asyncio.create_task(_do_warmup())
                    self._warmup_task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
                    log.info("Задача прогрева запущена в фоновом режиме.")
            
            if hasattr(old_translator, "close"):
                # Даем 10 секунд, чтобы текущие запросы завершились, и только потом закрываем
                asyncio.get_running_loop().call_later(10.0, old_translator.close)
                
            await self.send({"type": "info", "message": "Настройки перевода применены"})
        except Exception as e:
            await self.send_error(f"Ошибка смены перевода: {e}")
            
    async def handle_message(self, msg: dict) -> None:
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
            self.subtitle_only = data.get("value", False)
            log.info("Режим 'Только субтитры': %s", self.subtitle_only)
            await self.send({"type": "info", "message": f"Subtitle only: {self.subtitle_only}"})
            
        elif mtype in ("set-voice", "set-xtts-voice"):
            await self._on_set_voice(data.get("voice"))
            
        elif mtype == "set-tts-engine":
            # ===== НАЧАЛО НОВОГО БЛОКА =====
            engine = data.get("engine", "piper")
            voice = data.get("voice")
            
            if engine == "edge":
                self.tts_engine = "edge"
                self.current_tts = self.edge_tts
                if voice:
                    self.current_tts.change_voice(voice)
            
            elif engine == "xtts":
                # ЛЕНИВАЯ ЗАГРУЗКА XTTS
                if not self.xtts_tts:
                    if self._loading_xtts:
                        await self.send_error("XTTS уже загружается, подождите...")
                        return
                    
                    self._loading_xtts = True
                    await self.send({"type": "info", "message": "Первый запуск XTTS. Загрузка модели в память (около 20 секунд)..."})
                    
                    try:
                        loop = asyncio.get_running_loop()
                        # Загружаем в фоне, чтобы не блокировать веб-сокет
                        new_xtts = await loop.run_in_executor(self.executor, build_xtts_tts)
                        self.xtts_tts = new_xtts
                        app.state.xtts_tts = new_xtts # Обновляем глобальное состояние
                        log.info("XTTS успешно загружен на лету!")
                    except Exception as e:
                        log.error("Ошибка ленивой загрузки XTTS: %s", e)
                        await self.send_error(f"Не удалось загрузить XTTS: {e}")
                        return
                    finally:
                        self._loading_xtts = False

                self.tts_engine = "xtts"
                self.current_tts = self.xtts_tts
                if voice:
                    self.current_tts.change_voice(voice)
            
            else:
                self.tts_engine = "piper"
                self.current_tts = self.piper_tts
                if voice:
                    self.current_tts.change_voice(voice)
                    
            await self.send({"type": "info", "message": f"TTS engine set to {engine}"})
            # ===== КОНЕЦ НОВОГО БЛОКА =====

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
            mode = data.get("mode", "en-ru")
            if mode == "ru-en":
                self.lang_src = "ru"
                self.lang_tgt = "en"
            else:
                self.lang_src = "en"
                self.lang_tgt = "ru"
            
            log.info("Режим языка изменен: %s -> %s", self.lang_src, self.lang_tgt)
            
            # Пересоздаем переводчик с новыми языками
            try:
                old_translator = self.pipeline._translator
                cfg = self.current_translation_config
                
                if cfg.get("mode") == "cloud":
                    cloud = OpenAITranslationAdapter(
                        source=self.lang_src, target=self.lang_tgt, 
                        model=cfg.get("model"), base_url=cfg.get("base_url"), 
                        api_key=cfg.get("api_key"), verify_ssl=cfg.get("verify_ssl", True),
                        soft_timeout=(3.0, 6.0)
                    )
                    if cfg.get("auto_fallback"):
                        local = OpenAITranslationAdapter(
                            source=self.lang_src, target=self.lang_tgt, model=OLLAMA_MODEL, 
                            base_url="http://127.0.0.1:11434/v1", api_key="ollama"
                        )
                        self.pipeline._translator = FallbackTranslationAdapter(cloud, local)
                    else:
                        self.pipeline._translator = cloud
                else:
                    self.pipeline._translator = OpenAITranslationAdapter(
                        source=self.lang_src, target=self.lang_tgt, model=OLLAMA_MODEL, 
                        base_url="http://127.0.0.1:11434/v1", api_key="ollama"
                    )
                
                # Закрываем старый переводчик в фоне
                if hasattr(old_translator, "close"):
                    asyncio.get_running_loop().call_later(10.0, old_translator.close)
                
                await self.send({"type": "info", "message": f"Режим языка изменен на {mode}"})
            except Exception as e:
                await self.send_error(f"Ошибка смены языка: {e}")        
        elif mtype == "set-glossary":
            self.glossary = data.get("glossary", "").strip()
            log.info("Глоссарий обновлен (символов: %d)", len(self.glossary))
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
        if not raw:
            return
        try:
            if self.format == "wav":
                self.buffer.append_wav(raw)
            else:
                self.buffer.append_pcm(raw)
        except ValueError as exc:
            await self.send_error(str(exc))
            return

        # Ищем паузу для нарезки
        res = self.buffer.take_at_pause(self.chunk_seconds, self.chunk_seconds + 3.0)
        if res:
            start_sec, pcm = res
            self.seq += 1
            job = (self.seq, start_sec, pcm, self.buffer.sample_rate, self.buffer.channels)
            if not self.asr_queue.full():
                self.asr_queue.put_nowait(job)
            else:
                log.warning("Очередь ASR переполнена. Сбрасываем очередь для догона.")
                # Очищаем очередь
                while not self.asr_queue.empty():
                    try:
                        self.asr_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                # Кладем самый свежий чанк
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
            log.warning("Очередь ASR переполнена, чанк seq=%d потерян", self.seq)

    # async def worker(self) -> None:
        # loop = asyncio.get_running_loop()
        # last_error = None
        # last_error_time = 0.0
        
        # while True:
            # seq, pcm, rate, channels = await self.queue.get()
            # try:
                # if self._tr_disabled:
                    # continue
                    
                # wav_bytes, text = await loop.run_in_executor(
                    # self.executor, translate_pcm, self.pipeline, pcm, rate, channels, self.subtitle_only)

                # # Проверяем, не хочет ли переводчик сообщить что-то клиенту
                # pending = self.pipeline.take_pending_message()
                # if pending:
                    # await self.send(pending)
                    
                # # ПРОВЕРКА НА РЕЖИМ СУБТИТРОВ
                # # Если wav_bytes None (режим субтитров) ИЛИ пустой (короткая фраза) - шлем текст
                # if wav_bytes is None or wav_bytes == b"": 
                    # await self.send({"type": "subtitle", "seq": seq, "text": text})
                # elif wav_bytes:
                    # payload = base64.b64encode(wav_bytes).decode("ascii")
                    # await self.send({"type": "audio", "seq": seq, "format": "wav", "data": payload, "text": text})
                # else:
                    # await self.send({"type": "no_speech", "seq": seq})
                    
            # except RuntimeError as exc:
                # if NO_SPEECH_MARKER in str(exc):
                    # await self.send({"type": "no_speech", "seq": seq})
                # else:
                    # await self.send_error(f"Ошибка обработки: {exc}", seq)
            # except TranslationError as exc:
                # log.warning("Ошибка перевода: %s", exc)
                # if exc.fatal:
                    # self._tr_disabled = True
                    # await self.send({"type": "error", "seq": seq, "message": str(exc), "fatal": True})
                # else:
                    # now = time.monotonic()
                    # if str(exc) != last_error or (now - last_error_time) > 15:
                        # last_error = str(exc)
                        # last_error_time = now
                        # await self.send({"type": "error", "seq": seq, "message": str(exc), "fatal": False})
                    # else:
                        # await self.send({"type": "no_speech", "seq": seq})
            # except Exception as exc:
                # log.exception("Ошибка пайплайна")
                # await self.send_error(f"Ошибка обработки: {exc}", seq)
            # finally:
                # self.queue.task_done()

    async def asr_worker(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            seq, start_sec, pcm, rate, channels = await self.asr_queue.get()
            try:
                with tempfile.TemporaryDirectory(prefix="rt_asr_") as tmp:
                    wav_path = Path(tmp) / "chunk.wav"
                    with wave.open(str(wav_path), "wb") as w:
                        w.setnchannels(channels)
                        w.setsampwidth(SAMPLE_WIDTH)
                        w.setframerate(rate)
                        w.writeframes(pcm)
                
                    segments = await loop.run_in_executor(self.executor, self.pipeline._asr.transcribe, wav_path, self.lang_src)
                
                    # Вычисляем реальное время окончания куска
                    end_sec = start_sec + (len(pcm) / (rate * channels * SAMPLE_WIDTH))

                    if not segments:
                        # Если речь не найдена, сбрасываем накопленное в joiner
                        flushed = self.joiner.flush()
                        if flushed:
                            t0, t1, text = flushed
                            await self.trans_queue.put((seq, t0, t1, text))
                        else:
                            await self.send({"type": "no_speech", "seq": seq})
                        continue
                    
                    source_text = " ".join(s.text for s in segments)
                    if len(source_text.strip()) < 2:
                        await self.send({"type": "no_speech", "seq": seq})
                        continue
                    
                        # Пытаемся склеить предложение
                    joined = self.joiner.push(start_sec, end_sec, source_text)
                    if joined:
                        t0, t1, text = joined
                        await self.trans_queue.put((seq, t0, t1, text))
            except Exception as e:
                log.error("Ошибка ASR: %s", e)
            finally:
                self.asr_queue.task_done()

    async def translation_worker(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            seq, start_sec, end_sec, source_text = await self.trans_queue.get() # <-- ОБНОВЛЕНО
            try:
                if self._tr_disabled:
                    continue
                
                context_str = ""
                if self.context_history:
                    context_str = "Предыдущий контекст (для связности):\n" + "\n".join(self.context_history[-2:]) + "\n\n"
    
                # ОДИН вызов перевода (убедись, что нет второго)
                translated = await loop.run_in_executor(
                    self.executor, self.pipeline._translator.translate, source_text, context_str, self.glossary
                )
                
                pending = self.pipeline.take_pending_message()
                if pending:
                    await self.send(pending)
                    
                self.context_history.append(source_text)
                if len(self.context_history) > 5:
                    self.context_history.pop(0)
                    
                # Передаем время дальше в TTS
                await self.tts_queue.put((seq, start_sec, end_sec, source_text, translated)) # <-- ОБНОВЛЕНО
            except TranslationError as exc:
                log.warning("Ошибка перевода: %s", exc)
                await self.send_error(f"Ошибка перевода: {exc}", seq)
            except Exception as e:
                log.error("Ошибка перевода: %s", e)
            finally:
                self.trans_queue.task_done()

    async def tts_worker(self) -> None:
        while True:
            seq, start_sec, end_sec, source_text, translated_text = await self.tts_queue.get()
            out_path = None # <--- ДОБАВИТЬ
            try:
                self.srt_data.append((start_sec, end_sec, translated_text))
            
                if self.subtitle_only or len(translated_text.strip()) < 3:
                    await self.send({"type": "subtitle", "seq": seq, "text": translated_text, "original": source_text})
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
                
                # Проверяем, не включен ли кулдаун для Edge
                use_edge = self.tts_engine == "edge"
                if use_edge and time.monotonic() < self.edge_cooldown_until:
                    log.info("Edge TTS на кулдауне. Используем Piper.")
                    use_edge = False

                use_xtts = self.tts_engine == "xtts" and self.xtts_tts
                if use_xtts:
                    try:
                        out_path = out_path.with_suffix(".wav")
                        audio_format = "wav"
                        await self.xtts_tts.synthesize(translated_text, out_path, scale, language=self.lang_tgt)
                    except Exception as e:
                        log.warning("XTTS упал: %s. Fallback на Piper.", e)
                        await self.piper_tts.synthesize(translated_text, out_path, scale)
                elif use_edge:
                    try:
                        out_path = out_path.with_suffix(".mp3")
                        audio_format = "mp3"
                        await self.edge_tts.synthesize(translated_text, out_path)
                    
                        # Успех! Сбрасываем счетчик ошибок
                        self.edge_failures = 0 
                    
                    except Exception as e:
                        log.warning("Ошибка Edge TTS: %s. Переключаемся на Piper.", e)
                        self.edge_failures += 1
                    
                        # Если 3 ошибки подряд — включаем кулдаун на 30 секунд
                        if self.edge_failures >= 3:
                            self.edge_cooldown_until = time.monotonic() + 30.0
                            log.warning("Edge TTS упал 3 раза подряд. Отключаем его на 30 секунд.")
                            await self.send({"type": "info", "message": "Облачная озвучка временно недоступна (лимит Microsoft). Работаем локально."})
                    
                        # Fallback на Piper
                        audio_format = "wav"
                        out_path = out_path.with_suffix(".wav")
                        await self.piper_tts.synthesize(translated_text, out_path, scale)
                else:
                    # Обычный Piper
                    out_path = out_path.with_suffix(".wav")
                    audio_format = "wav"
                    await self.piper_tts.synthesize(translated_text, out_path, scale)
                
                if out_path.exists():
                    audio_bytes = out_path.read_bytes()
                    payload = base64.b64encode(audio_bytes).decode("ascii")
                    await self.send({"type": "audio", "seq": seq, "format": audio_format, "data": payload, "text": translated_text, "original": source_text})
                
            except Exception as e:
                log.error("Глобальная ошибка TTS: %s", e)
            finally:
                # Удаляем файл руками, если он был создан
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
                f"({done / 1e9:.2f} / {total / 1e9:.2f} ГБ)")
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

    log.warning("Ollama: модель %s не найдена, начинаю загрузку (это может занять время)...", model)
    try:
        _pull_with_progress(ollama.Client(host=host, timeout=None), model)
    except ollama.ResponseError as exc:
        raise OllamaSetupError(
            f"Не удалось скачать модель {model}: {exc}\n"
            "Проверьте интернет-соединение и название модели.") from exc
    except (ConnectionError, httpx.HTTPError) as exc:
        raise OllamaSetupError(f"Соединение с Ollama прервалось во время загрузки: {exc}") from exc

    if model not in _installed_models(ollama.Client(host=host, timeout=5)):
        raise OllamaSetupError(f"Модель {model} не появилась в списке после загрузки.")
    log.info("Ollama: модель %s готова", model)

# ---------------------------------------------------------------- приложение
def handle_exception(loop, context):
    msg = context.get("exception", context["message"])
    # Игнорируем ошибку обрыва соединения при закрытии вкладки
    if "ConnectionResetError" in str(msg) or "WinError 10054" in str(msg):
        return
    loop.default_exception_handler(context)

@asynccontextmanager
async def lifespan(app: FastAPI):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(handle_exception)

    # Делаем проверку Ollama НЕОБЯЗАТЕЛЬНОЙ
    try:
        await loop.run_in_executor(None, init_ollama)
    except OllamaSetupError as exc:
        log.warning("Ollama не запущена (это нормально, если вы используете облачный режим).")
        log.warning("Детали: %s", exc)

    executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="pipeline")
    warmup_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="warmup") # <-- ДОБАВИТЬ
    log.info("Загрузка моделей...")
    app.state.asr, app.state.piper_tts = await loop.run_in_executor(executor, build_shared_models)
    app.state.edge_tts = await loop.run_in_executor(executor, build_edge_tts)
    
    if TTS_ENGINE == "xtts":
        try:
            app.state.xtts_tts = await loop.run_in_executor(executor, build_xtts_tts)
            app.state.tts = app.state.xtts_tts
            log.info("XTTS загружен и выбран основным движком")
        except Exception as e:
            log.error("Не удалось загрузить XTTS: %s. Откат на Piper.", e)
            app.state.xtts_tts = None
            app.state.tts = app.state.piper_tts
    else:
        app.state.xtts_tts = None
        app.state.tts = app.state.piper_tts  # по умолчанию
    app.state.executor = executor
    app.state.warmup_executor = warmup_executor # <-- ДОБАВИТЬ
    log.info("Сервер готов")
    yield
    executor.shutdown(wait=False, cancel_futures=True)

def voices_info(tts_adapter) -> dict:
    if hasattr(tts_adapter, "list_voices"):
        engine = getattr(tts_adapter, "ENGINE_NAME", TTS_ENGINE)
        return {"engine": engine, "voices": tts_adapter.list_voices(),
                "voice": tts_adapter.current_voice}
    return {"engine": "piper", "voices": [], "voice": None}

    
app = FastAPI(title="Realtime audio translator", lifespan=lifespan)

# Хранилище активных токенов (в памяти)
active_tokens = set()

@app.get("/auth")
async def get_auth_token(request: Request):
    origin = request.headers.get("origin", "")
    allowed_prefixes = (
        "chrome-extension://", "opera-extension://", "extension://", 
        "moz-extension://", "browser-extension://"
    )
    if origin != "" and not origin.startswith(allowed_prefixes):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    
    token = secrets.token_hex(16)
    active_tokens.add(token)
    return {"token": token}

@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}

@app.get("/voices")
async def get_voices(engine: str | None = None) -> dict:
    tts = app.state.xtts_tts if engine == "xtts" and app.state.xtts_tts else app.state.tts
    return voices_info(tts)

@app.post("/upload_voice")
async def upload_voice(request: Request, file: UploadFile = File(...)):
    origin = request.headers.get("origin", "")
    if origin and not origin.startswith(("chrome-extension://", "opera-extension://", "extension://", "moz-extension://")):
        raise HTTPException(403, "Invalid Origin")

    raw = await file.read()
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(413, "Файл больше 10 МБ")

    tmp_in = Path(tempfile.mktemp(suffix=Path(file.filename).suffix or ".bin"))
    tmp_out = Path(tempfile.mktemp(suffix=".wav"))
    tmp_in.write_bytes(raw)

    ffmpeg = str(ffmpeg_bin_path / "ffmpeg.exe") if (ffmpeg_bin_path / "ffmpeg.exe").exists() else "ffmpeg"
    try:
        subprocess.run([
            ffmpeg, "-y", "-i", str(tmp_in),
            "-ar", "24000", "-ac", "1", "-sample_fmt", "s16",
            "-t", "15",  # жёсткое ограничение 15 секунд
            str(tmp_out)
        ], check=True, capture_output=True, timeout=30)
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
    await ws.accept()
        
    # --- ЗАЩИТА ТОКЕНОМ ---
    token = ws.query_params.get("token")
    if not token or token not in active_tokens:
        log.warning("Отклонено подключение: неверный или отсутствующий токен.")
        await ws.close(code=1008)
        return
    active_tokens.remove(token) # Токен одноразовый
    # -----------------------

    origin = ws.headers.get("origin", "")
    # Разрешаем наши расширения во всех браузерах (Chrome, Opera, Edge, Yandex, Firefox, Brave)
    allowed_prefixes = (
        "chrome-extension://", 
        "opera-extension://", 
        "extension://", 
        "moz-extension://", 
        "browser-extension://"
    )
    # Также разрешаем пустой origin для тестов через curl/python-скрипты
    if origin != "" and not origin.startswith(allowed_prefixes):
        log.warning(f"Отклонено подключение с недопустимым Origin: {origin}")
        await ws.close(code=1008) # 1008 = Policy Violation
        return    
    # ИЗОЛИРОВАННЫЙ ПЕРЕВОДЧИК ДЛЯ КАЖДОЙ СЕССИИ
    local_translator = OpenAITranslationAdapter(
        source="en", target="ru", model=OLLAMA_MODEL, 
        base_url="http://127.0.0.1:11434/v1", api_key="ollama"
    )
    session_pipeline = TranslationPipeline(
        asr=app.state.asr, translator=local_translator, tts=app.state.tts
    )
    
    session = Session(
        ws, session_pipeline, app.state.executor, app.state.warmup_executor,
        app.state.piper_tts, app.state.edge_tts, app.state.xtts_tts
    )
    worker_asr = asyncio.create_task(session.asr_worker())
    worker_trans = asyncio.create_task(session.translation_worker())
    worker_tts = asyncio.create_task(session.tts_worker())
    log.info("Клиент подключён: %s", ws.client)

    await session.send({
        "type": "ready", "format": session.format,
        "sample_rate": session.buffer.sample_rate,
        "channels": session.buffer.channels, "chunk_seconds": session.chunk_seconds,
        **voices_info(session_pipeline._tts)
    })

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
        worker_asr.cancel()
        worker_trans.cancel()
        worker_tts.cancel()
        if session._warmup_task:
            session._warmup_task.cancel() # <-- ДОБАВИТЬ
        log.info("Клиент отключён: %s", ws.client)

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        datefmt="%H:%M:%S")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    uvicorn.run(app, host=os.getenv("HOST", "127.0.0.1"),
                port=int(os.getenv("PORT", "8000")), workers=1)