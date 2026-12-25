import logging
from pathlib import Path
from adapters import ASRAdapter, TranslationAdapter, TTSAdapter

log = logging.getLogger(__name__)


class TranslationPipeline:
    def __init__(self, asr: ASRAdapter, translator: TranslationAdapter, tts: TTSAdapter) -> None:
        self._asr = asr
        self._translator = translator
        self._tts = tts

    def run(
        self,
        input_path: Path,
        output_path: Path | None = None,
        save_text: bool = False,
        subtitle_only: bool = False,
        lang_src: str | None = None,
        lang_tgt: str | None = None,
    ) -> tuple[Path | None, str]:
        if output_path is None:
            suffix = f"_{lang_tgt}" if lang_tgt else "_translated"
            output_path = input_path.with_name(f"{input_path.stem}{suffix}.wav")

        if lang_src:
            segments = self._asr.transcribe(input_path, lang_src)
        else:
            segments = self._asr.transcribe(input_path)

        if not segments:
            raise RuntimeError("Речь в файле не обнаружена.")
        source_text = " ".join(s.text for s in segments)

        translated = self._translator.translate(source_text)

        if subtitle_only:
            return None, translated

        if len(translated.strip()) < 3:
            log.info("Пропуск озвучки для слишком короткой фразы: %r", translated)
            return None, translated

        result = self._tts.synthesize(translated, output_path)
        if save_text:
            src_suffix = lang_src or "src"
            tgt_suffix = lang_tgt or "tgt"
            input_path.with_name(f"{input_path.stem}_{src_suffix}.txt").write_text(
                source_text, encoding="utf-8"
            )
            input_path.with_name(f"{input_path.stem}_{tgt_suffix}.txt").write_text(
                translated, encoding="utf-8"
            )

        return result, translated

    def take_pending_message(self) -> dict | None:
        """Возвращает отложенное сообщение от переводчика (например, о переходе на Fallback)."""
        adapter = self._translator
        return adapter.take_pending_message() if hasattr(adapter, "take_pending_message") else None