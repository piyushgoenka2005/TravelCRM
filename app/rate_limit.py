import logging
import threading
import time

from app.db import settings

logger = logging.getLogger("rate_limit")


class RateLimiter:
    """Rate limiter supporting Redis fixed-window limits with in-memory fallback."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._last_call: dict[str, float] = {}

    def acquire(self, key: str, max_qps: float | None = None) -> None:
        """Throttle requests to `max_qps` using Redis if configured, else process lock."""
        qps = max(0.1, max_qps or settings.ndc_max_qps)
        min_interval = 1.0 / qps

        if settings.redis_url:
            try:
                import redis

                client = redis.from_url(settings.redis_url, socket_connect_timeout=1.5)
                bucket_key = f"ratelimit:{key}:{int(time.time())}"
                count = client.incr(bucket_key)
                if count == 1:
                    client.expire(bucket_key, 2)
                if count > max(1, int(qps)):
                    time.sleep(min_interval)
                return
            except Exception as exc:  # noqa: BLE001
                logger.debug("Redis rate-limit fallback triggered: %s", exc)

        with self._lock:
            now = time.monotonic()
            prev = self._last_call.get(key, 0.0)
            wait_for = min_interval - (now - prev)
            if wait_for > 0:
                time.sleep(wait_for)
            self._last_call[key] = time.monotonic()


rate_limiter = RateLimiter()
