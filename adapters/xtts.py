"""TTS-адаптер на базе Coqui XTTS v2: клонирование голоса, выбор образца из voices/."""
import asyncio
import logging
import os
import threading
import wave
import re
from pathlib import Path

import numpy as np
import torch

try:
    from transformers import logging as hf_logging
    hf_logging.set_verbosity_error()
except ImportError:
    pass

from TTS.api import TTS

from .base import TTSAdapter
from .errors import TTSCancelledError

log = logging.getLogger(__name__)

MODEL_NAME = "tts_models/multilingual/multi-dataset/xtts_v2"
OUTPUT_RATE = 24000  # XTTS v2: 24 кГц, моно


class XTTSAdapter(TTSAdapter):
    ENGINE_NAME = "xtts"

    def __init__(self, voices_dir: str | Path, default_voice: str = "reference.wav",
                 device: str = "auto", language: str = "ru",
                 fail_silently: bool = False) -> None:
        self._voices_dir = Path(voices_dir).resolve()
        self._language = language
        self._fail_silently = fail_silently

        self._synth_lock = threading.Lock()
        self._state_lock = threading.Lock()

        # Кэш латентов по нескольким голосам: {Path: (gpt_cond_latent, speaker_embedding)}
        self._latents_cache: dict[Path, tuple] = {}
        self._latents_cache_max = 4

        self._speaker_wav: Path = self._pick_initial_voice(default_voice)

        has_cuda = torch.cuda.is_available()
        if device == "auto":
            device = "cuda" if has_cuda else "cpu"
        elif device == "cuda" and not has_cuda:
            log.warning("XTTS: CUDA недоступна, используется CPU (будет очень медленно)")
            device = "cpu"

        log.info("Загрузка XTTS v2 (device=%s)...", device)
        self._tts = TTS(MODEL_NAME).to(device)
        self._model = self._tts.synthesizer.tts_model

        self._get_latents(self._speaker_wav)
        log.info("XTTS готов, голос: %s", self._speaker_wav.name)

    # ------------------------------------------------------------ голоса
    def _wav_files(self) -> list[Path]:
        if not self._voices_dir.is_dir():
            return []
        return sorted(
            (p for p in self._voices_dir.iterdir()
             if p.is_file() and p.suffix.lower() == ".wav"),
            key=lambda p: p.name.lower())

    def _resolve(self, voice_name: object) -> Path | None:
        if not isinstance(voice_name, str) or Path(voice_name).name != voice_name:
            return None
        if not voice_name.lower().endswith(".wav"):
            return None
        path = self._voices_dir / voice_name
        return path if path.is_file() else None

    def _pick_initial_voice(self, default_voice: str) -> Path:
        path = self._resolve(default_voice)
        if path:
            return path
        available = self._wav_files()
        if not available:
            raise FileNotFoundError(f"В {self._voices_dir} нет ни одного .wav-образца")
        log.warning("Голос %s не найден, использую %s", default_voice, available[0].name)
        return available[0]

    @staticmethod
    def _label(path: Path) -> str:
        if path.stem.lower() == "reference":
            return "По умолчанию"
        name = path.stem.removeprefix("reference_").replace("_", " ").replace("-", " ")
        return name.strip().title() or path.stem

    def list_voices(self) -> list[dict]:
        return [{"file": p.name, "label": self._label(p)} for p in self._wav_files()]

    @property
    def current_voice(self) -> str:
        with self._state_lock:
            return self._speaker_wav.name

    def change_voice(self, voice_name: str) -> bool:
        path = self._resolve(voice_name)
        if path is None:
            log.error("XTTS: образец %r не найден в %s, голос не изменён",
                      voice_name, self._voices_dir)
            return False
        with self._state_lock:
            if path == self._speaker_wav:
                return True
            self._speaker_wav = path
        log.info("XTTS: выбран голос %s", path.name)
        return True

    def _get_latents(self, wav: Path) -> tuple:
        with self._state_lock:
            cached = self._latents_cache.get(wav)
        if cached is not None:
            return cached

        log.info("XTTS: анализ образца %s...", wav.name)
        latents = self._model.get_conditioning_latents(audio_path=[str(wav)])

        with self._state_lock:
            if len(self._latents_cache) >= self._latents_cache_max:
                oldest = next(iter(self._latents_cache))
                self._latents_cache.pop(oldest, None)
            self._latents_cache[wav] = latents
        return latents

    # ------------------------------------------------------------ синтез
    async def synthesize(
        self,
        text: str,
        output_path: Path,
        scale: float = 1.0,
        language: str | None = None,
        voice: str | None = None,
        cancel_event=None,
    ) -> Path:
        return await asyncio.to_thread(
            self._synthesize_sync, text, output_path, scale, language, voice, cancel_event
        )

    def _synthesize_sync(
        self,
        text: str,
        output_path: Path,
        scale: float = 1.0,
        language: str | None = None,
        voice: str | None = None,
        cancel_event=None,
    ) -> Path:
        output_path = Path(output_path)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_wav: Path | None = None
        target_lang = language or self._language

        if cancel_event and cancel_event.is_set():
            raise TTSCancelledError("Синтез отменён")

        try:
            if not text.strip():
                raise ValueError("Пустой текст для синтеза")

            calculated_speed = 1.1 / scale if scale > 0 else 1.1
            speed = min(1.25, round(calculated_speed, 2))

            sample_override = self._resolve(voice) if voice else None
            if voice and sample_override is None:
                log.warning("XTTS: голос %r не найден, использую текущий", voice)

            with self._synth_lock:
                with self._state_lock:
                    sample = sample_override or self._speaker_wav
                gpt_cond_latent, speaker_embedding = self._get_latents(sample)

                if cancel_event and cancel_event.is_set():
                    raise TTSCancelledError("Синтез отменён")

                clean_text = text.strip()
                clean_text = re.sub(r'([.,!?;])\1+', r'\1', clean_text)
                clean_text = re.sub(r'\s+', ' ', clean_text).strip()
                if not clean_text:
                    return output_path

                word_count = len(text.split())
                max_gen_tokens = max(min(word_count * 50, 500), 150)

                out = self._model.inference(
                    text=clean_text,
                    language=target_lang,
                    gpt_cond_latent=gpt_cond_latent,
                    speaker_embedding=speaker_embedding,
                    speed=speed,
                    enable_text_splitting=True,
                    temperature=0.3,
                    repetition_penalty=10.0,
                    top_p=0.7,
                    top_k=30,
                    max_new_tokens=max_gen_tokens,
                    length_penalty=0.8
                )

                if cancel_event and cancel_event.is_set():
                    raise TTSCancelledError("Синтез отменён")

                wav_data = out["wav"]
                if isinstance(wav_data, torch.Tensor):
                    wav_data = wav_data.cpu().numpy()
                wav_data = self.trim_trailing_silence(wav_data, sr=OUTPUT_RATE)

            tmp_wav = output_path.with_suffix(".tmp.wav")
            self._write_wav(tmp_wav, wav_data)
            os.replace(tmp_wav, output_path)
            tmp_wav = None
            return output_path

        except TTSCancelledError:
            raise
        except Exception:
            log.exception("XTTS: ошибка синтеза")
            if not self._fail_silently:
                raise
            self._write_silence(output_path)
            return output_path
        finally:
            if tmp_wav is not None:
                tmp_wav.unlink(missing_ok=True)

    def trim_trailing_silence(self, wav: np.ndarray, sr: int = 24000,
                           threshold_db: float = -40, window_ms: int = 25, margin_ms: int = 50) -> np.ndarray:
        wav_np = wav.squeeze() if wav.ndim > 1 else wav
        window = int(sr * window_ms / 1000)
        margin = int(sr * margin_ms / 1000)
        threshold = 10 ** (threshold_db / 20)

        for i in range(len(wav_np) - window, 0, -window):
            rms = np.sqrt(np.mean(wav_np[i:i + window] ** 2))
            if rms > threshold:
                end = min(i + window + margin, len(wav_np))
                return wav_np[:end]
        return wav_np

    @staticmethod
    def _write_wav(path: Path, samples) -> None:
        arr = torch.as_tensor(samples).detach().cpu().numpy().squeeze()
        pcm = (np.clip(arr, -1.0, 1.0) * 32767).astype("<i2")
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(OUTPUT_RATE)
            w.writeframes(pcm.tobytes())

    @staticmethod
    def _write_silence(path: Path, seconds: float = 0.3) -> None:
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(OUTPUT_RATE)
            w.writeframes(b"\x00\x00" * int(OUTPUT_RATE * seconds))