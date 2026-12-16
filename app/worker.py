from typing import Any, ClassVar

from arq import cron
from arq.connections import RedisSettings

from app.db import SessionLocal, init_db, settings
from app.monitor import run_monitoring_cycle


async def startup(ctx: dict[str, Any]) -> None:
    """Initialize DB tables before worker begins polling."""
    init_db()


async def run_fare_monitor_task(
    ctx: dict[str, Any], *, trigger: str = "worker", enforce_due: bool = True
) -> dict[str, Any]:
    """Execute one PNR sync + bucketed fare monitoring cycle in the background worker."""
    with SessionLocal() as db:
        return run_monitoring_cycle(db, trigger=trigger, enforce_due=enforce_due)


async def scheduled_ist_fare_monitor(ctx: dict[str, Any]) -> dict[str, Any]:
    """Scheduled 3x daily task running at 06:00, 14:00, and 22:00 Asia/Kolkata (00:30/08:30/16:30 UTC)."""
    return await run_fare_monitor_task(ctx, trigger="cron_ist", enforce_due=True)


class WorkerSettings:
    """arq background worker configuration for IndiGo NDC monitoring."""

    functions: ClassVar[list[Any]] = [run_fare_monitor_task]
    on_startup = startup
    # 06:00, 14:00, 22:00 Asia/Kolkata (UTC+05:30 has no DST) -> 00:30, 08:30, 16:30 UTC
    cron_jobs: ClassVar[list[Any]] = [
        cron(scheduled_ist_fare_monitor, hour={0, 8, 16}, minute=30, unique=True),
    ]
    redis_settings = RedisSettings.from_dsn(settings.redis_url or "redis://127.0.0.1:6379")
