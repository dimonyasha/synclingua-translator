class TTSError(RuntimeError):
    pass


class TTSLanguageUnsupportedError(TTSError):
    pass


class TTSRateLimitError(TTSError):
    pass


class TTSCancelledError(TTSError):
    pass