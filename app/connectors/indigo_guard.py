from __future__ import annotations

import heapq
import itertools
import json
import logging
import random
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from enum import IntEnum
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from app.db import settings

logger = logging.getLogger("indigo_guard")

_SUPPLIER_ALIASES: dict[str, str] = {
    "indigo": "indigo_6e",
    "indigo_6e": "indigo_6e",
    "6e": "indigo_6e",
    "air_india_ai": "air_india_ai",
    "ai": "air_india_ai",
    "air_india_express_ix": "air_india_express_ix",
    "ix": "air_india_express_ix",
}


def normalize_supplier_code(code: str | None) -> str:
    cleaned = (code or "indigo_6e").strip().lower()
    return _SUPPLIER_ALIASES.get(cleaned, cleaned or "indigo_6e")


def _get_redis_client():
    """Return a short-timeout Redis client when REDIS_URL is configured, else None."""
    if not settings.redis_url:
        return None
    try:
        import redis

        return redis.from_url(
            settings.redis_url,
            decode_responses=True,
            socket_connect_timeout=1.0,
            socket_timeout=1.0,
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug("Redis guard fallback to local memory: %s", exc)
        return None

INDIGO_SESSION_PARTITION = "persist:b2c-indigo"
INDIGO_HOME_URL = "https://www.goindigo.in"
INDIGO_MANAGE_BOOKING_URL = "https://www.goindigo.in/edit-booking.html"

INDIGO_WHITELISTED_ORIGINS: tuple[str, ...] = (
    "https://api-prod-skyplus.goindigo.in",
    "https://api-prod-itinerary-skyplus6e.goindigo.in",
    "https://api-prod-checkin-skyplus6e.goindigo.in",
    "https://api-prod-itinerary-save-skyplus6e.goindigo.in",
    "https://api-prod-seat-selection-skyplus6e.goindigo.in",
    "https://api-prod-seat-selection-save-skyplus6e.goindigo.in",
)
INDIGO_PARTNER_API_ORIGINS: tuple[str, ...] = ("https://api-6epartner-prod.goindigo.in",)

_SENSITIVE_HEADER_KEYS = {
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "ocp-apim-subscription-key",
    "user_key",
}
_SEARCH_TEMPLATE_DIR = Path(".playwright_profiles") / "search_templates"

INDIGO_BLOCK_MARKERS: tuple[str, ...] = (
    "access denied",
    "your access has been restricted",
    "verify you are human",
    "checking your browser",
    "captcha",
)

INDIGO_OTP_TIMEOUT_MIN_SECONDS = 120
INDIGO_OTP_TIMEOUT_MAX_SECONDS = 300
INDIGO_OTP_DEFAULT_TIMEOUT_SECONDS = 180


def is_whitelisted_indigo_url(raw_url: str) -> bool:
    """Return True only when `raw_url` exactly matches one of IndiGo's 6 API origins."""
    if not raw_url:
        return False
    try:
        parsed = urlsplit(raw_url.strip())
    except ValueError:
        return False
    if not parsed.scheme or not parsed.netloc:
        return False
    origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    return origin in INDIGO_WHITELISTED_ORIGINS


def is_whitelisted_indigo_search_url(raw_url: str) -> bool:
    """Allow retail SkyPlus origins plus the authenticated 6E Partner search API origin."""
    if is_whitelisted_indigo_url(raw_url):
        return True
    if not raw_url:
        return False
    try:
        parsed = urlsplit(raw_url.strip())
    except ValueError:
        return False
    if not parsed.scheme or not parsed.netloc:
        return False
    origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    return origin in INDIGO_PARTNER_API_ORIGINS


def sanitize_search_template(template: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of a captured search request template with auth/cookie values redacted."""
    raw_headers = template.get("headers") or {}
    clean_headers: dict[str, str] = {}
    if isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            key_str = str(k)
            clean_headers[key_str] = (
                "<redacted>" if key_str.lower() in _SENSITIVE_HEADER_KEYS else str(v)
            )
    return {
        "host": str(template.get("host") or ""),
        "url": str(template.get("url") or ""),
        "method": str(template.get("method") or "POST").upper(),
        "headers": clean_headers,
        "auth_sources": list(template.get("auth_sources") or []),
        "body": template.get("body"),
        "response_status": template.get("response_status"),
        "captured_at": template.get("captured_at"),
    }


def detect_indigo_block_reason(
    *, status_code: int | None = None, body_text: str | None = None
) -> str | None:
    """Return a human-readable block reason for HTTP 403/429 or WAF body markers."""
    if status_code == 429:
        return "IndiGo returned HTTP 429 (Too Many Requests)."
    if status_code == 403:
        return "IndiGo returned HTTP 403 (Access Forbidden / WAF)."
    if body_text:
        lower = body_text.lower()
        for marker in INDIGO_BLOCK_MARKERS:
            if marker in lower:
                return f"IndiGo returned block marker: '{marker}'."
    return None


def clamp_otp_timeout_seconds(seconds: int | None) -> int:
    """Clamp OTP wait timeout to 2–5 minutes (120–300 seconds)."""
    if seconds is None:
        return INDIGO_OTP_DEFAULT_TIMEOUT_SECONDS
    return max(INDIGO_OTP_TIMEOUT_MIN_SECONDS, min(INDIGO_OTP_TIMEOUT_MAX_SECONDS, int(seconds)))


class RequestPriority(IntEnum):
    """Execution priority inside IndiGo's single-concurrency portal gate."""

    LIVE_USER = 0
    BACKGROUND = 1


class CircuitOpenError(RuntimeError):
    """Raised when IndiGo anti-block circuit breaker is open in cooldown."""

    def __init__(self, message: str, *, remaining_seconds: int, status_label: str) -> None:
        super().__init__(message)
        self.remaining_seconds = remaining_seconds
        self.status_label = status_label


class SearchWindowClosedError(CircuitOpenError):
    """Raised for background searches outside the configured office-hours window.

    Subclasses CircuitOpenError so every caller treats it as a safe deferral, not a failure.
    """


_IST = ZoneInfo("Asia/Kolkata")


def seconds_until_office_hours(now: datetime | None = None) -> int:
    """0 when background searches may run now, else seconds until the window opens (IST)."""
    if not settings.indigo_office_hours_only:
        return 0
    start_h = max(0, min(23, int(settings.indigo_office_start_hour)))
    end_h = max(start_h + 1, min(24, int(settings.indigo_office_end_hour)))
    local = (now or datetime.now(UTC)).astimezone(_IST)
    if start_h <= local.hour < end_h:
        return 0
    opens = local.replace(hour=start_h, minute=0, second=0, microsecond=0)
    if local.hour >= end_h:
        opens += timedelta(days=1)
    return max(1, int((opens - local).total_seconds()))


def _background_gap_seconds() -> float:
    low = max(0, int(settings.indigo_background_min_gap_seconds))
    high = max(low, int(settings.indigo_background_max_gap_seconds))
    return float(random.randint(low, high)) if high > 0 else 0.0


class OtpProvider:
    """Scaffolded OTP provider interface; auto-capture is disabled by default."""

    def auto_capture_otp(self, *, account_role: str, login_id: str, email_id: str) -> str | None:
        """Optional automatic OTP hook. Returns None in manual-dialog mode."""
        return None


class ManualWebOtpProvider(OtpProvider):
    """Default web OTP provider enforcing manual modal submission without auto-reading."""

    def __init__(self, timeout_seconds: int = INDIGO_OTP_DEFAULT_TIMEOUT_SECONDS) -> None:
        self.timeout_seconds = clamp_otp_timeout_seconds(timeout_seconds)

    def auto_capture_otp(self, *, account_role: str, login_id: str, email_id: str) -> str | None:
        return None


class IndiGoCircuitBreaker:
    """Exponential-backoff circuit breaker (5m -> 15m -> 30m) with optional Redis sync."""

    BACKOFF_SECONDS: tuple[int, ...] = (300, 900, 1800)

    def __init__(
        self,
        *,
        supplier_code: str = "indigo_6e",
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.supplier_code = normalize_supplier_code(supplier_code)
        self._clock = clock or time.time
        self._lock = threading.Lock()
        self._consecutive_trips = 0
        self._cooldown_until = 0.0
        self._last_reason: str | None = None
        self._last_status_code: int | None = None

    def _redis_key(self) -> str:
        return f"pw:cb:{self.supplier_code}"

    def _sync_from_redis(self) -> None:
        client = _get_redis_client()
        if client is None:
            return
        try:
            raw = client.get(self._redis_key())
            if not raw:
                return
            data = json.loads(raw)
            self._consecutive_trips = int(data.get("consecutive_trips") or 0)
            self._cooldown_until = float(data.get("cooldown_until") or 0.0)
            self._last_reason = data.get("last_reason")
            sc = data.get("last_status_code")
            self._last_status_code = int(sc) if sc is not None else None
        except Exception as exc:  # noqa: BLE001
            logger.debug("Redis circuit-breaker read skipped: %s", exc)

    def _persist_to_redis(self) -> None:
        client = _get_redis_client()
        if client is None:
            return
        try:
            if self._cooldown_until <= self._clock() and self._consecutive_trips == 0:
                client.delete(self._redis_key())
                return
            payload = json.dumps(
                {
                    "consecutive_trips": self._consecutive_trips,
                    "cooldown_until": self._cooldown_until,
                    "last_reason": self._last_reason,
                    "last_status_code": self._last_status_code,
                }
            )
            ttl = max(60, int(max(0.0, self._cooldown_until - self._clock()) + 300))
            client.setex(self._redis_key(), ttl, payload)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Redis circuit-breaker write skipped: %s", exc)

    def is_open(self) -> bool:
        with self._lock:
            self._sync_from_redis()
            return self._clock() < self._cooldown_until

    def record_block(
        self, *, status_code: int | None = None, body_text: str | None = None, reason: str | None = None
    ) -> int:
        """Trip cooldown on 403/429 or WAF markers and return cooldown duration in seconds."""
        with self._lock:
            self._sync_from_redis()
            idx = min(self._consecutive_trips, len(self.BACKOFF_SECONDS) - 1)
            duration_s = self.BACKOFF_SECONDS[idx]
            self._consecutive_trips += 1
            self._cooldown_until = self._clock() + duration_s
            self._last_status_code = status_code
            self._last_reason = (
                reason
                or detect_indigo_block_reason(status_code=status_code, body_text=body_text)
                or "IndiGo anti-bot/rate-limit block detected."
            )
            self._persist_to_redis()
            return duration_s

    def record_success(self) -> None:
        with self._lock:
            self._sync_from_redis()
            if self._clock() >= self._cooldown_until:
                self._consecutive_trips = 0
                self._cooldown_until = 0.0
                self._last_reason = None
                self._last_status_code = None
                self._persist_to_redis()

    def reset_manual(self) -> None:
        with self._lock:
            self._consecutive_trips = 0
            self._cooldown_until = 0.0
            self._last_reason = None
            self._last_status_code = None
            self._persist_to_redis()

    def status_label(self) -> str:
        with self._lock:
            self._sync_from_redis()
            if self._clock() >= self._cooldown_until:
                return "closed"
            if self._last_status_code == 429:
                return "rate_limited"
            return "needs_user_action"

    def assert_closed(self) -> None:
        with self._lock:
            self._sync_from_redis()
            now = self._clock()
            if now < self._cooldown_until:
                remaining_s = max(1, int(self._cooldown_until - now))
                mins = max(1, (remaining_s + 59) // 60)
                label = "rate_limited" if self._last_status_code == 429 else "needs_user_action"
                raise CircuitOpenError(
                    f"IndiGo cooldown active ({mins} min remaining): {self._last_reason or 'blocked'}",
                    remaining_seconds=remaining_s,
                    status_label=label,
                )

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            self._sync_from_redis()
            now = self._clock()
            remaining_ms = max(0, int((self._cooldown_until - now) * 1000))
            state = "open" if remaining_ms > 0 else "closed"
            cooldown_iso = (
                datetime.fromtimestamp(self._cooldown_until, tz=UTC).isoformat()
                if remaining_ms > 0
                else None
            )
            return {
                "supplier_code": self.supplier_code,
                "state": state,
                "status_label": (
                    "closed"
                    if state == "closed"
                    else ("rate_limited" if self._last_status_code == 429 else "needs_user_action")
                ),
                "consecutive_trips": self._consecutive_trips,
                "cooldown_until": cooldown_iso,
                "remaining_cooldown_ms": remaining_ms,
                "last_reason": self._last_reason if state == "open" else None,
            }


@dataclass(order=True)
class _QueuedWaiter:
    priority: int
    seq: int
    event: threading.Event
    cancelled_reason: str | None = None


class IndiGoRateLimiter:
    """Serialized (concurrency=1), priority-aware cooldown + 3/min & 60/hr sliding-window guard."""

    def __init__(
        self,
        *,
        circuit_breaker: IndiGoCircuitBreaker,
        max_per_minute: int = 3,
        max_per_hour: int = 60,
        max_queued_requests: int = 16,
        min_cooldown_ms: int = 15000,
        max_cooldown_ms: int = 25000,
        jitter_min_ms: int = 500,
        jitter_max_ms: int = 1500,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        self._breaker = circuit_breaker
        self.max_per_minute = max_per_minute
        self.max_per_hour = max_per_hour
        self.max_queued_requests = max_queued_requests
        self.min_cooldown_ms = min_cooldown_ms
        self.max_cooldown_ms = max_cooldown_ms
        self.jitter_min_ms = jitter_min_ms
        self.jitter_max_ms = jitter_max_ms
        self._clock = clock or time.time
        self._sleep = sleeper or time.sleep

        self._cond = threading.Condition()
        self._active = False
        self._waiters: list[_QueuedWaiter] = []
        self._seq = itertools.count()
        self._recent_timestamps: deque[float] = deque()
        self._next_allowed_at = 0.0
        # Extra spacing that only BACKGROUND (price-watch) searches must respect.
        self._next_background_at = 0.0

    def _redis_zset_key(self) -> str:
        return f"pw:rl:{self._breaker.supplier_code}:hits"

    def _redis_cooldown_key(self) -> str:
        return f"pw:rl:{self._breaker.supplier_code}:next_at"

    def _sync_windows_from_redis(self, now: float) -> None:
        client = _get_redis_client()
        if client is None:
            return
        try:
            hour_ago = now - 3600.0
            client.zremrangebyscore(self._redis_zset_key(), 0, hour_ago)
            members = client.zrangebyscore(self._redis_zset_key(), hour_ago, "+inf", withscores=True)
            if members:
                self._recent_timestamps = deque(sorted(float(score) for _, score in members))
            next_raw = client.get(self._redis_cooldown_key())
            if next_raw:
                self._next_allowed_at = max(self._next_allowed_at, float(next_raw))
        except Exception as exc:  # noqa: BLE001
            logger.debug("Redis rate-limiter read skipped: %s", exc)

    def _prune(self, now: float) -> None:
        self._sync_windows_from_redis(now)
        hour_ago = now - 3600.0
        while self._recent_timestamps and self._recent_timestamps[0] <= hour_ago:
            self._recent_timestamps.popleft()

    def clear_background_queue(self, reason: str) -> int:
        """Abort queued BACKGROUND waiters immediately when circuit breaker trips."""
        cleared = 0
        with self._cond:
            kept: list[_QueuedWaiter] = []
            for waiter in self._waiters:
                if waiter.priority == int(RequestPriority.BACKGROUND):
                    waiter.cancelled_reason = reason
                    waiter.event.set()
                    cleared += 1
                else:
                    kept.append(waiter)
            if cleared:
                heapq.heapify(kept)
                self._waiters = kept
                self._cond.notify_all()
        return cleared

    def _compute_wait_seconds(
        self, now: float, priority: RequestPriority = RequestPriority.LIVE_USER
    ) -> float:
        wait_s = max(0.0, self._next_allowed_at - now)
        if priority == RequestPriority.BACKGROUND:
            wait_s = max(wait_s, self._next_background_at - now)
        self._prune(now)

        minute_ago = now - 60.0
        minute_hits = [ts for ts in self._recent_timestamps if ts > minute_ago]
        if len(minute_hits) >= self.max_per_minute:
            wait_s = max(wait_s, (minute_hits[0] + 60.0) - now + 0.05)

        if len(self._recent_timestamps) >= self.max_per_hour:
            wait_s = max(wait_s, (self._recent_timestamps[0] + 3600.0) - now + 0.05)

        return wait_s

    def _record_dispatch(self, now: float, *, apply_pacing: bool) -> None:
        self._prune(now)
        self._recent_timestamps.append(now)
        if apply_pacing:
            base_ms = random.randint(self.min_cooldown_ms, self.max_cooldown_ms)
            jitter_ms = random.randint(self.jitter_min_ms, self.jitter_max_ms)
            self._next_allowed_at = now + (base_ms + jitter_ms) / 1000.0
            # Any search (live or background) pushes the next background search 3-5 min out.
            self._next_background_at = now + _background_gap_seconds()
        else:
            self._next_allowed_at = now

        client = _get_redis_client()
        if client is not None:
            try:
                member = f"{now}:{next(self._seq)}"
                client.zadd(self._redis_zset_key(), {member: now})
                client.expire(self._redis_zset_key(), 3700)
                if self._next_allowed_at > now:
                    ttl = max(5, int(self._next_allowed_at - now + 10))
                    client.setex(self._redis_cooldown_key(), ttl, str(self._next_allowed_at))
            except Exception as exc:  # noqa: BLE001
                logger.debug("Redis rate-limiter write skipped: %s", exc)

    def run(
        self,
        fn: Callable[[], Any],
        *,
        priority: RequestPriority = RequestPriority.BACKGROUND,
        apply_pacing: bool = True,
    ) -> Any:
        """Acquire the exclusive IndiGo execution slot cleanly in priority order."""
        self._breaker.assert_closed()
        if priority == RequestPriority.BACKGROUND:
            closed_for = seconds_until_office_hours()
            if closed_for > 0:
                raise SearchWindowClosedError(
                    "Background IndiGo checks only run during office hours "
                    f"({settings.indigo_office_start_hour:02d}:00-"
                    f"{settings.indigo_office_end_hour:02d}:00 IST).",
                    remaining_seconds=closed_for,
                    status_label="outside_office_hours",
                )

        waiter = _QueuedWaiter(
            priority=int(priority),
            seq=next(self._seq),
            event=threading.Event(),
        )
        with self._cond:
            if not self._active and not self._waiters:
                self._active = True
            else:
                if len(self._waiters) >= self.max_queued_requests:
                    raise RuntimeError(
                        "IndiGo request queue is full; retry after queued searches finish."
                    )
                heapq.heappush(self._waiters, waiter)
                while True:
                    if waiter.cancelled_reason:
                        raise CircuitOpenError(
                            waiter.cancelled_reason,
                            remaining_seconds=max(
                                1,
                                self._breaker.snapshot()["remaining_cooldown_ms"] // 1000,
                            ),
                            status_label=self._breaker.status_label(),
                        )
                    if not self._active and self._waiters and self._waiters[0] is waiter:
                        heapq.heappop(self._waiters)
                        self._active = True
                        break
                    self._cond.wait(timeout=0.25)

        try:
            self._breaker.assert_closed()
            if apply_pacing:
                while True:
                    with self._cond:
                        now = self._clock()
                        wait_s = self._compute_wait_seconds(now, priority)
                    if wait_s <= 0:
                        break
                    self._sleep(min(wait_s, 1.0))
                    self._breaker.assert_closed()

            with self._cond:
                self._record_dispatch(self._clock(), apply_pacing=apply_pacing)

            return fn()
        finally:
            with self._cond:
                self._active = False
                self._cond.notify_all()

    def background_wait_seconds(self) -> float:
        """Non-blocking: seconds until a BACKGROUND search may start (0 = now)."""
        with self._cond:
            if self._active:
                return 1.0
            return self._compute_wait_seconds(self._clock(), RequestPriority.BACKGROUND)

    def snapshot(self) -> dict[str, Any]:
        with self._cond:
            now = self._clock()
            self._prune(now)
            minute_ago = now - 60.0
            minute_hits = sum(1 for ts in self._recent_timestamps if ts > minute_ago)
            queued_live = sum(
                1 for w in self._waiters if w.priority == int(RequestPriority.LIVE_USER)
            )
            queued_bg = sum(
                1 for w in self._waiters if w.priority == int(RequestPriority.BACKGROUND)
            )
            return {
                "concurrency": 1,
                "active": self._active,
                "queued_live": queued_live,
                "queued_background": queued_bg,
                "max_queued_requests": self.max_queued_requests,
                "requests_last_minute": minute_hits,
                "max_per_minute": self.max_per_minute,
                "requests_last_hour": len(self._recent_timestamps),
                "max_per_hour": self.max_per_hour,
                "cooldown_remaining_ms": max(0, int((self._next_allowed_at - now) * 1000)),
            }


class IndiGoWebGuard:
    """Shared server-side supplier guard, Redis/local rate-limiter, circuit-breaker & OTP."""

    def __init__(self, *, supplier_code: str = "indigo_6e") -> None:
        self.supplier_code = normalize_supplier_code(supplier_code)
        self.circuit_breaker = IndiGoCircuitBreaker(supplier_code=self.supplier_code)
        self.rate_limiter = IndiGoRateLimiter(circuit_breaker=self.circuit_breaker)
        self.otp_provider: OtpProvider = ManualWebOtpProvider()
        self._events_lock = threading.Lock()
        self._captured_events: deque[dict[str, Any]] = deque(maxlen=50)
        self._last_status: str = "idle"
        self._status_message: str | None = None
        self._diagnostic_capture_enabled: bool = False
        self._search_templates: dict[str, dict[str, Any]] = {}
        self._local = threading.local()

    def current_priority(self) -> RequestPriority:
        val = getattr(self._local, "priority", None)
        return val if isinstance(val, RequestPriority) else RequestPriority.BACKGROUND

    @contextmanager
    def priority_scope(self, priority: RequestPriority) -> Iterator[None]:
        prev = getattr(self._local, "priority", None)
        self._local.priority = priority
        try:
            yield
        finally:
            self._local.priority = prev

    def run_guarded(
        self,
        fn: Callable[[], Any],
        *,
        priority: RequestPriority | None = None,
        apply_pacing: bool = True,
    ) -> Any:
        eff_priority = priority if priority is not None else self.current_priority()
        return self.rate_limiter.run(fn, priority=eff_priority, apply_pacing=apply_pacing)

    def set_status(self, status: str, message: str | None = None) -> None:
        with self._events_lock:
            self._last_status = status
            self._status_message = message

    def record_captured_event(self, event: dict[str, Any]) -> None:
        url = str(event.get("url") or "")
        if not is_whitelisted_indigo_search_url(url):
            return
        with self._events_lock:
            self._captured_events.append(
                {
                    "url": url,
                    "method": str(event.get("method") or "GET").upper(),
                    "status": int(event.get("status") or 0),
                    "transport": str(event.get("transport") or "fetch"),
                    "captured_at": datetime.now(UTC).isoformat(),
                }
            )

    def set_diagnostic_capture(self, enabled: bool) -> dict[str, Any]:
        with self._events_lock:
            self._diagnostic_capture_enabled = bool(enabled)
        return self.snapshot()

    def is_diagnostic_capture_enabled(self) -> bool:
        with self._events_lock:
            return self._diagnostic_capture_enabled

    def record_search_template(self, host: str, template: dict[str, Any]) -> dict[str, Any]:
        """Store sanitized flight-search request template for a portal host (`access.goindigo.in`, etc.)."""
        norm_host = (host or "access.goindigo.in").strip().lower()
        clean = sanitize_search_template(
            {
                **template,
                "host": norm_host,
                "captured_at": template.get("captured_at") or datetime.now(UTC).isoformat(),
            }
        )
        with self._events_lock:
            self._search_templates[norm_host] = clean
        try:
            _SEARCH_TEMPLATE_DIR.mkdir(parents=True, exist_ok=True)
            safe_name = "".join(ch if ch.isalnum() or ch in ".-_" else "_" for ch in norm_host)
            (_SEARCH_TEMPLATE_DIR / f"{safe_name}.json").write_text(
                json.dumps(clean, indent=2), encoding="utf-8"
            )
        except OSError as exc:
            logger.debug("Skipped writing search template %s: %s", norm_host, exc)
        return clean

    def get_search_template(self, host: str | None = None) -> dict[str, Any] | None:
        """Return captured sanitized search request template from memory or disk."""
        norm_host = (host or "").strip().lower()
        with self._events_lock:
            if norm_host and norm_host in self._search_templates:
                return dict(self._search_templates[norm_host])
            if not norm_host and self._search_templates:
                first_key = next(iter(self._search_templates))
                return dict(self._search_templates[first_key])
        if _SEARCH_TEMPLATE_DIR.is_dir():
            candidates = (
                [
                    _SEARCH_TEMPLATE_DIR
                    / ("".join(ch if ch.isalnum() or ch in ".-_" else "_" for ch in norm_host) + ".json")
                ]
                if norm_host
                else sorted(_SEARCH_TEMPLATE_DIR.glob("*.json"))
            )
            for path in candidates:
                if path.is_file():
                    try:
                        loaded = json.loads(path.read_text(encoding="utf-8"))
                        if isinstance(loaded, dict):
                            with self._events_lock:
                                self._search_templates[str(loaded.get("host") or path.stem)] = loaded
                            return loaded
                    except (OSError, ValueError):
                        continue
        return None

    def list_search_templates(self) -> dict[str, dict[str, Any]]:
        self.get_search_template(None)
        with self._events_lock:
            return {k: dict(v) for k, v in self._search_templates.items()}

    def trip_block(
        self, *, status_code: int | None = None, body_text: str | None = None, reason: str | None = None
    ) -> CircuitOpenError:
        duration_s = self.circuit_breaker.record_block(
            status_code=status_code, body_text=body_text, reason=reason
        )
        snap = self.circuit_breaker.snapshot()
        msg = (
            f"{snap['last_reason'] or 'IndiGo blocked automated request.'} "
            f"Cooldown active for {max(1, duration_s // 60)} min."
        )
        self.set_status(snap["status_label"], msg)
        self.rate_limiter.clear_background_queue(msg)
        return CircuitOpenError(
            msg, remaining_seconds=duration_s, status_label=snap["status_label"]
        )

    def snapshot(self) -> dict[str, Any]:
        breaker_snap = self.circuit_breaker.snapshot()
        limiter_snap = self.rate_limiter.snapshot()
        with self._events_lock:
            recent_events = list(self._captured_events)[-15:]
            captured_count = len(self._captured_events)
            effective_status = (
                breaker_snap["status_label"]
                if breaker_snap["state"] == "open"
                else self._last_status
            )
            status_msg = (
                breaker_snap["last_reason"]
                if breaker_snap["state"] == "open"
                else self._status_message
            )

        return {
            "supplier_code": self.supplier_code,
            "redis_coordinated": bool(settings.redis_url),
            "session_partition": INDIGO_SESSION_PARTITION,
            "home_url": INDIGO_HOME_URL,
            "manage_booking_url": INDIGO_MANAGE_BOOKING_URL,
            "whitelisted_origins": list(INDIGO_WHITELISTED_ORIGINS),
            "otp_timeout_seconds": clamp_otp_timeout_seconds(
                getattr(self.otp_provider, "timeout_seconds", INDIGO_OTP_DEFAULT_TIMEOUT_SECONDS)
            ),
            "status": effective_status,
            "status_message": status_msg,
            "rate_limiter": limiter_snap,
            "circuit_breaker": breaker_snap,
            "diagnostic_capture_enabled": self._diagnostic_capture_enabled,
            "captured_search_hosts": sorted(self._search_templates.keys()),
            "recent_captured_count": captured_count,
            "recent_events": recent_events,
        }


indigo_guard = IndiGoWebGuard(supplier_code="indigo_6e")
_SUPPLIER_GUARDS: dict[str, IndiGoWebGuard] = {"indigo_6e": indigo_guard}
_SUPPLIER_GUARDS_LOCK = threading.Lock()


def get_supplier_guard(supplier_code: str = "indigo_6e") -> IndiGoWebGuard:
    """Return a singleton per-supplier guard across web workers."""
    norm = normalize_supplier_code(supplier_code)
    with _SUPPLIER_GUARDS_LOCK:
        guard = _SUPPLIER_GUARDS.get(norm)
        if guard is None:
            guard = IndiGoWebGuard(supplier_code=norm)
            _SUPPLIER_GUARDS[norm] = guard
        return guard


_AUTH_LOCKS_GUARD = threading.Lock()
_AUTH_LOCKS: dict[tuple[str, str], threading.Lock] = {}


@contextmanager
def acquire_auth_lock(
    tenant_id: str = "default_agency",
    account_role: str = "search_pricing",
    *,
    ttl_seconds: float = 45.0,
) -> Iterator[None]:
    """Single-flight lock preventing duplicate concurrent IndiGo logins/OTP challenges."""
    norm_tenant = (tenant_id or "default_agency").strip() or "default_agency"
    norm_role = (account_role or "search_pricing").strip() or "search_pricing"

    redis_lock = None
    client = _get_redis_client()
    if client is not None:
        try:
            redis_lock = client.lock(
                f"pw:authlock:{norm_tenant}:{norm_role}",
                timeout=max(10, int(ttl_seconds)),
                blocking_timeout=max(5, int(ttl_seconds)),
            )
            redis_lock.acquire(blocking=True)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Redis auth lock fallback to process lock: %s", exc)
            redis_lock = None

    with _AUTH_LOCKS_GUARD:
        local_lock = _AUTH_LOCKS.get((norm_tenant, norm_role))
        if local_lock is None:
            local_lock = threading.Lock()
            _AUTH_LOCKS[(norm_tenant, norm_role)] = local_lock

    with local_lock:
        try:
            yield
        finally:
            if redis_lock is not None:
                try:
                    redis_lock.release()
                except Exception as exc:  # noqa: BLE001
                    logger.debug("Redis auth lock release skipped: %s", exc)
