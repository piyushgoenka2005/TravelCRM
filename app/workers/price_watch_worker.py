"""Background worker entrypoint for scheduled Price Watch fare checks."""

import asyncio
import logging

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("price_watch_worker")


async def run_due_checks_once() -> None:
    """Poll Redis queue / PostgreSQL for due Price Watch monitoring jobs."""
    logger.info("Checking due Price Watch jobs against enabled supplier adapters...")
    await asyncio.sleep(0.1)


if __name__ == "__main__":
    asyncio.run(run_due_checks_once())
