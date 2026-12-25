import asyncio
import heapq
import logging
import os
import threading
import weakref
import concurrent.futures.thread as _cft
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

log = logging.getLogger("resources")


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default

class DaemonThreadPoolExecutor(ThreadPoolExecutor):
    """ThreadPoolExecutor с daemon-потоками: не блокирует выход интерпретатора
    и не заставляет loop.shutdown_default_executor() ждать долгий инференс."""

    def _adjust_thread_count(self):
        # копия логики ThreadPoolExecutor, но daemon=True и без _threads_queues
        if self._idle_semaphore.acquire(timeout=0):
            return

        def weakref_cb(_, q=self._work_queue):
            q.put(None)

        num_threads = len(self._threads)
        if num_threads < self._max_workers:
            thread_name = "%s_%d" % (self._thread_name_prefix or self, num_threads)
            t = threading.Thread(
                name=thread_name,
                target=_cft._worker,
                args=(
                    weakref.ref(self, weakref_cb),
                    self._work_queue,
                    self._initializer,
                    self._initargs,
                ),
                daemon=True,
            )
            t.start()
            self._threads.add(t)
            # намеренно не добавляем в _threads_queues

    def shutdown(self, wait=True, *, cancel_futures=False):
        # даже при wait=True не ждём текущий инференс
        return super().shutdown(wait=False, cancel_futures=cancel_futures)

class PriorityLimiter:
    """Асинхронный семафор с приоритетной очередью ожидания.

    priority: меньшее значение = выше приоритет (0 = high, 1 = normal).
    """

    def __init__(self, limit: int, name: str = "limiter") -> None:
        self._limit = max(1, int(limit))
        self._name = name
        self._active = 0
        self._waiters: list[tuple[int, int, asyncio.Future]] = []
        self._seq = 0
        self._lock = asyncio.Lock()

    @property
    def active(self) -> int:
        return self._active

    @property
    def waiting(self) -> int:
        return len(self._waiters)

    def _cleanup_waiters(self) -> None:
        if self._waiters:
            self._waiters = [w for w in self._waiters if not w[2].done()]
            heapq.heapify(self._waiters)

    async def acquire(self, priority: int = 1) -> None:
        async with self._lock:
            self._cleanup_waiters()
            if self._active < self._limit and not self._waiters:
                self._active += 1
                return
            fut = asyncio.get_running_loop().create_future()
            self._seq += 1
            heapq.heappush(self._waiters, (priority, self._seq, fut))

        try:
            await fut
        except BaseException:
            async with self._lock:
                if not fut.done():
                    self._waiters = [w for w in self._waiters if w[2] is not fut]
                    heapq.heapify(self._waiters)
                else:
                    if not fut.cancelled() and fut.exception() is None:
                        # слот уже был передан нам -> возвращаем
                        self._release_locked()
            raise

    def _release_locked(self) -> None:
        self._cleanup_waiters()
        while self._waiters:
            prio, seq, fut = heapq.heappop(self._waiters)
            if fut.done():
                continue
            if not fut.cancelled():
                fut.set_result(True)
                return
        self._active = max(0, self._active - 1)

    async def release(self) -> None:
        async with self._lock:
            self._release_locked()

    @asynccontextmanager
    async def slot(self, priority: int = 1):
        await self.acquire(priority)
        try:
            yield
        finally:
            await self.release()


class ResourceManager:
    def __init__(self) -> None:
        self.asr_concurrency = max(1, _env_int("SYNCLINGUA_ASR_CONCURRENCY", 1))

        trans_conc = max(1, _env_int("SYNCLINGUA_TRANSLATION_CONCURRENCY", 2))
        ollama_parallel = os.getenv("OLLAMA_NUM_PARALLEL")
        if ollama_parallel:
            try:
                trans_conc = min(trans_conc, max(1, int(ollama_parallel)))
            except ValueError:
                pass
        self.translation_concurrency = trans_conc

        self.tts_concurrency = max(1, _env_int("SYNCLINGUA_TTS_CONCURRENCY", 2))

        self.asr_limiter = PriorityLimiter(self.asr_concurrency, "asr")
        self.translation_limiter = PriorityLimiter(self.translation_concurrency, "translation")
        self.tts_limiter = PriorityLimiter(self.tts_concurrency, "tts")

        self.asr_executor = DaemonThreadPoolExecutor(
            max_workers=self.asr_concurrency, thread_name_prefix="asr"
        )
        self.translation_executor = DaemonThreadPoolExecutor(
            max_workers=self.translation_concurrency, thread_name_prefix="translation"
        )
        # Служебный пул: прогрев, ленивая загрузка моделей, стартовая инициализация.
        self.aux_executor = DaemonThreadPoolExecutor(
            max_workers=2, thread_name_prefix="aux"
        )

        log.info(
            "ResourceManager: asr=%d, translation=%d, tts=%d "
            "(OLLAMA_NUM_PARALLEL=%s, OLLAMA_MAX_QUEUE=%s)",
            self.asr_concurrency,
            self.translation_concurrency,
            self.tts_concurrency,
            ollama_parallel or "-",
            os.getenv("OLLAMA_MAX_QUEUE", "-"),
        )

    @staticmethod
    def _prio(priority: str) -> int:
        return 0 if priority == "high" else 1

    async def run_asr(self, fn, *args, priority: str = "normal"):
        loop = asyncio.get_running_loop()
        async with self.asr_limiter.slot(self._prio(priority)):
            return await loop.run_in_executor(self.asr_executor, fn, *args)

    async def run_translation(self, fn, *args, priority: str = "normal"):
        loop = asyncio.get_running_loop()
        async with self.translation_limiter.slot(self._prio(priority)):
            return await loop.run_in_executor(self.translation_executor, fn, *args)

    def tts_slot(self, priority: str = "normal"):
        return self.tts_limiter.slot(self._prio(priority))

    def shutdown(self) -> None:
        self.asr_executor.shutdown(wait=False, cancel_futures=True)
        self.translation_executor.shutdown(wait=False, cancel_futures=True)
        self.aux_executor.shutdown(wait=False, cancel_futures=True)