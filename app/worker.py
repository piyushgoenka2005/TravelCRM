from typing import Any, ClassVar

from arq import cron
from arq.connections import RedisSettings

from app.db import SessionLocal, init_db, settings
from app.monitor import run_monitoring_cycle, run_scheduler_tick


async def startup(ctx: dict[str, Any]) -> None:
    """Initialize DB tables before worker begins polling."""
    init_db()


async def run_fare_monitor_task(
    ctx: dict[str, Any], *, trigger: str = "worker", enforce_due: bool = True
) -> dict[str, Any]:
    """Execute one PNR sync + bucketed fare monitoring cycle in the background worker."""
    with SessionLocal() as db:
        return run_monitoring_cycle(db, trigger=trigger, enforce_due=enforce_due)


async def scheduled_price_watch_tick(ctx: dict[str, Any]) -> dict[str, Any]:
    """Run every 5 minutes to deduplicate due PriceWatch items into background lookups."""
    with SessionLocal() as db:
        return run_scheduler_tick(db, enforce_due=True, trigger="arq_tick_5m")


async def scheduled_ist_fare_monitor(ctx: dict[str, Any]) -> dict[str, Any]:
    """Scheduled 3x daily task running at 06:00, 14:00, and 22:00 Asia/Kolkata (00:30/08:30/16:30 UTC)."""
    return await run_fare_monitor_task(ctx, trigger="cron_ist", enforce_due=True)


class WorkerSettings:
    """arq background worker configuration for deduplicated Price Watch & IndiGo monitoring."""

    functions: ClassVar[list[Any]] = [run_fare_monitor_task, scheduled_price_watch_tick]
    on_startup = startup
    # Every 5 minutes for deduplicated scheduler ticks + 06:00, 14:00, 22:00 IST full cycles
    cron_jobs: ClassVar[list[Any]] = [
        cron(
            scheduled_price_watch_tick,
            minute={0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55},
            unique=True,
        ),
        cron(scheduled_ist_fare_monitor, hour={0, 8, 16}, minute=30, unique=True),
    ]
    redis_settings = RedisSettings.from_dsn(settings.redis_url or "redis://127.0.0.1:6379")
